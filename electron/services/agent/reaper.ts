/**
 * reaper.ts
 *
 * #124/T4: stuck task 兜底扫描 + 回收。三层分工的第三层：
 *   - LangGraph RetryPolicy：node 级瞬时错误（LLM 429/超时）
 *   - LangGraph Checkpointer：task 级崩溃恢复（thread state，本票只铺 read seam）
 *   - reaper（本模块）：兜底 stuck 检测 + 清理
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
 * ## 回收动作（统一标 failed，不自动重派）
 *
 * 历史设计（#124/T4）曾对 origin='ipc' 的 stuck task 自动重派 executeArticlePipeline。
 * 但实践发现：生成环境本身有问题时（缺 confirmed facts / LLM 报错 / 配置缺失），
 * 重派会反复制造垃圾稿件——每次重启 Electron 都触发一次自动生成。用户报告
 * 「每次刷新都生成一篇文档」即此问题。
 *
 * 新策略：reaper 只负责清理——所有 stuck task 统一 markTaskFailed(→'failed') +
 * 终态化关联 artifact。恢复交由用户手动点 retry IPC（retry 路径仍复用本模块
 * 的 rebuildPipelineInput + redispatchIpcTask，但只在用户显式触发时调用）。
 *
 * 另外 reapOrphanGeneratingArtifacts 清理孤儿 generating artifact（进程崩溃/
 * 手动关闭等场景下 pipeline catch 没机会执行，artifact 卡在 'generating'）。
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
  markTaskFailed,
} from './taskStateManager.ts';
import {safeTransition} from '../article/articleWorkflowService.ts';

type Db = ReturnType<typeof getDbType>;

/** reaper 判定 stuck 的时间阈值（ms）。heartbeat 30s touch，5min 内应有 ~10 次。 */
export const HEARTBEAT_STUCK_THRESHOLD_MS = 5 * 60 * 1000;

/**
 * 「非确定性 agent task」origin 集合（#184 / Phase B4）。
 *
 * 这些 origin 起 task 都跑 agent runtime（v1 geoAgentDeepAgentRuntime 或 v2 ceoAgentV2），
 * stuck 时直接标 failed 靠 retry IPC 恢复（agent 任务不确定，重派会产垃圾稿件）。
 * - 'agent'：chat 入口用户手动起
 * - 'ipc-button'：按钮入口起（T3 §2.2 收口到 agentTask:run）
 * - 'resumed'：retry/resume 路径起的 task
 */
const AGENT_TASK_ORIGINS = new Set(['agent', 'ipc-button', 'resumed']);

/** reaper 单次扫描配置。 */
export interface ScanOptions {
  /** 覆盖默认阈值（测试用）。 */
  thresholdMs?: number;
  /** 可注入 db（测试用）。 */
  db?: Db;
  /** 可注入 now（测试用）。 */
  now?: () => Date;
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
  action: 'failed_budget_exhausted' | 'failed_agent_origin' |
          'failed_unknown_origin' | 'skipped';
  artifactId?: number;
  error?: string;
}

/**
 * 单 task 回收（按 origin 分流）。
 *
 * 不抛错——任何异常都计入 ReapResult.error，调用方（runReaperPass）汇总。
 */
export async function reapTask(
  taskId: number,
  opts: {db?: Db} = {},
): Promise<ReapResult> {
  const db = opts.db ?? getDb();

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

  // 所有 stuck task 统一标 failed——不再自动重派。
  //
  // 历史设计（#124/T4）曾对 origin='ipc' 且 attempt_count < max_retry_count 的
  // stuck task 自动重派 executeArticlePipeline。但实践发现：生成环境本身有问题时
  // （缺 confirmed facts / LLM 报错 / 配置缺失），重派会反复制造垃圾稿件——每次
  // 重启 Electron 都触发一次自动生成。用户报告「每次刷新都生成一篇文档」即此问题。
  //
  // 新策略：reaper 只负责清理（标 failed + 终态化 artifact），恢复交由用户手动点
  // retry IPC。彻底杜绝自动重派副作用。
  //
  // origin 分流（#184 / Phase B4）：
  //   - 'ipc' → 走确定性 pipeline 重派路径语义（pipeline 退役后该 origin 自然消亡，
  //     保留分支仅作 ADR-0001 双路径收敛兼容期的兜底）
  //   - 'agent' / 'ipc-button' / 'resumed' → 非确定性 agent task，stuck 时直接标
  //     failed 靠 retry IPC 恢复（T3 §2.2 把按钮起的 chat 任务归入此类）
  let action: ReapResult['action'];
  if (task.origin === 'ipc') {
    action = 'failed_budget_exhausted';
  } else if (AGENT_TASK_ORIGINS.has(task.origin)) {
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
      const r = await reapTask(s.taskId, {db: opts.db});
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
  // 清理孤儿 generating artifact：进程崩溃/手动关闭等场景下，pipeline 的 catch
  // 分支没机会执行，artifact 卡在 'generating' 而 task 已是终态或不存在。这些
  // 孤儿会被 scanStuckTasks 漏掉（它只扫活跃 task），这里单独扫一次。
  const orphanArtifactsReaped = reapOrphanGeneratingArtifacts(opts.db);
  return {...summarize(results), orphanArtifactsReaped};
}

/** reaper pass 汇总。 */
export interface ReaperPassResult {
  scanned: number;
  failed: number;
  skipped: number;
  results: ReapResult[];
  /** 本次 pass 清理的孤儿 generating artifact 数。 */
  orphanArtifactsReaped: number;
}

function summarize(results: ReapResult[]): Omit<ReaperPassResult, 'orphanArtifactsReaped'> {
  let failed = 0;
  let skipped = 0;
  for (const r of results) {
    if (r.action.startsWith('failed_')) failed++;
    else skipped++;
  }
  return {scanned: results.length, failed, skipped, results};
}

/**
 * 清理孤儿 generating artifact。
 *
 * pipeline 正常失败时 catch 分支会 safeTransition(artifact, →failed)；但进程崩溃 /
 * 手动关闭 Electron 等场景下 catch 没机会执行，artifact 卡在 'generating'。这些孤儿
 * 不会被 scanStuckTasks 扫到（它只扫活跃 task），DraftsView 永远显示「生成中」。
 *
 * 本函数扫所有 status='generating' 的 article artifact，凡对应的 task 不在活跃态
 * （或 task 不存在）就标 failed。事务内执行，单 artifact 失败不阻断其他。
 */
export function reapOrphanGeneratingArtifacts(db: Db = getDb()): number {
  // 找所有 generating 的 article artifact，LEFT JOIN 它们的 task。
  // task 不存在（task_id NULL 或行被删）OR task 不在活跃态 → 孤儿。
  const orphans = db
    .prepare(
      `SELECT a.id AS artifactId
       FROM agent_artifacts a
       LEFT JOIN agent_tasks t ON t.id = a.task_id
       WHERE a.artifact_type = 'article'
         AND a.status = 'generating'
         AND (t.id IS NULL OR t.status NOT IN (${ACTIVE_TASK_STATUSES.map(() => '?').join(', ')}))`,
    )
    .all(...ACTIVE_TASK_STATUSES) as Array<{artifactId: number}>;

  if (orphans.length === 0) return 0;

  let reaped = 0;
  for (const {artifactId} of orphans) {
    try {
      safeTransition(artifactId, {status: 'failed'}, {trigger: 'reaper_orphan_generating'}, db);
      reaped++;
    } catch (err) {
      // safeTransition 内部已 try/catch 吞错，这里防御性兜底
      console.warn(`[reaper] reapOrphanGeneratingArtifacts: artifact ${artifactId} 清理失败:`, err);
    }
  }
  if (reaped > 0) {
    console.info(`[reaper] 清理了 ${reaped} 个孤儿 generating artifact`);
  }
  return reaped;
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
