/**
 * geoflow/risk/sensitiveWords.ts
 *
 * 敏感词字典的数据访问层 + 内存缓存。
 *
 * - 加载时一次性 SELECT 全表（JingShanAI 桌面单用户，字典量级小，全量缓存合理）。
 * - ruleCacheVersion 用 sensitive_word_meta 表的版本号做缓存失效：任何 CRUD 操作
 *   先 bump 版本号，下次 loadSensitiveRules() 检测到版本变化就重新加载。
 * - 提供 bump()/add()/update()/remove() 写操作，统一在事务内 bump 版本号。
 *
 * 设计权威：参考/GEOFlow/app/Models/SensitiveWord.php 的 ruleCacheVersion 机制。
 */

import type {SensitiveRule} from './riskScanner.ts';
import type {Severity} from '../workflow/types.ts';

/** better-sqlite3 最小接口（与现有代码风格一致，便于 mock）。 */
interface DbLike {
  prepare: (sql: string) => {
    get: (...params: unknown[]) => unknown;
    all: (...params: unknown[]) => unknown[];
    run: (...params: unknown[]) => void;
  };
  transaction: <T>(fn: () => T) => () => T;
}

interface SensitiveWordRow {
  id: number;
  word: string;
  severity: string;
  category: string | null;
  suggestion: string | null;
  applies_to: string | null; // JSON
  is_enabled: number;
  rule_cache_version: number;
}

let cachedRules: SensitiveRule[] | null = null;
let cachedVersion: number | null = null;

/** 读取全局缓存版本号。无 meta 行时返回 1。 */
function readVersion(db: DbLike): number {
  const row = db
    .prepare("SELECT value FROM sensitive_word_meta WHERE key = 'rule_cache_version'")
    .get() as {value: string} | undefined;
  return row ? parseInt(row.value, 10) || 1 : 1;
}

/** 把 DB 行转 SensitiveRule。 */
function rowToRule(row: SensitiveWordRow): SensitiveRule {
  let appliesTo: string[] | undefined;
  if (row.applies_to) {
    try {
      const parsed = JSON.parse(row.applies_to);
      if (Array.isArray(parsed)) appliesTo = parsed.filter((x) => typeof x === 'string');
    } catch {
      appliesTo = undefined;
    }
  }
  return {
    word: row.word,
    severity: row.severity as Severity,
    category: row.category ?? undefined,
    suggestion: row.suggestion ?? undefined,
    appliesTo,
  };
}

/**
 * 加载所有启用的敏感词规则。带版本号缓存——版本未变时返回内存副本。
 *
 * @param forceReload 强制重新加载（管理界面修改后调用）。
 */
export function loadSensitiveRules(db: DbLike, forceReload = false): SensitiveRule[] {
  const version = readVersion(db);
  if (!forceReload && cachedRules && cachedVersion === version) {
    return cachedRules;
  }
  const rows = db
    .prepare('SELECT * FROM sensitive_words WHERE is_enabled = 1 ORDER BY id')
    .all() as SensitiveWordRow[];
  cachedRules = rows.map(rowToRule);
  cachedVersion = version;
  return cachedRules;
}

/** 失效内存缓存（test 用，或外部直接改 DB 后调用）。 */
export function invalidateCache(): void {
  cachedRules = null;
  cachedVersion = null;
}

/** bump 版本号。在事务里和写操作一起跑。 */
function bumpVersion(db: DbLike): void {
  db.prepare(
    "UPDATE sensitive_word_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'rule_cache_version'",
  ).run();
}

/** 新增敏感词。appliesTo 为空数组或 undefined = 全字段。 */
export function addSensitiveWord(
  db: DbLike,
  input: {
    word: string;
    severity: Severity;
    category?: string;
    suggestion?: string;
    appliesTo?: string[];
  },
): void {
  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO sensitive_words (word, severity, category, suggestion, applies_to)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(
      input.word,
      input.severity,
      input.category ?? null,
      input.suggestion ?? null,
      input.appliesTo && input.appliesTo.length > 0 ? JSON.stringify(input.appliesTo) : null,
    );
    bumpVersion(db);
  });
  tx();
  invalidateCache();
}

/** 更新敏感词。 */
export function updateSensitiveWord(
  db: DbLike,
  id: number,
  patch: Partial<{
    word: string;
    severity: Severity;
    category: string | null;
    suggestion: string | null;
    appliesTo: string[] | null;
    isEnabled: boolean;
  }>,
): void {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.word !== undefined) {
    sets.push('word = ?');
    params.push(patch.word);
  }
  if (patch.severity !== undefined) {
    sets.push('severity = ?');
    params.push(patch.severity);
  }
  if (patch.category !== undefined) {
    sets.push('category = ?');
    params.push(patch.category);
  }
  if (patch.suggestion !== undefined) {
    sets.push('suggestion = ?');
    params.push(patch.suggestion);
  }
  if (patch.appliesTo !== undefined) {
    sets.push('applies_to = ?');
    params.push(patch.appliesTo && patch.appliesTo.length > 0 ? JSON.stringify(patch.appliesTo) : null);
  }
  if (patch.isEnabled !== undefined) {
    sets.push('is_enabled = ?');
    params.push(patch.isEnabled ? 1 : 0);
  }
  if (sets.length === 0) return;
  sets.push("updated_at = datetime('now')");
  params.push(id);

  const tx = db.transaction(() => {
    db.prepare(`UPDATE sensitive_words SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    bumpVersion(db);
  });
  tx();
  invalidateCache();
}

/** 删除敏感词。 */
export function removeSensitiveWord(db: DbLike, id: number): void {
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM sensitive_words WHERE id = ?').run(id);
    bumpVersion(db);
  });
  tx();
  invalidateCache();
}
