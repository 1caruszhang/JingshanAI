import {readdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {getMigrationsPath} from '../utils/paths.ts';

interface SqliteDatabase {
  exec: (sql: string) => void;
  prepare: (sql: string) => {
    get: (...params: unknown[]) => unknown;
    run: (...params: unknown[]) => void;
  };
  transaction: <T>(fn: () => T) => () => T;
}

/**
 * Strip redundant `ALTER TABLE <t> ADD COLUMN <c>` statements from a migration
 * SQL string when `<c>` already exists on `<t>`.
 *
 * 背景（#147-finding / #148 修复）：fresh-DB 路径上 001_init.sql 已经建好
 * agent_tasks 的 origin / parent_task_id 列；029 迁移再做 `ALTER TABLE ADD
 * COLUMN` 会抛 `duplicate column name`，未捕获的 rejection 在 app.whenReady
 * 阶段杀掉 main 进程。SQLite 的 `ALTER TABLE` 没有 `IF NOT EXISTS`（与
 * PostgreSQL/MySQL 不同），所以幂等只能靠运行时检查 `pragma_table_info`：
 * 列已存在就跳过这条 ALTER。这是 ticket 指明的「PRAGMA table_info 守卫再 ALTER」
 * 路线（偏好前者、定位精确），只是守卫无法用纯 SQL 在 `.sql` 文件里表达
 * （SQLite 无存储过程分支），所以放在 runner 这一侧——把守卫逻辑放在这里还
 * 让未来所有 `ALTER ADD COLUMN` 类迁移自动幂等，不需要每个迁移单独改。
 *
 * 实现：按 `;` 切成语句，逐条匹配 `ALTER TABLE <t> ADD COLUMN <c>`；命中就
 * 查 `pragma_table_info(<t>)` 里是否已有 `<c>`，有就丢弃整条语句。其余语句
 * （CREATE / INSERT / 其它 ALTER）原样保留。语句内的换行/注释随整条保留或丢弃。
 *
 * 幂等性边界：只守卫 `ADD COLUMN`。`RENAME` / `DROP COLUMN` / 索引类 ALTER
 * 不做幂等处理（这些操作本身在 fresh-DB 上不会重复触发，且语义不同）。
 */
export function guardAlterAddColumnSql(db: SqliteDatabase, sql: string): string {
  // 按分号切语句，保留尾串（最后一条可能没有分号，空串忽略）。
  const rawStatements = sql.split(';');
  const kept: string[] = [];

  for (const raw of rawStatements) {
    const trimmed = raw.trim();
    if (!trimmed) continue;

    // 一条语句可能带前导 SQL 行注释（`-- ...`）。剥掉前导注释行后再做模式匹配，
    // 命中则按列存在与否决定丢弃；未命中（CREATE/INSERT/UPDATE/其它 ALTER）
    // 原样保留原始 raw（含注释），避免改动迁移语义。
    const stripped = trimmed
      .split('\n')
      .map((l) => l.trimStart())
      .filter((l) => !l.startsWith('--'))
      .join('\n')
      .trim();

    // 匹配 `ALTER TABLE <table> ADD COLUMN <column> ...`（大小写不敏感，
    // COLUMN 关键字可选——SQLite 语法允许 `ADD <col>`）。
    const m = stripped.match(/^ALTER\s+TABLE\s+(\w+)\s+ADD\s+(?:COLUMN\s+)?(\w+)/i);

    if (m) {
      const [, table, column] = m;
      // pragma_table_info 是 SQLite 内置表值函数：传表名返回列信息行。
      // 用占位符绑定 column 名，避免任何注入/转义问题。
      const row = db
        .prepare(`SELECT COUNT(*) AS n FROM pragma_table_info('${table.replace(/'/g, "''")}') WHERE name = ?`)
        .get(column) as {n: number} | undefined;
      const count = row?.n ?? 0;
      if (count > 0) {
        // 列已存在：丢弃整条语句（注释 + ALTER + 续行一并跳过，因为它们都在
        // 同一个分号块里）。
        continue;
      }
    }

    kept.push(raw);
  }

  return kept.join(';').trim();
}

export function runMigrations(db: SqliteDatabase): {
  currentVersion: number;
  targetVersion: number;
} {
  db.exec(`
    CREATE TABLE IF NOT EXISTS __migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  const currentRow = db
    .prepare('SELECT MAX(version) as v FROM __migrations')
    .get() as {v: number | null} | undefined;
  const currentVersion = currentRow?.v ?? 0;

  const migrationsDir = getMigrationsPath();
  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  let applied = 0;

  for (const file of files) {
    const versionMatch = file.match(/^(\d+)_.*\.sql$/);
    if (!versionMatch) continue;

    const version = parseInt(versionMatch[1], 10);
    if (version <= currentVersion) continue;

    const sql = readFileSync(join(migrationsDir, file), 'utf-8');
    // 运行时幂等守卫：对 `ALTER TABLE ADD COLUMN` 类语句按需剔除（见函数注释）。
    const guardedSql = guardAlterAddColumnSql(db, sql);

    db.transaction(() => {
      db.exec(guardedSql);
      db.prepare('INSERT INTO __migrations (version) VALUES (?)').run(version);
    })();

    applied++;
    console.log(`Applied migration ${version}: ${file}`);
  }

  return {
    currentVersion: currentVersion + applied,
    targetVersion: files.length,
  };
}
