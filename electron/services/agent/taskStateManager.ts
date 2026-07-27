/**
 * taskStateManager.ts
 *
 * #124/T4: agent_tasks 状态机统一入口（参照 T1 的 articleWorkflowService.transitionArticle）。
 *
 * 现状（T4 落地前）：13 处裸 `UPDATE agent_tasks SET status=...` 散在 handlers.ts /
 * articlePipelineService.ts / geoAgentDeepAgentRuntime.ts。本模块是状态机的**唯一入口**，
 * 校验合法转换图；非 taskStateManager 路径的裸 UPDATE 重构另开票（不在本票范围）。
 *
 * 状态空间（6 个活跃流转态，对齐 TaskStatus 类型）：
 *   running / waiting_user_input / paused / retrying / completed / failed
 * （created / cancelled 是带外态：created 由 agentTask:create INSERT 后立即转 running，
 *  cancelled 由 agentTask:cancel 直接置位——都不走 transitionTask，因为 created 是瞬态、
 *  cancelled 是用户显式动作不需要校验。）
 *
 * 转换图见 {@link TASK_TRANSITIONS}。终态：completed / failed（无出边）。
 *
 * 并发防护靠 SQLite 事务（单进程桌面端，对齐 transitionArticle 风格）。
 *
 * 设计权威：https://github.com/1caruszhang/jingshanAI/issues/124（T4 grilling resolution）
 */

import {getDb} from '../../db/connection.ts';
import type {TaskStatus} from '../../../src/types/domain.ts';

/** 状态机拒绝非法转换时抛出。 */
export class InvalidTaskTransitionError extends Error {
  constructor(
    message: string,
    readonly taskId: number,
    readonly current: TaskStatus,
    readonly target: TaskStatus,
  ) {
    super(message);
    this.name = 'InvalidTaskTransitionError';
  }
}

/**
 * 合法转换图（T4）。
 *
 * 图的 key = 当前 status，value = 该态允许进入的目标 status 集合。
 *
 * 活跃流转：
 *   running → waiting_user_input（HITL 中断）/ paused（用户暂停）/ retrying（reaper 自动）/ failed / completed
 *   waiting_user_input → running（resume）/ failed（reaper 兜底）
 *   paused → running（resume）/ failed（reaper 兜底）
 *   retrying → running（重派起步）/ failed（重派前发现不可重建 input）
 *
 * 终态：completed / failed（不出现在 key 中，任何转换都非法）。
 *
 * 注意：reaper 标 stuck task → retrying 是合法的（running → retrying）；
 * reaper 直接标 failed 也合法（任何活跃态 → failed）。
 */
const TASK_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  // created / cancelled 是带外态（不经 transitionTask）——列在图里仅为类型完整。
  // created 由 agentTask:create INSERT 后立即转 running（直接裸 UPDATE）；
  // cancelled 由 agentTask:cancel 直接置位。两者都不会作为 source 进入 transitionTask。
  created: [],
  cancelled: [],
  running: ['waiting_user_input', 'paused', 'retrying', 'failed', 'completed'],
  waiting_user_input: ['running', 'failed'],
  paused: ['running', 'failed'],
  retrying: ['running', 'failed'],
  completed: [], // 终态
  failed: [], // 终态
};

/**
 * 活跃态集合（reaper 扫描范围）。
 *
 * #124/T4 code-review 修复：**不含 `waiting_user_input`**。HITL 中断态的任务在
 * 等用户审批/回复，可能长时间（>reaper 阈值）无心跳——这是合法的"等人"状态，
 * 不是 stuck。把它纳入 reaper 会误杀正在等待用户决策的任务。
 *
 * waiting_user_input 的回收靠用户主动（resume / cancel / timeout by product decision），
 * 不靠 reaper。
 *
 * paused 同理也是"等人"态（用户暂停），但从 transition 图上 paused 是用户显式动作
 * 的产物，理论上不该长期停留——保留在 reaper 范围内作为兜底（如用户暂停后忘记恢复）。
 * 若产品决定 paused 也不该被 reap，再从这里删。
 */
export const ACTIVE_TASK_STATUSES: readonly TaskStatus[] = [
  'running',
  'paused',
  'retrying',
];

/** transitionTask 的调用选项。 */
export interface TaskTransitionOptions {
  /** 触发源：worker_run / graph_interrupted / manual_pause / manual_resume / manual_retry / reaper_stuck / pipeline_completed / pipeline_error … */
  trigger: string;
  /** 可选 last_action 文本（进度标签）。 */
  lastAction?: string;
  /** 可选 current_objective 文本（任务目标）。 */
  currentObjective?: string;
}

/** transitionTask 执行后的快照状态。 */
export interface TaskState {
  status: TaskStatus;
}

/** 判断 (current → target) 是否在合法转换图内。 */
export function isLegalTaskTransition(current: TaskStatus, target: TaskStatus): boolean {
  const allowed = TASK_TRANSITIONS[current];
  return allowed !== undefined && allowed.includes(target);
}

/** 读取 task 当前的 status。 */
function getCurrentStatus(taskId: number, db: ReturnType<typeof getDb>): TaskStatus {
  const row = db
    .prepare('SELECT status FROM agent_tasks WHERE id = ?')
    .get(taskId) as {status: string} | undefined;
  if (!row) {
    throw new Error(`transitionTask: task ${taskId} 不存在`);
  }
  return row.status as TaskStatus;
}

/**
 * 执行 agent_tasks 状态机转换。T4 (#124) 的状态机入口。
 *
 * 流程：查当前 status → 校验合法转换 → 事务内 UPDATE。
 * 非法转换（如 completed → running、failed → retrying）抛 {@link InvalidTaskTransitionError}。
 *
 * 不接受 created / cancelled 作为 target（带外态）；调用方应直接裸 UPDATE 这两个态。
 * 旧 task 的非法 status 值（如已删除的 'planning'）会被当作未知态拒绝转换——
 * 这是预期的，强迫历史脏数据先 normalize 再流转。
 *
 * @example
 * // pipeline 成功
 * transitionTask(taskId, 'completed', {trigger: 'pipeline_completed'});
 * // reaper 发现 stuck 且可重派
 * transitionTask(taskId, 'retrying', {trigger: 'reaper_stuck'});
 */
export function transitionTask(
  taskId: number,
  target: TaskStatus,
  opts: TaskTransitionOptions,
  db: ReturnType<typeof getDb> = getDb(),
): TaskState {
  if (target !== 'running' && target !== 'waiting_user_input' &&
      target !== 'paused' && target !== 'retrying' &&
      target !== 'completed' && target !== 'failed') {
    throw new Error(`transitionTask: 非法 target '${target}'（仅 6 个活跃流转态可用）`);
  }

  const current = getCurrentStatus(taskId, db);

  if (!isLegalTaskTransition(current, target)) {
    throw new InvalidTaskTransitionError(
      `非法 task 状态转换：${current} → ${target}（trigger=${opts.trigger}）`,
      taskId,
      current,
      target,
    );
  }

  const run = db.transaction(() => {
    const now = new Date().toISOString();
    const sets: string[] = ['status = ?', 'updated_at = ?'];
    const params: unknown[] = [target, now, taskId];
    if (opts.lastAction !== undefined) {
      sets.push('last_action = ?');
      params.splice(params.length - 1, 0, opts.lastAction);
    }
    if (opts.currentObjective !== undefined) {
      sets.push('current_objective = ?');
      params.splice(params.length - 1, 0, opts.currentObjective);
    }
    // completed 态顺便写 completed_at；failed 不写（与原 completePipelineTask 对称，
    // #185 / Phase B5：completePipelineTask / failPipelineTask 已随 pipeline 退役，
    // 此处保留 completed_at 的不对称写法以避免行为变更）
    if (target === 'completed') {
      sets.push('completed_at = ?');
      params.splice(params.length - 1, 0, now);
    }
    db.prepare(`UPDATE agent_tasks SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  });

  run();

  return {status: target};
}

/**
 * 安全转换：失败分支专用（对齐 transitionArticle 的 safeTransition）。
 * 任何错误（task 不存在 / 非法转换）都吞掉只 log，保证调用方（pipeline catch /
 * reaper）的原始错误不被状态机二次失败掩盖。
 */
export function safeTransitionTask(
  taskId: number,
  target: TaskStatus,
  opts: TaskTransitionOptions,
  db: ReturnType<typeof getDb> = getDb(),
): void {
  try {
    transitionTask(taskId, target, opts, db);
  } catch (err) {
    console.warn(
      `[safeTransitionTask] task ${taskId} 转 ${target} 失败：`,
      (err as Error).message,
    );
  }
}

/**
 * 失败终态便捷方法（reaper / agent runtime 失败分支）。
 *
 * 等价于 `safeTransitionTask(taskId, 'failed', {trigger, currentObjective: reason})`。
 * reason 写入 current_objective（截断到 120 字符，对齐原 failPipelineTask 习惯）。
 *
 * #185 / Phase B5：原 failPipelineTask 已随 pipeline 退役，本函数是当前唯一
 * 失败终态入口（reaper + retry handler 共用）。
 */
export function markTaskFailed(
  taskId: number,
  reason: string,
  trigger: string,
  db: ReturnType<typeof getDb> = getDb(),
): void {
  const objective = reason.slice(0, 120);
  safeTransitionTask(taskId, 'failed', {trigger, currentObjective: objective}, db);
}

/**
 * 单点 touch heartbeat——setInterval 调它更新 last_heartbeat_at。
 *
 * 防御性吞错：heartbeat 失败不应阻断任务执行。
 */
export function touchHeartbeat(
  taskId: number,
  db: ReturnType<typeof getDb> = getDb(),
): void {
  try {
    db.prepare(
      `UPDATE agent_tasks SET last_heartbeat_at = datetime('now') WHERE id = ?`,
    ).run(taskId);
  } catch (err) {
    console.warn(`[touchHeartbeat] task ${taskId} 失败：`, (err as Error).message);
  }
}

/**
 * 读取 task 的重试预算（attempt_count / max_retry_count）。
 * reaper 决定 IPC task 自动重派还是降级 failed 用。
 */
export function getRetryBudget(
  taskId: number,
  db: ReturnType<typeof getDb> = getDb(),
): {attemptCount: number; maxRetryCount: number} {
  const row = db
    .prepare('SELECT attempt_count, max_retry_count FROM agent_tasks WHERE id = ?')
    .get(taskId) as {attempt_count: number; max_retry_count: number} | undefined;
  if (!row) {
    throw new Error(`getRetryBudget: task ${taskId} 不存在`);
  }
  return {attemptCount: row.attempt_count, maxRetryCount: row.max_retry_count};
}

/**
 * 自增 attempt_count（reaper 自动重派 / 手动 retry 时调）。
 * 不走 transitionTask——attempt_count 是计数器不是状态。
 */
export function incrementAttemptCount(
  taskId: number,
  db: ReturnType<typeof getDb> = getDb(),
): void {
  db.prepare(
    `UPDATE agent_tasks SET attempt_count = attempt_count + 1, updated_at = datetime('now') WHERE id = ?`,
  ).run(taskId);
}
