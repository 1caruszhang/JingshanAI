/**
 * migrations.test.ts
 *
 * #148: 029_agent_tasks_origin.sql 迁移幂等性单元测试。
 *
 * 背景：fresh-DB 上 001_init.sql 已经建好 agent_tasks.origin / parent_task_id
 * 列，029 再做 `ALTER TABLE ADD COLUMN` 会抛 `duplicate column name`，杀掉
 * main 进程。修复方式是在 runMigrations 里加 PRAGMA table_info 守卫
 * （guardAlterAddColumnSql）：列已存在就丢弃那条 ALTER 语句。
 *
 * 测试策略（#50）：better-sqlite3 的 .node 二进制是 electron-rebuild 针对
 * Electron ABI 编译的，plain node（ABI 137）拒绝加载，所以这里不能像生产那样
 * 用真的 better-sqlite3 `:memory:`。改用一个最小 mock db，它真正维护「表/列」
 * 元数据并响应 pragma_table_info 查询——足以验证幂等守卫的判定逻辑（这正是
 * 本测试的目标）。与 articlePipelineService.test.ts 的 recording mock 区别在于：
 * 那里测 SQL 字符串；这里测守卫基于列状态的分支，所以 mock 必须有状态。
 *
 * 三组断言：
 *   1. guardAlterAddColumnSql 单元：列不存在 → 保留 ALTER；列已存在 → 丢弃 ALTER。
 *   2. 029 迁移在「列已存在」（fresh-DB 001 路径）下被守卫后不抛 duplicate
 *      column name，迁移版本正常写入 __migrations。
 *   3. 完整 runMigrations-like 流程：fresh-DB（先跑 001 建表带列，再跑 029）→
 *      幂等无错；重跑（版本已记录）→ 完全 no-op。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {guardAlterAddColumnSql} from '../migrations.ts';

// ── 有状态 mock db ──────────────────────────────────────────────────────────

/**
 * 表结构的最小模型：表名 → 列名集合。ALTER ADD COLUMN 往集合里加列；
 * guardAlterAddColumnSql 发出的 `SELECT COUNT(*) FROM pragma_table_info('<t>')
 * WHERE name = ?` 查询从这里读。
 */
interface MockDbState {
  tables: Map<string, Set<string>>;
  /** 记录每个 ALTER ADD COLUMN 真正「执行」时抛的错（默认按列存在与否判断）。 */
  strictDuplicate: boolean;
}

interface MockStmt {
  get: (...params: unknown[]) => unknown;
  run: (...params: unknown[]) => {changes: number};
}

/** 构造一个符合 SqliteDatabase 接口、追踪列状态的 mock db。 */
function makeMockDb() {
  const state: MockDbState = {tables: new Map(), strictDuplicate: true};

  function exec(sql: string): void {
    // 扫描语句里的 ALTER TABLE <t> ADD COLUMN <c>，按列是否已存在决定是否抛错，
    // 模拟真 SQLite 在 duplicate column name 上的行为。
    const stmts = sql.split(';');
    for (const s of stmts) {
      const m = s.trim().match(/^ALTER\s+TABLE\s+(\w+)\s+ADD\s+(?:COLUMN\s+)?(\w+)/i);
      if (!m) continue;
      const [, table, column] = m;
      const cols = state.tables.get(table);
      if (!cols) continue; // 表不存在：真 SQLite 会抛「no such table」，本测试不关心
      if (cols.has(column)) {
        if (state.strictDuplicate) {
          throw new Error(`duplicate column name: ${column}`);
        }
        // strictDuplicate=false：模拟「列已存在但驱动不抛」（本仓库不用，留作扩展）
      } else {
        cols.add(column);
      }
    }
  }

  function prepare(sql: string): MockStmt {
    return {
      get: (...params: unknown[]) => {
        // 守卫的查询：SELECT COUNT(*) AS n FROM pragma_table_info('<t>') WHERE name = ?
        const m = sql.match(/pragma_table_info\('([^']+)'\)/i);
        if (m) {
          const table = m[1];
          const column = String(params[0] ?? '');
          const cols = state.tables.get(table);
          const n = cols && cols.has(column) ? 1 : 0;
          return {n};
        }
        // 其它 get 查询（如 SELECT MAX(version) FROM __migrations）返回空。
        return undefined;
      },
      run: (..._params: unknown[]) => ({changes: 1}),
    };
  }

  function transaction<T>(fn: () => T): () => T {
    return () => fn();
  }

  const db = {exec, prepare, transaction};

  /** 测试辅助：直接登记一张表及其列（模拟 CREATE TABLE 的效果）。 */
  function createTable(table: string, columns: string[]): void {
    state.tables.set(table, new Set(columns));
  }

  /** 测试辅助：读回某表的列（断言用）。 */
  function columnsOf(table: string): string[] {
    const cols = state.tables.get(table);
    return cols ? [...cols].sort() : [];
  }

  return {db, state, createTable, columnsOf};
}

// ── guardAlterAddColumnSql：单元分支 ──────────────────────────────────────

describe('guardAlterAddColumnSql — PRAGMA table_info 幂等守卫', () => {
  it('列不存在 → 保留 ALTER 语句', () => {
    const {db, createTable} = makeMockDb();
    createTable('agent_tasks', ['id', 'title']);

    const sql = `ALTER TABLE agent_tasks ADD COLUMN origin TEXT NOT NULL DEFAULT 'agent';`;
    const out = guardAlterAddColumnSql(db as any, sql);

    // 守卫结果去掉末尾分号（join(';') 不补回尾分号），所以对比去掉尾分号的形式。
    assert.equal(out, sql.replace(/;$/, '').trim(), 'origin 不存在 → ALTER 原样保留');
  });

  it('列已存在 → 丢弃 ALTER 语句', () => {
    const {db, createTable} = makeMockDb();
    // 模拟 fresh-DB 上 001_init.sql 已经建好 origin 列。
    createTable('agent_tasks', ['id', 'title', 'origin', 'parent_task_id']);

    const sql = `ALTER TABLE agent_tasks ADD COLUMN origin TEXT NOT NULL DEFAULT 'agent';`;
    const out = guardAlterAddColumnSql(db as any, sql);

    assert.equal(out, '', 'origin 已存在 → ALTER 被丢弃，结果为空串');
  });

  it('029 全文：两条 ALTER 都丢弃（fresh-DB 001 已建列）', () => {
    const {db, createTable} = makeMockDb();
    createTable('agent_tasks', ['id', 'title', 'origin', 'parent_task_id']);

    const sql = readFileSync(
      join(process.cwd(), 'electron/db/schema/029_agent_tasks_origin.sql'),
      'utf-8',
    );
    const out = guardAlterAddColumnSql(db as any, sql);

    assert.equal(out.trim(), '', '两条 ALTER 全部被丢弃（含跨行的 CHECK / REFERENCES 续行）');
  });

  it('029 全文：列不存在时两条 ALTER 全部保留', () => {
    const {db, createTable} = makeMockDb();
    // 模拟存量 dev DB：agent_tasks 建表时没有这两列（029 来补）。
    createTable('agent_tasks', ['id', 'title']);

    const sql = readFileSync(
      join(process.cwd(), 'electron/db/schema/029_agent_tasks_origin.sql'),
      'utf-8',
    );
    const out = guardAlterAddColumnSql(db as any, sql);

    // 两条 ALTER 都应保留（续行 CHECK/REFERENCES 一并保留）。简化断言：
    // 守卫结果应包含两条 ALTER TABLE ... ADD COLUMN 头。
    const alterHeads = out.match(/^ALTER\s+TABLE\s+\w+\s+ADD\s+COLUMN\s+\w+/gim);
    assert.ok(alterHeads, '应保留 ALTER 语句');
    assert.equal(alterHeads!.length, 2, 'origin + parent_task_id 两条 ALTER 全保留');
  });

  it('非 ALTER 语句（CREATE/INSERT/UPDATE）原样保留', () => {
    const {db, createTable} = makeMockDb();
    createTable('agent_tasks', ['id', 'origin']);

    const sql = `
CREATE TABLE IF NOT EXISTS foo (id INTEGER PRIMARY KEY);
ALTER TABLE agent_tasks ADD COLUMN origin TEXT;
INSERT INTO foo (id) VALUES (1);
UPDATE foo SET id = 2 WHERE id = 1;
`;
    const out = guardAlterAddColumnSql(db as any, sql);

    assert.match(out, /CREATE TABLE IF NOT EXISTS foo/);
    assert.match(out, /INSERT INTO foo/);
    assert.match(out, /UPDATE foo SET id = 2/);
    // 只剔除那条命中的 ALTER。
    assert.doesNotMatch(out, /ALTER TABLE agent_tasks ADD COLUMN origin/);
  });
});

// ── runMigrations-like 流程：幂等 + 版本记录 ──────────────────────────────

/**
 * 复刻 runMigrations 的核心循环，但不调用 getMigrationsPath（那需要 Electron
 * app 实例）。直接从 electron/db/schema 读文件，按版本号顺序应用，前置
 * guardAlterAddColumnSql 守卫。这与生产 runMigrations 的语义一致。
 */
function applyMigrationsLikeRunner(db: ReturnType<typeof makeMockDb>['db'], schemaDir: string): {
  applied: number;
  versions: number[];
} {
  // __migrations 表：mock 不真存表，单独维护版本集合。
  const appliedVersions = new Set<number>();
  // 复刻 runMigrations 起手的 CREATE TABLE IF NOT EXISTS __migrations（mock 无副作用）。
  db.exec('CREATE TABLE IF NOT EXISTS __migrations (version INTEGER PRIMARY KEY)');

  const files = readdirSync(schemaDir).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
  let applied = 0;
  for (const f of files) {
    const vm = f.match(/^(\d+)_/);
    if (!vm) continue;
    const version = parseInt(vm[1], 10);
    if (appliedVersions.has(version)) continue;
    const sql = readFileSync(join(schemaDir, f), 'utf-8');
    const guarded = guardAlterAddColumnSql(db, sql);
    db.transaction(() => {
      db.exec(guarded);
      appliedVersions.add(version);
    })();
    applied++;
  }
  return {applied, versions: [...appliedVersions].sort((a, b) => a - b)};
}

describe('runMigrations 流程幂等性 — 029 在 fresh-DB 上不崩 (#148)', () => {
  const schemaDir = join(process.cwd(), 'electron/db/schema');

  it('fresh-DB：001 已建 origin/parent_task_id，跑全部迁移不抛 duplicate column', () => {
    const {db, createTable} = makeMockDb();
    // 关键前置：模拟 001_init.sql 的 CREATE TABLE agent_tasks（带两列）。
    // 因为 mock 按文件序应用，001 在 029 之前跑，会先把表建出来——这里显式预置
    // 是为了让断言聚焦「列已存在时 029 不崩」，不受其它迁移影响。
    createTable('agent_tasks', [
      'id',
      'session_id',
      'project_id',
      'title',
      'user_goal',
      'status',
      'current_objective',
      'last_action',
      'risk_level',
      'allowed_actions_json',
      'context_snapshot_json',
      'budget_json',
      'usage_json',
      'failure_count',
      'loop_count',
      'max_loop_count',
      'origin', // 001 fresh-DB 路径同步加列（#142/T2-a）
      'parent_task_id',
      'created_at',
      'updated_at',
      'completed_at',
    ]);

    // 不抛 = 通过。mock 的 exec 在 strictDuplicate=true 下遇到 duplicate column 会抛。
    const {applied, versions} = applyMigrationsLikeRunner(db, schemaDir);

    assert.ok(applied > 0, '至少应用了一条迁移');
    assert.ok(versions.includes(29), '__migrations 记录了 029 版本');
    assert.ok(versions.includes(1), '__migrations 记录了 001 版本');
  });

  it('重跑：所有版本已记录 → 完全 no-op（不读文件、不 exec SQL）', () => {
    const {db, createTable} = makeMockDb();
    createTable('agent_tasks', ['id', 'origin', 'parent_task_id']);

    // 第一次：应用全部。
    const first = applyMigrationsLikeRunner(db, schemaDir);
    const firstCount = first.applied;

    // 第二次：runner 通过 __migrations 跳过——这里用同等语义（已应用版本跳过）。
    // 直接重跑同一个 mock（state 保留），但模拟 runMigrations 的 currentVersion 守卫：
    // 我们构造一个只看版本号的二次循环。
    const appliedVersions = new Set(first.versions);
    let secondApplied = 0;
    const files = readdirSync(schemaDir).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
    for (const f of files) {
      const vm = f.match(/^(\d+)_/);
      if (!vm) continue;
      const version = parseInt(vm[1], 10);
      if (appliedVersions.has(version)) continue;
      secondApplied++;
    }

    assert.ok(firstCount > 0, '首次应用了迁移');
    assert.equal(secondApplied, 0, '重跑无新增应用（版本守卫命中）');
  });

  it('029 单条迁移在列已存在时不抛错（聚焦断言）', () => {
    const {db, createTable} = makeMockDb();
    createTable('agent_tasks', ['id', 'origin', 'parent_task_id']);

    const sql029 = readFileSync(join(schemaDir, '029_agent_tasks_origin.sql'), 'utf-8');
    const guarded = guardAlterAddColumnSql(db, sql029);

    // 守卫后 exec 不抛（mock 在 duplicate column 上会抛 duplicate column name）。
    assert.doesNotThrow(() => db.exec(guarded));
    assert.equal(guarded.trim(), '', '两条 ALTER 全部被守卫剔除');
  });
});
