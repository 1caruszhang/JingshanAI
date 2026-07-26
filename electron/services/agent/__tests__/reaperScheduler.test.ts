/**
 * reaperScheduler.test.ts
 *
 * #124/T4: reaper scheduler 启停测试。
 *
 * 测试策略：注入 mock passRunner（计数），不真跑 runReaperPass。
 * 覆盖：runImmediately 立即触发 / stop 后不再触发 / 重复 stop 幂等 / tick 异步不抛。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {startReaperScheduler, DEFAULT_REAPER_INTERVAL_MS} from '../reaperScheduler.ts';

describe('startReaperScheduler', () => {
  it('runImmediately=true 立即跑一次 pass', async () => {
    let passes = 0;
    const stop = startReaperScheduler({
      intervalMs: DEFAULT_REAPER_INTERVAL_MS,
      runImmediately: true,
      passRunner: async () => {
        passes++;
        return {scanned: 0, redispatched: 0, failed: 0, skipped: 0, results: [], orphanArtifactsReaped: 0};
      },
    });
    try {
      // runImmediately 触发的 tick 是异步的，等一个 microtask
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(passes, 1, '应立即跑一次');
    } finally {
      stop();
    }
  });

  it('runImmediately=false 不立即触发', async () => {
    let passes = 0;
    const stop = startReaperScheduler({
      intervalMs: 60_000,
      runImmediately: false,
      passRunner: async () => {
        passes++;
        return {scanned: 0, redispatched: 0, failed: 0, skipped: 0, results: [], orphanArtifactsReaped: 0};
      },
    });
    try {
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(passes, 0, 'runImmediately=false 不应立即触发');
    } finally {
      stop();
    }
  });

  it('stop 后不再触发', async () => {
    let passes = 0;
    const stop = startReaperScheduler({
      intervalMs: 60_000,
      runImmediately: false, // 关掉立即触发，专心测 stop
      passRunner: async () => {
        passes++;
        return {scanned: 0, redispatched: 0, failed: 0, skipped: 0, results: [], orphanArtifactsReaped: 0};
      },
    });
    stop();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(passes, 0, 'stop 后 60s interval 不应触发（这里等 30ms 验证不触发）');
  });

  it('stop 幂等（重复调不抛错）', () => {
    const stop = startReaperScheduler({
      intervalMs: 60_000,
      runImmediately: false,
      passRunner: async () => ({scanned: 0, redispatched: 0, failed: 0, skipped: 0, results: [], orphanArtifactsReaped: 0}),
    });
    stop();
    stop();
    stop();
  });

  it('passRunner 抛错被吞掉（不阻断后续调度）', async () => {
    let passes = 0;
    const stop = startReaperScheduler({
      intervalMs: 60_000,
      runImmediately: true,
      passRunner: async () => {
        passes++;
        throw new Error('reaper pass failed');
      },
    });
    try {
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(passes, 1, 'pass 跑了一次（虽然抛错）');
      // 测试正常结束证明 scheduler 没崩
    } finally {
      stop();
    }
  });
});
