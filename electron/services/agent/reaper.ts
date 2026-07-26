/**
 * reaper.ts
 *
 * #124/T4: stuck task 兜底扫描 + 回收。三层分工的第三层：
 *   - LangGraph RetryPolicy：node 级瞬时错误（LLM 429/超时）
 *   - LangGraph Checkpointer：task 级崩溃恢复（thread state，本票只铺 read seam）
 *   - reaper（本模块）：兜底 stuck 检测 + 按 origin 分流回收
 *
 * ## 扫描策略
 *
 * 扫 status IN ('running','waiting_user_input','paused','retrying') AND stuck：
 *   - last_heartbeat_at < now - HEARTBEAT_STUCK_THRESHOLD_MS（heartbeat 启用的 task）
 *   - OR last_heartbeat_at IS NULL AND updated_at < now - HEARTBEAT_STUCK_THRESHOLD_MS
 *     （兼容旧 task / heartbeat 未触发的 task）
 *
 * 默认阈值 5min。heartbeat 30s touch，5min 内应有 ~10 次 touch；超过阈值未 touch
 * 即视为 stuck（LLM hang / 死循环 / 进程崩溃后未清 interval）。
 *
 * ## 回收动作（按 origin 区分）
 *
 * - origin='ipc' 且 attempt_count < max_retry_count（确定性 task，可重放）：
 *     1. transitionTask(→'retrying', trigger='reaper_stuck')
 *     2. 旧 artifact → safeTransitionArticle(→'failed')（终态旧产出）
 *     3. incrementAttemptCount
 *     4. fire-and-forget executeArticlePipeline(原 input 重建)
 *   input 不可重建（缺字段）→ 直接走 failed 分支（不冒险重派）
 * - origin='ipc' 且 attempt_count >= max_retry_count（重试预算耗尽）：
 *     transitionTask(→'failed') + 旧 artifact safeTransitionArticle(→'failed')
 * - origin='agent'（任何 attempt_count，非确定性 CEO 对话流）：
 *     transitionTask(→'failed') — 不自动重派，靠 pendingTasksContext 给 CEO 上下文
 *     + 用户手动 retry IPC 恢复。盲重派 CEO 风险（重复决策 / 重复消耗 token）高于价值。
 * - origin='resumed'：按 agent 路径处理（标 failed，不重派）。
 *
 * ## 与 riskGate 的关系
 *
 * 正交。riskGate.check() 是 pass-or-kill（warning 软警告不阻断，blocked 才 throw），
 * 它不碰 agent_tasks、不设任何 task 暂停态。reaper 不会因 risk 触发动作——
 * risk 触发的 failed 是"业务拒绝"不是"卡死"，不在 reaper 范围。
 *
 * 设计权威：https://github.com/1caruszhang/jingshanAI/issues/124（T4 grilling resolution）
 */

import {getDb} from '../../db/connection.ts';
import type {getDb as getDbType} from '../../db/connection.ts';
import {
  ACTIVE_TASK_STATUSES,
  getRetryBudget,
  incrementAttemptCount,
  markTaskFailed,
  safeTransitionTask,
  transitionTask,
} from './taskStateManager.ts';
import {safeTransition} from '../article/articleWorkflowService.ts';

type Db = ReturnType<typeof getDbType>;

/** reaper 判定 stuck 的时间阈值（ms）。heartbeat 30s touch，5min 内应有 ~10 次。 */
export const HEARTBEAT_STUCK_THRESHOLD_MS = 5 * 60 * 1000;

/** reaper 单次扫描配置。 */
export interface ScanOptions {
  /** 覆盖默认阈值（测试用）。 */
  thresholdMs?: number;
  /** 可注入 db（测试用）。 */
  db?: Db;
  /** 可注入 now（测试用）。 */
  now?: () => Date;
  /** 可注入 redispatch（测试用，避免真跑 executeArticlePipeline）。 */
  redispatch?: typeof redispatchIpcTask;
}

/** 扫到的 stuck task 描述。 */
export interface StuckTask {
  taskId: number;
  status: string;
  origin: string;
  attemptCount: number;
  maxRetryCount: number;
  /** 关联的最新 article artifact（可能为 null——非文章 task 或无产出）。 */
  artifactId: number | null;
}

/**
 * 扫 stuck tasks。
 *
 * 不做任何写操作——纯查询。reaper 单测的稳定锚点。
 */
export function scanStuckTasks(opts: ScanOptions = {}): StuckTask[] {
  const db = opts.db ?? getDb();
  const thresholdMs = opts.thresholdMs ?? HEARTBEAT_STUCK_THRESHOLD_MS;
  const now = opts.now ?? (() => new Date());
  const cutoff = new Date(now().getTime() - thresholdMs).toISOString();

  const sql = `
    SELECT
      t.id AS taskId,
      t.status AS status,
      t.origin AS origin,
      t.attempt_count AS attemptCount,
      t.max_retry_count AS maxRetryCount,
      (SELECT a.id FROM agent_artifacts a
         WHERE a.task_id = t.id AND a.artifact_type = 'article'
         ORDER BY a.id DESC LIMIT 1) AS artifactId
    FROM agent_tasks t
    WHERE t.status IN (${ACTIVE_TASK_STATUSES.map(() => '?').join(', ')})
      AND (
        (t.last_heartbeat_at IS NOT NULL AND t.last_heartbeat_at < ?)
        OR
        (t.last_heartbeat_at IS NULL AND t.updated_at < ?)
      )
    ORDER BY t.id ASC
  `;
  const rows = db
    .prepare(sql)
    .all(...ACTIVE_TASK_STATUSES, cutoff, cutoff) as StuckTask[];
  return rows;
}

/** 单 task 回收结果。 */
export interface ReapResult {
  taskId: number;
  action: 'redispatched' | 'failed_budget_exhausted' | 'failed_agent_origin' |
          'failed_input_unrebuildable' | 'failed_unknown_origin' | 'skipped';
  artifactId?: number;
  /** 重建的 pipeline input（仅 redispatched 时有）。 */
  rebuiltInput?: unknown;
  error?: string;
}

/**
 * 单 task 回收（按 origin 分流）。
 *
 * 不抛错——任何异常都计入 ReapResult.error，调用方（runReaperPass）汇总。
 */
export async function reapTask(
  taskId: number,
  opts: {db?: Db; redispatch?: typeof redispatchIpcTask} = {},
): Promise<ReapResult> {
  const db = opts.db ?? getDb();
  const redispatch = opts.redispatch ?? redispatchIpcTask;

  // 读 task 基本信息（origin / retry budget）
  let task: {origin: string; attemptCount: number; maxRetryCount: number; artifactId: number | null};
  try {
    const budget = getRetryBudget(taskId, db);
    const row = db
      .prepare('SELECT origin FROM agent_tasks WHERE id = ?')
      .get(taskId) as {origin: string} | undefined;
    if (!row) {
      return {taskId, action: 'skipped', error: 'task 不存在（可能已被并发回收）'};
    }
    const artifactRow = db
      .prepare(
        `SELECT id FROM agent_artifacts WHERE task_id = ? AND artifact_type = 'article'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(taskId) as {id: number} | undefined;
    task = {
      origin: row.origin,
      attemptCount: budget.attemptCount,
      maxRetryCount: budget.maxRetryCount,
      artifactId: artifactRow?.id ?? null,
    };
  } catch (err) {
    return {taskId, action: 'skipped', error: `读取 task 失败：${(err as Error).message}`};
  }

  // 失败旧 artifact（任何分支都需要终态化旧产出，避免遗留 'generating' 僵尸）
  const failArtifact = (artifactId: number | null) => {
    if (artifactId === null) return;
    safeTransition(artifactId, {status: 'failed'}, {trigger: 'reaper_stuck'}, db);
  };

  // 分流：origin='ipc' 且预算未耗尽 → 尝试重派
  if (task.origin === 'ipc' && task.attemptCount < task.maxRetryCount) {
    // 先标 retrying（合法转换：running/waiting_user_input/paused → retrying 都允许）
    try {
      transitionTask(taskId, 'retrying', {trigger: 'reaper_stuck', currentObjective: 'reaper 自动重派'}, db);
    } catch (err) {
      // 转换失败（如并发已改态）→ 直接 failed 兜底
      markTaskFailed(taskId, `reaper 转换 retrying 失败：${(err as Error).message}`, 'reaper_stuck', db);
      failArtifact(task.artifactId);
      return {taskId, action: 'failed_budget_exhausted', artifactId: task.artifactId ?? undefined, error: (err as Error).message};
    }

    failArtifact(task.artifactId);
    incrementAttemptCount(taskId, db);

    // 尝试重建 input + 重派
    try {
      const input = rebuildPipelineInput(taskId, db);
      if (!input) {
        markTaskFailed(taskId, 'reaper 无法重建 pipeline input（metadata 缺字段）', 'reaper_stuck', db);
        return {taskId, action: 'failed_input_unrebuildable', artifactId: task.artifactId ?? undefined};
      }
      // fire-and-forget——reaper 不等待重派结果（重派会再次 heartbeat + 自己写终态）。
      // 若重派自身失败（如网络异常），它自己会写 failed 终态；reaper 下一次 pass 会扫到。
      // 这里只负责"启动重派" + 立即返回 redispatched。
      void redispatch(input).catch((redispatchErr) => {
        // 防御性兜底：redispatch 抛错但没自己写终态 → 标 failed（防止留 retrying 僵尸）
        console.error(`[reaper] redispatch 抛错 task ${taskId}：`, redispatchErr);
        markTaskFailed(taskId, `reaper 重派失败：${(redispatchErr as Error).message}`, 'reaper_stuck', db);
      });
      return {taskId, action: 'redispatched', artifactId: task.artifactId ?? undefined, rebuiltInput: input};
    } catch (err) {
      markTaskFailed(taskId, `reaper 重建 input 抛错：${(err as Error).message}`, 'reaper_stuck', db);
      return {taskId, action: 'failed_input_unrebuildable', artifactId: task.artifactId ?? undefined, error: (err as Error).message};
    }
  }

  // origin='ipc' 预算耗尽 / origin='agent' / origin='resumed' / 未知 origin → 标 failed
  let action: ReapResult['action'];
  if (task.origin === 'ipc') {
    action = 'failed_budget_exhausted';
  } else if (task.origin === 'agent' || task.origin === 'resumed') {
    action = 'failed_agent_origin';
  } else {
    action = 'failed_unknown_origin';
  }
  markTaskFailed(taskId, `reaper 标记 stuck（origin=${task.origin}）`, 'reaper_stuck', db);
  failArtifact(task.artifactId);
  return {taskId, action, artifactId: task.artifactId ?? undefined};
}

/**
 * 单次 reaper pass：扫 + 回收 + 汇总。
 *
 * 每个 reapTask 独立 try/catch，单 task 失败不阻断其他。
 * 单进程内 reaper scheduler 60s 调一次本函数。
 */
export async function runReaperPass(opts: ScanOptions = {}): Promise<ReaperPassResult> {
  const stuck = scanStuckTasks(opts);
  const results: ReapResult[] = [];
  for (const s of stuck) {
    try {
      const r = await reapTask(s.taskId, {db: opts.db, redispatch: opts.redispatch});
      results.push(r);
    } catch (err) {
      // reapTask 内部已 try/catch，这里防御性兜底
      results.push({
        taskId: s.taskId,
        action: 'skipped',
        error: `reapTask 抛错：${(err as Error).message}`,
      });
    }
  }
  return summarize(results);
}

/** reaper pass 汇总。 */
export interface ReaperPassResult {
  scanned: number;
  redispatched: number;
  failed: number;
  skipped: number;
  results: ReapResult[];
}

function summarize(results: ReapResult[]): ReaperPassResult {
  let redispatched = 0;
  let failed = 0;
  let skipped = 0;
  for (const r of results) {
    if (r.action === 'redispatched') redispatched++;
    else if (r.action.startsWith('failed_')) failed++;
    else skipped++;
  }
  return {scanned: results.length, redispatched, failed, skipped, results};
}

/**
 * 从 article_artifacts_meta 重建 ExecuteArticlePipelineInput。
 *
 * meta 存 target_question + article_strategy_type + support_article_type：
 *   - strategy='ranking_article' → articleType='ranking'
 *   - 其他 → articleType=supportArticleType（news/review/consultation）
 *
 * 缺字段 / 无 meta → 返回 null（调用方降级 failed）。
 *
 * 注：本函数返回的 input 不含可选字段（title/competitors/eventSummary/adoptedSources），
 * 这些字段在原始 pipeline 调用中可能由用户填入，reaper 重建时不冒险猜——
 * 让 pipeline 用默认 fallback。
 */
export function rebuildPipelineInput(
  taskId: number,
  db: Db,
): {projectId: number; articleType: 'ranking' | 'news' | 'review' | 'consultation'; targetQuestion: string} | null {
  try {
    const row = db
      .prepare(
        `SELECT
           t.project_id AS projectId,
           m.target_question AS targetQuestion,
           m.article_strategy_type AS strategy,
           m.support_article_type AS supportArticleType
         FROM agent_tasks t
         LEFT JOIN agent_artifacts a ON a.task_id = t.id AND a.artifact_type = 'article'
         LEFT JOIN article_artifacts_meta m ON m.artifact_id = a.id
         WHERE t.id = ?
         ORDER BY a.id DESC
         LIMIT 1`,
      )
      .get(taskId) as {
        projectId: number | null;
        targetQuestion: string | null;
        strategy: string | null;
        supportArticleType: string | null;
      } | undefined;

    if (!row || row.projectId === null || !row.targetQuestion || !row.strategy) {
      return null;
    }

    let articleType: 'ranking' | 'news' | 'review' | 'consultation';
    if (row.strategy === 'ranking_article') {
      articleType = 'ranking';
    } else if (
      row.supportArticleType === 'news' ||
      row.supportArticleType === 'review' ||
      row.supportArticleType === 'consultation'
    ) {
      articleType = row.supportArticleType;
    } else {
      // support_article_type 缺或非法 → 无法确定具体类型，不冒险重派
      return null;
    }

    return {
      projectId: row.projectId,
      articleType,
      targetQuestion: row.targetQuestion,
    };
  } catch {
    return null;
  }
}

/**
 * IPC task 重派——抽出来供 reaper 和 retry IPC 共享。
 *
 * fire-and-forget：调用方不 await。pipeline 内部会重新 heartbeat + 写终态。
 * 故意不传 taskId——reaper 已标旧 task 为 retrying + 终态化旧 artifact，
 * 重派应走"自建新 task"路径（origin='ipc'），与首次调用语义一致。
 *
 * 避免循环依赖：本模块不直接 import articlePipelineService（pipeline import
 * 了 taskStateManager 会形成环），用动态 import。
 */
export async function redispatchIpcTask(
  input: {projectId: number; articleType: 'ranking' | 'news' | 'review' | 'consultation'; targetQuestion: string},
): Promise<void> {
  const {executeArticlePipeline} = await import('../article/articlePipelineService.ts');
  void executeArticlePipeline({
    projectId: input.projectId,
    articleType: input.articleType,
    targetQuestion: input.targetQuestion,
    // 不传 taskId：让 pipeline 自建新 task（origin='ipc'）
  }).catch((err) => {
    console.error(`[reaper] redispatchIpcTask 失败（projectId=${input.projectId}, type=${input.articleType}）：`, err);
  });
}
