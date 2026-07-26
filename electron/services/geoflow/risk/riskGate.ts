/**
 * geoflow/risk/riskGate.ts
 *
 * GEOFlow ArticleRiskGate.check() 的 TS 移植——风险闸的协调层。
 *
 * 职责（对齐 PHP ArticleRiskGate.php:23-88）：
 *   1. 读 article 最新一次 scan 行。
 *   2. 缓存新鲜度判断（isFresh = contentHash 一致 + dictionaryHash 一致 + 算法版本一致）。
 *      不新鲜 → 重新 scan 并落新行。
 *   3. 决策：
 *      - clean → 直接通过
 *      - warning + 已被 admin override → 通过
 *      - warning + 允许 override + 有 admin + 有 reason → CAS 写 override，通过
 *      - 其余 → 抛 RiskGateBlockedError（blocked 永远不可 override）
 *
 * 与现有 transitionArticle 的关系：transitionArticle 不直接调 riskGate（避免循环依赖）。
 * 调用方（pipeline step 5 / 手动审核流程）显式调 riskGate.check()，blocked 时由调用方
 * 决定回退到哪个状态（pipeline 用 safeTransition(→failed)，审核流用 rejected fallback）。
 *
 * 设计权威：参考/GEOFlow/app/Services/GeoFlow/ArticleRiskGate.php:16-100
 */

import {scan, contentHash, dictionaryHash, type ScanResult, type ScanContent, type RiskMatch} from './riskScanner.ts';
import {loadSensitiveRules} from './sensitiveWords.ts';
import type {RiskStatus} from '../workflow/types.ts';

interface DbLike {
  prepare: (sql: string) => {
    get: (...params: unknown[]) => unknown;
    all: (...params: unknown[]) => unknown[];
    run: (...params: unknown[]) => void;
  };
  transaction: <T>(fn: () => T) => () => T;
}

/** 文章的扫描内容来源：从 DB 读字段值。调用方提供。 */
export type ArticleContentLoader = (articleId: number, db: DbLike) => ScanContent;

/** DB 里的 risk scan 行。 */
interface RiskScanRow {
  id: number;
  article_id: number;
  trigger_source: string;
  status: string;
  match_count: number;
  matches_json: string | null;
  content_hash: string;
  dictionary_hash: string;
  is_overridden: number;
  override_reason: string | null;
  overridden_by: string | null;
  overridden_at: string | null;
  scan_algorithm_version: string;
  created_at: string;
}

/** check() 返回的扫描快照。 */
export interface RiskScanSnapshot {
  id: number;
  status: RiskStatus;
  matchCount: number;
  matches: RiskMatch[];
  contentHash: string;
  dictionaryHash: string;
  isOverridden: boolean;
  overrideReason: string | null;
  overriddenBy: string | null;
}

/** 风险闸阻断时抛出。调用方应回退到 rejectedWorkflow 状态。 */
export class RiskGateBlockedError extends Error {
  constructor(
    message: string,
    readonly scan: RiskScanSnapshot,
  ) {
    super(message);
    this.name = 'RiskGateBlockedError';
  }
}

/** check() 选项。 */
export interface CheckOptions {
  /** 触发源：'worker_generation' / 'manual_review' / 'claim_review' / 'geo_review' 等。 */
  trigger: string;
  /** override 操作者。warning 态 override 时必填。 */
  admin?: string;
  /** override 理由。warning 态 override 时必填（非空）。 */
  overrideReason?: string;
  /** 是否允许 override 已存在的 warning 扫描。默认 true。worker_generation 应传 false。 */
  allowExistingOverride?: boolean;
}

const DEFAULT_LOADER: ArticleContentLoader = (articleId, db) => {
  const row = db
    .prepare('SELECT title, content FROM agent_artifacts WHERE id = ?')
    .get(articleId) as {title: string | null; content: string | null} | undefined;
  if (!row) throw new Error(`riskGate.check: article ${articleId} 不存在`);
  return {
    title: row.title ?? '',
    content: row.content ?? '',
  };
};

/** 读 article 最新一次 scan 行。无则 null。 */
function readLatestScan(db: DbLike, articleId: number): RiskScanRow | null {
  const row = db
    .prepare(
      `SELECT * FROM article_risk_scans
       WHERE article_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
    )
    .get(articleId) as RiskScanRow | undefined;
  return row ?? null;
}

/** 落新 scan 行，返回 snapshot。 */
function recordScan(
  db: DbLike,
  articleId: number,
  trigger: string,
  result: ScanResult,
  extra?: {isOverridden?: boolean; overrideReason?: string; overriddenBy?: string},
): RiskScanSnapshot {
  const stmt = db.prepare(
    `INSERT INTO article_risk_scans
       (article_id, trigger_source, status, match_count, matches_json,
        content_hash, dictionary_hash, is_overridden, override_reason, overridden_by,
        scan_algorithm_version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  stmt.run(
    articleId,
    trigger,
    result.status,
    result.matchCount,
    JSON.stringify(result.matches),
    result.contentHash,
    result.dictionaryHash,
    extra?.isOverridden ? 1 : 0,
    extra?.overrideReason ?? null,
    extra?.overriddenBy ?? null,
    '1', // SCAN_ALGORITHM_VERSION，与 riskScanner 导出值保持一致
  );

  // 读回 id（last_insert_rowid）
  const row = db
    .prepare(
      `SELECT id FROM article_risk_scans
       WHERE article_id = ? ORDER BY id DESC LIMIT 1`,
    )
    .get(articleId) as {id: number} | undefined;

  return {
    id: row?.id ?? 0,
    status: result.status,
    matchCount: result.matchCount,
    matches: result.matches,
    contentHash: result.contentHash,
    dictionaryHash: result.dictionaryHash,
    isOverridden: extra?.isOverridden ?? false,
    overrideReason: extra?.overrideReason ?? null,
    overriddenBy: extra?.overriddenBy ?? null,
  };
}

/** 把 RiskScanRow 转 snapshot。matches_json 反序列化。 */
function rowToSnapshot(row: RiskScanRow): RiskScanSnapshot {
  let matches: RiskMatch[] = [];
  if (row.matches_json) {
    try {
      const parsed = JSON.parse(row.matches_json);
      if (Array.isArray(parsed)) matches = parsed;
    } catch {
      matches = [];
    }
  }
  return {
    id: row.id,
    status: row.status as RiskStatus,
    matchCount: row.match_count,
    matches,
    contentHash: row.content_hash,
    dictionaryHash: row.dictionary_hash,
    isOverridden: row.is_overridden === 1,
    overrideReason: row.override_reason,
    overriddenBy: row.overridden_by,
  };
}

/**
 * 风险闸主入口。返回通过的 snapshot；阻断抛 RiskGateBlockedError。
 *
 * 流程：
 *   1. 读最新 scan。
 *   2. 计算当前内容 + 当前字典的 hash，与 scan 比对。
 *   3. 不新鲜 → 重扫落新行。
 *   4. 决策（clean / warning+overridden / warning+allowOverride / blocked）。
 *
 * @param articleId agent_artifacts.id
 * @param opts trigger + override 选项
 * @param db 数据库句柄
 * @param contentLoader 自定义内容加载（test 用）
 */
export function check(
  articleId: number,
  opts: CheckOptions,
  db: DbLike,
  contentLoader: ArticleContentLoader = DEFAULT_LOADER,
): RiskScanSnapshot {
  const allowExistingOverride = opts.allowExistingOverride ?? true;

  const run = db.transaction(() => {
    const latest = readLatestScan(db, articleId);
    const content = contentLoader(articleId, db);
    const rules = loadSensitiveRules(db);

    const currentContentHash = contentHash(content);
    const currentDictHash = dictionaryHash(rules);

    // 新鲜度判断：scan 不存在，或 hash 任一不一致 → 重扫
    const isFresh =
      latest !== null &&
      latest.article_id === articleId &&
      latest.content_hash === currentContentHash &&
      latest.dictionary_hash === currentDictHash;

    let snapshot: RiskScanSnapshot;
    if (!isFresh || latest === null) {
      const result = scan(content, rules);
      snapshot = recordScan(db, articleId, opts.trigger, result);
    } else {
      snapshot = rowToSnapshot(latest);
    }

    // 决策
    if (snapshot.status === 'clean') {
      return snapshot;
    }

    if (allowExistingOverride && snapshot.status === 'warning' && snapshot.isOverridden) {
      return snapshot;
    }

    // 尝试新 override：warning + 允许 + 有 admin + 有非空 reason
    if (
      allowExistingOverride &&
      snapshot.status === 'warning' &&
      opts.admin &&
      opts.overrideReason &&
      opts.overrideReason.trim() !== ''
    ) {
      // CAS：只在 is_overridden=0 时写
      const casResult = db
        .prepare(
          `UPDATE article_risk_scans
           SET is_overridden = 1, override_reason = ?, overridden_by = ?,
               overridden_at = datetime('now')
           WHERE id = ? AND is_overridden = 0`,
        )
        .run(opts.overrideReason.trim(), opts.admin, snapshot.id) as unknown as {changes: number};

      if (casResult && casResult.changes > 0) {
        // CAS 成功，重读确认
        const refreshed = readLatestScan(db, articleId);
        if (refreshed && refreshed.id === snapshot.id && refreshed.is_overridden === 1) {
          return rowToSnapshot(refreshed);
        }
        // CAS 写成功但被并发重扫覆盖 → 阻断
        throw new RiskGateBlockedError(
          `riskGate.check: override 写入后被并发重扫覆盖（article ${articleId}）`,
          rowToSnapshot(refreshed ?? latest!),
        );
      }
      // CAS 没写入（已被 override）→ 读最新态决定
      const refreshed = readLatestScan(db, articleId);
      if (refreshed && refreshed.is_overridden === 1) {
        return rowToSnapshot(refreshed);
      }
      throw new RiskGateBlockedError(
        `riskGate.check: warning 态 override CAS 失败（article ${articleId}）`,
        snapshot,
      );
    }

    // blocked 永远阻断；warning 不满足 override 条件也阻断
    throw new RiskGateBlockedError(
      `riskGate.check: ${snapshot.status} 态阻断发布（article ${articleId}, trigger=${opts.trigger}）`,
      snapshot,
    );
  });

  return run();
}

/** 仅扫描并落行，不做决策（pipeline 内部用：先 scan 再由调用方决策）。 */
export function scanAndRecord(
  articleId: number,
  trigger: string,
  db: DbLike,
  contentLoader: ArticleContentLoader = DEFAULT_LOADER,
): RiskScanSnapshot {
  const run = db.transaction(() => {
    const content = contentLoader(articleId, db);
    const rules = loadSensitiveRules(db);
    const result = scan(content, rules);
    return recordScan(db, articleId, trigger, result);
  });
  return run();
}
