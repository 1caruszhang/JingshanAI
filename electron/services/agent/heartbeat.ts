/**
 * heartbeat.ts
 *
 * #124/T4: task 执行中的"活着"信号——setInterval 定期 touch last_heartbeat_at，
 * reaper 据此判定 stuck。
 *
 * 三层分工里 reaper 的前置依赖：RetryPolicy 处理 node 级瞬时错误、Checkpointer
 * 处理 task 级崩溃恢复（thread state）、heartbeat + reaper 兜底 stuck 检测。
 *
 * 接入点：
 *   - geoAgentDeepAgentRuntime.runDeepAgentTask — 包裹整个 stream 循环
 *
 * #185 / Phase B5：原 articlePipelineService.executeArticlePipeline 接入点
 * 已退役（pipeline 删除）。v1/v2 agent runtime 是当前唯一 heartbeat 消费者。
 *
 * 单进程 Electron 长 lifecycle，clearInterval 清理是关键——runWithHeartbeat 强制
 * 在 finally 清，漏清会导致 phantom interval。
 */

import {touchHeartbeat} from './taskStateManager.ts';
import type {getDb} from '../../db/connection.ts';

type Db = ReturnType<typeof getDb>;

export interface HeartbeatOptions {
  /** touch 间隔，默认 30s。reaper 阈值 5min 远大于此，留足容错。 */
  intervalMs?: number;
  /** 可注入 db（测试用）。 */
  db?: Db;
}

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;

/**
 * 启动 heartbeat interval，返回 stop 函数。
 *
 * 立即 touch 一次（标记 task 开始执行），之后按 intervalMs 重复。
 * stop() 后 clearInterval，可重复调用（幂等）。
 *
 * 一般不直接用——优先用 {@link runWithHeartbeat} 包裹模式，自动清理。
 * 仅当包裹模式不适用（如 stream 循环手动控制生命周期）时直接用 start/stop 对。
 */
export function startHeartbeat(
  taskId: number,
  opts: HeartbeatOptions = {},
): () => void {
  const intervalMs = opts.intervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const db = opts.db;
  let stopped = false;
  let handle: ReturnType<typeof setInterval> | null = null;

  // 立即 touch 一次（标记开始）
  if (db) touchHeartbeat(taskId, db);
  else touchHeartbeat(taskId);

  handle = setInterval(() => {
    if (stopped) return;
    if (db) touchHeartbeat(taskId, db);
    else touchHeartbeat(taskId);
  }, intervalMs);

  return () => {
    if (stopped) return;
    stopped = true;
    if (handle !== null) {
      clearInterval(handle);
      handle = null;
    }
  };
}

/**
 * 包裹模式：启动 heartbeat → await fn → finally clearInterval。
 *
 * 无论 fn 成功或抛错都清 heartbeat，杜绝 phantom interval。
 * 适用于 agent runtime 等"有明确终点的任务"。
 *
 * @example
 * const result = await runWithHeartbeat(taskId, () => runDeepAgentTask(goal));
 */
export async function runWithHeartbeat<T>(
  taskId: number,
  fn: () => Promise<T>,
  opts: HeartbeatOptions = {},
): Promise<T> {
  const stop = startHeartbeat(taskId, opts);
  try {
    return await fn();
  } finally {
    stop();
  }
}
