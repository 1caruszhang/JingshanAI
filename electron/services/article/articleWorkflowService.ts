/**
 * articleWorkflowService.ts
 *
 * #135/T3c: 文章状态机统一转换（T1 设计落地）。
 *
 * T1 (#121) 把文章状态拆成两列：
 *   - status（生成态）：generating / draft / failed
 *   - review_status（审核态）：pending / claim_reviewed / claim_rejected /
 *     geo_reviewed / geo_rejected / approved / rejected
 *
 * {@link transitionArticle} 是状态机唯一入口：查当前态 → 校验合法转换图 → 在事务内
 * UPDATE + 审核类触发时 INSERT article_reviews 行。非法转换抛 {@link InvalidTransitionError}。
 *
 * 并发防护靠 SQLite 事务（单进程桌面端并发概率低，不启用 agent_locks）。
 * 现有 {@link updateArticleStatus}（articleRepository）保留为内部低级函数，仅供 reaper /
 * 迁移期使用；新代码一律走 transitionArticle。
 *
 * 设计权威：https://github.com/1caruszhang/jingshanAI/issues/121#issuecomment-5076845556
 */

import {getDb} from '../../db/connection.ts';
import type {ArticleGenStatus, ReviewStatus} from './articleTypes.ts';

/** 状态机拒绝非法转换时抛出。 */
export class InvalidTransitionError extends Error {
  constructor(
    message: string,
    readonly artifactId: number,
    readonly current: {status: ArticleGenStatus; reviewStatus: ReviewStatus},
    readonly target: {status?: ArticleGenStatus; reviewStatus?: ReviewStatus},
  ) {
    super(message);
    this.name = 'InvalidTransitionError';
  }
}

/** transitionArticle 的调用选项。 */
export interface TransitionOptions {
  /** 触发源：worker_generation / claim_review / geo_review / manual_review / reaper / pipeline_error … */
  trigger: string;
  /** 审核者标识：doubao / human / system。审核类转换必填，写 article_reviews.reviewer。 */
  reviewer?: string;
  /** 审核备注，写 article_reviews 行的 review_json.note（可选）。 */
  reviewNote?: string;
  /**
   * claim/geo 审核结果。false → 目标 reviewStatus 自动改写为对应的 *_rejected
   * （如 claim_review 审 passed=false → reviewStatus='claim_rejected'）。
   */
  passed?: boolean;
  /** 完整审核数据，写 article_reviews.review_json（与 reviewNote 合并）。 */
  reviewJson?: unknown;
  /**
   * 审核评分（0-100），写 article_reviews.score。
   * claim/geo 自动检测会产出 score；人工审核一般不填。
   */
  score?: number;
  /**
   * 风险提示列表，写 article_reviews.risk_warnings_json（JSON 数组）。
   * claim/geo 自动检测会产出 riskWarnings。
   */
  riskWarnings?: string[];
  /** 特殊场景强制覆盖（admin），默认 false。true 时跳过转换图校验。 */
  allowOverride?: boolean;
}

/** transitionArticle 的目标态：至少指定一个，可同时改两列。 */
export interface TransitionTarget {
  status?: ArticleGenStatus;
  reviewStatus?: ReviewStatus;
}

/** transitionArticle 执行后的快照状态。 */
export interface ArticleState {
  status: ArticleGenStatus;
  reviewStatus: ReviewStatus;
}

/**
 * 合法转换图（T1 §4）。
 *
 * 生成链（status）：
 *   generating → draft / failed
 *   draft → failed
 *
 * 审核链（review_status，仅 status='draft' 可进入）：
 *   pending → claim_reviewed / claim_rejected / rejected
 *   claim_reviewed → geo_reviewed / claim_rejected / geo_rejected / rejected
 *   claim_rejected → pending / rejected        （打回重审）
 *   geo_reviewed → approved / geo_rejected / rejected
 *   geo_rejected → pending / rejected           （打回重审）
 *   approved → rejected                         （人工可推翻）
 *
 * 注：claim_reviewed → geo_rejected 是 T1 §4 文字图未明列但 §3 语义隐含的边——
 * geo 审核执行于 claim_reviewed 态，审未过（passed=false）即落 geo_rejected。
 * applyPassedFlag 把 {reviewStatus:'geo_reviewed', passed:false} 改写为 geo_rejected，
 * 故必须有此边，否则 geo 拒绝路径走不通。
 *
 * 图的 key = `${status}|${reviewStatus}`，value = 该态允许进入的 {status?, reviewStatus?} 集合。
 * 空字符串匹配表示"任意"（如审核链对 status 无要求时）。
 */
const ALLOWED_TRANSITIONS: Record<string, Array<Partial<ArticleState>>> = {
  // 生成链
  'generating|pending': [
    {status: 'draft'}, // finalize → 进入审核链
    {status: 'failed'}, // 生成失败 / reaper
  ],
  'generating|claim_reviewed': [{status: 'draft'}, {status: 'failed'}],
  'generating|geo_reviewed': [{status: 'draft'}, {status: 'failed'}],
  'generating|approved': [{status: 'draft'}, {status: 'failed'}],
  'generating|rejected': [{status: 'draft'}, {status: 'failed'}],
  'generating|claim_rejected': [{status: 'draft'}, {status: 'failed'}],
  'generating|geo_rejected': [{status: 'draft'}, {status: 'failed'}],

  // draft 态：生成已完成，进入审核链
  'draft|pending': [
    {reviewStatus: 'claim_reviewed'},
    {reviewStatus: 'claim_rejected'},
    {reviewStatus: 'rejected'},
    {status: 'failed'}, // reaper / 手动
  ],
  'draft|claim_reviewed': [
    {reviewStatus: 'geo_reviewed'},
    {reviewStatus: 'claim_rejected'}, // geo 前发现 claim 问题
    {reviewStatus: 'geo_rejected'}, // geo 审核执行后未过（passed=false）
    {reviewStatus: 'rejected'},
    {status: 'failed'},
  ],
  'draft|claim_rejected': [
    {reviewStatus: 'pending'}, // 打回重审
    {reviewStatus: 'rejected'},
    {status: 'failed'},
  ],
  'draft|geo_reviewed': [
    {reviewStatus: 'approved'},
    {reviewStatus: 'geo_rejected'},
    {reviewStatus: 'rejected'},
    {status: 'failed'},
  ],
  'draft|geo_rejected': [
    {reviewStatus: 'pending'}, // 打回重审
    {reviewStatus: 'rejected'},
    {status: 'failed'},
  ],
  'draft|approved': [
    {reviewStatus: 'rejected'}, // 人工可推翻
    {status: 'failed'},
  ],

  // failed 是终态：不可原地复活（需重新生成，走新 artifact）
  // → 不出现在图的 key 中，任何转换都非法。
};

/** passed=false 时把目标 reviewStatus 改写为对应的 *_rejected。 */
function applyPassedFlag(
  target: TransitionTarget,
  passed: boolean | undefined,
): TransitionTarget {
  if (passed === undefined || passed) return target;
  if (target.reviewStatus === 'claim_reviewed') return {...target, reviewStatus: 'claim_rejected'};
  if (target.reviewStatus === 'geo_reviewed') return {...target, reviewStatus: 'geo_rejected'};
  return target;
}

/** 判断 (current → target) 是否在合法转换图内。 */
function isLegalTransition(current: ArticleState, target: TransitionTarget): boolean {
  const key = `${current.status}|${current.reviewStatus}`;
  const allowed = ALLOWED_TRANSITIONS[key];
  if (!allowed) return false; // failed 或未知态
  return allowed.some(
    (a) =>
      (a.status === undefined || a.status === target.status) &&
      (a.reviewStatus === undefined || a.reviewStatus === target.reviewStatus),
  );
}

/** 读取 artifact 当前的 status + review_status。 */
function getCurrentState(
  artifactId: number,
  db: ReturnType<typeof getDb>,
): ArticleState {
  const row = db
    .prepare('SELECT status, review_status FROM agent_artifacts WHERE id = ?')
    .get(artifactId) as {status: string; review_status: string} | undefined;
  if (!row) {
    throw new Error(`transitionArticle: artifact ${artifactId} 不存在`);
  }
  return {
    status: row.status as ArticleGenStatus,
    reviewStatus: row.review_status as ReviewStatus,
  };
}

/** 是否为审核类转换（需写 article_reviews 行）。 */
function isReviewTransition(target: TransitionTarget): boolean {
  return target.reviewStatus !== undefined && target.reviewStatus !== 'pending';
}

/**
 * 执行文章状态机转换。T1 (#121) 的唯一状态机入口。
 *
 * 流程：查当前态 → 校验合法转换 → 事务内 UPDATE + INSERT review。
 * 非法转换（如 failed→draft、generating→approved、跳过 claim）抛 {@link InvalidTransitionError}。
 * 审核类转换（reviewStatus 改为任意 claim 或 geo 值、或 approved/rejected）会写一行 article_reviews。
 *
 * @example
 * // 生成完成
 * transitionArticle(id, {status: 'draft'}, {trigger: 'worker_generation'});
 * // claim 审核未过
 * transitionArticle(id, {reviewStatus: 'claim_reviewed'}, {trigger: 'claim_review', reviewer: 'doubao', passed: false});
 */
export function transitionArticle(
  artifactId: number,
  target: TransitionTarget,
  opts: TransitionOptions,
  db: ReturnType<typeof getDb> = getDb(),
): ArticleState {
  if (target.status === undefined && target.reviewStatus === undefined) {
    throw new Error('transitionArticle: target 至少指定 status 或 reviewStatus 之一');
  }

  const effectiveTarget = applyPassedFlag(target, opts.passed);
  const current = getCurrentState(artifactId, db);

  if (!opts.allowOverride && !isLegalTransition(current, effectiveTarget)) {
    throw new InvalidTransitionError(
      `非法状态转换：${current.status}/${current.reviewStatus} → ` +
        `${effectiveTarget.status ?? '(不变)'}/${effectiveTarget.reviewStatus ?? '(不变)'}` +
        `（trigger=${opts.trigger}）`,
      artifactId,
      current,
      effectiveTarget,
    );
  }

  // 事务内：UPDATE agent_artifacts + 审核类触发时 INSERT article_reviews
  const run = db.transaction(() => {
    const now = new Date().toISOString();
    if (effectiveTarget.status !== undefined || effectiveTarget.reviewStatus !== undefined) {
      const sets: string[] = ['updated_at = ?'];
      const params: unknown[] = [now];
      if (effectiveTarget.status !== undefined) {
        sets.push('status = ?');
        params.push(effectiveTarget.status);
      }
      if (effectiveTarget.reviewStatus !== undefined) {
        sets.push('review_status = ?');
        params.push(effectiveTarget.reviewStatus);
      }
      params.push(artifactId);
	      db.prepare(`UPDATE agent_artifacts SET ${sets.join(', ')} WHERE id = ?`).run(...params);

	      // #147-finding / #151：前端 17 处仍读 article_artifacts_meta.status（T1 退役未实现），
	      // transitionArticle 作为 T1 唯一状态入口，在事务内同步 meta.status——调用方不需
	      // 手动双写。将来 meta.status 真退役时删此行即可。
	      if (effectiveTarget.status !== undefined) {
	        db.prepare(
	          `UPDATE article_artifacts_meta SET status = ?, updated_at = ? WHERE artifact_id = ?`,
	        ).run(effectiveTarget.status, now, artifactId);
	      }
	    }

	    if (isReviewTransition(effectiveTarget)) {
      const artifact = db
        .prepare('SELECT project_id FROM agent_artifacts WHERE id = ?')
        .get(artifactId) as {project_id: number} | undefined;
      const reviewType: 'claim' | 'geo' | 'manual' =
        effectiveTarget.reviewStatus?.startsWith('claim') ? 'claim' :
        effectiveTarget.reviewStatus?.startsWith('geo') ? 'geo' : 'manual';
      const reviewJson = {
        ...(opts.reviewJson as Record<string, unknown> | undefined),
        ...(opts.reviewNote ? {note: opts.reviewNote} : {}),
        trigger: opts.trigger,
        toReviewStatus: effectiveTarget.reviewStatus,
      };
      db.prepare(
        `INSERT INTO article_reviews
         (artifact_id, project_id, review_type, reviewer, passed, score,
          review_json, risk_warnings_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        artifactId,
        artifact?.project_id ?? 0,
        reviewType,
        opts.reviewer ?? 'system',
        opts.passed === false ? 0 : 1,
        opts.score ?? null,
        JSON.stringify(reviewJson),
        opts.riskWarnings ? JSON.stringify(opts.riskWarnings) : null,
        now,
      );
    }
  });

  run();

  return {
    status: effectiveTarget.status ?? current.status,
    reviewStatus: effectiveTarget.reviewStatus ?? current.reviewStatus,
  };
}

/**
 * 安全转换：失败分支专用。任何错误（artifact 不存在 / 非法转换）都吞掉只 log，
 * 保证调用方（pipeline catch 块 / reaper）的原始错误不被状态机二次失败掩盖。
 */
export function safeTransition(
  artifactId: number,
  target: TransitionTarget,
  opts: TransitionOptions,
  db: ReturnType<typeof getDb> = getDb(),
): void {
  try {
    transitionArticle(artifactId, target, opts, db);
  } catch (err) {
    // 不重抛：失败分支的次级失败不应掩盖原始错误
    console.warn(
      `[safeTransition] artifact ${artifactId} 转 ${JSON.stringify(target)} 失败：`,
      (err as Error).message,
    );
  }
}

/**
 * 更新草稿正文（draft:update 的唯一副作用）。
 *
 * #143/T2-b：状态写点统一走 transitionArticle（draft:review / claim / geo），
 * 这里只更 content，**绝不碰 status / review_status 列**——避免绕过状态机的
 * 裸 UPDATE（之前的 bug 是 `status = COALESCE(?, status)`）。导出以便单测
 * 锁死该契约。
 */
export function updateDraftContent(
  artifactId: number,
  content: string,
  db: ReturnType<typeof getDb> = getDb(),
): void {
  db.prepare(
    "UPDATE agent_artifacts SET content = ?, updated_at = datetime('now') WHERE id = ?",
  ).run(content, artifactId);
}
