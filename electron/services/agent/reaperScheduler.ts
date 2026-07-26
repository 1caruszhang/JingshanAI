/**
 * reaperScheduler.ts
 *
 * #124/T4: reaper 定时调度器。setInterval 周期性调 runReaperPass。
 *
 * 时机：
 *   - app 启动时立刻跑一次（崩溃恢复场景，复用 main.ts 现有启动钩子时机）
 *   - 之后每 60s 跑一次（兜底 hang）
 *
 * scheduler 启动返回 stop 函数；app before-quit 时调 stop 清 interval，
 * 避免 phantom interval 阻止 quit。
 *
 * 设计权威：https://github.com/1caruszhang/jingshanAI/issues/124
 */

import {getDb} from '../../db/connection.ts';
import {runReaperPass} from './reaper.ts';

/** reaper 扫描间隔（ms）。 */
export const DEFAULT_REAPER_INTERVAL_MS = 60_000;

export interface ReaperSchedulerOptions {
  intervalMs?: number;
  /** 是否在启动时立刻跑一次（崩溃恢复）。默认 true。 */
  runImmediately?: boolean;
  /** 可注入 runReaperPass（测试用）。 */
  passRunner?: typeof runReaperPass;
}

/**
 * 启动 reaper scheduler，返回 stop 函数。
 *
 * @example
 * const stop = startReaperScheduler();
 * app.on('before-quit', () => stop());
 */
export function startReaperScheduler(opts: ReaperSchedulerOptions = {}): () => void {
  const intervalMs = opts.intervalMs ?? DEFAULT_REAPER_INTERVAL_MS;
  const runImmediately = opts.runImmediately ?? true;
  const passRunner = opts.passRunner ?? runReaperPass;

  let stopped = false;
  let handle: ReturnType<typeof setInterval> | null = null;

  const tick = () => {
    if (stopped) return;
    passRunner().catch((err) => {
      console.error('[reaperScheduler] runReaperPass 抛错（继续调度）：', err);
    });
  };

  if (runImmediately) {
    // 异步触发，不阻塞 app whenReady
    tick();
  }
  handle = setInterval(tick, intervalMs);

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
 * 便捷方法：跑一次 reaper pass（手动触发 / 测试用）。
 *
 * 供 main.ts 启动时显式调用（如果不想用 scheduler 的 runImmediately 选项）。
 */
export async function runReaperOnce(): Promise<void> {
  const _db = getDb(); // 确保 db 已初始化
  void _db;
  await runReaperPass();
}
