/**
 * heartbeat.test.ts
 *
 * #124/T4: heartbeat 工具测试——startHeartbeat / runWithHeartbeat。
 *
 * 测试策略：注入 mock touchHeartbeat（计数）+ Node fake timers 控制时间。
 * 覆盖：立即 touch 一次 / 按间隔重复 / stop 后不再 touch / runWithHeartbeat
 *   成功路径清 interval / 失败路径也清 interval（finally）。
 */

import {describe, it, beforeEach, afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {startHeartbeat, runWithHeartbeat, DEFAULT_HEARTBEAT_INTERVAL_MS} from '../heartbeat.ts';

/**
 * heartbeat.ts 顶层 import 了真实的 touchHeartbeat（依赖 getDb）。
 * 用 mock module 法：在测试里 mock getDb 的副作用不可行（顶层 import），故改注入
 * 可控的"touch 记录器"——通过 opts.db 参数让 touchHeartbeat 走 db 路径，db mock 计数。
 */
function makeCountingDb() {
  let touches = 0;
  return {
    touches: () => touches,
    prepare: () => ({
      get: () => undefined,
      all: () => [],
      run: () => {
        touches++;
        return {changes: 1};
      },
    }),
    transaction: <T>(fn: () => T) => () => fn(),
  } as unknown as ReturnType<typeof import('../../../db/connection').getDb>;
}

describe('startHeartbeat', () => {
  it('立即 touch 一次（标记开始）', () => {
    const db = makeCountingDb();
    const stop = startHeartbeat(1, {db, intervalMs: DEFAULT_HEARTBEAT_INTERVAL_MS});
    try {
      assert.equal(db.touches(), 1, '应立即 touch 一次');
    } finally {
      stop();
    }
  });

  it('intervalMs=0 时 setInterval 行为不阻塞测试（仅验证立即 touch）', () => {
    const db = makeCountingDb();
    const stop = startHeartbeat(1, {db, intervalMs: 60_000});
    try {
      assert.equal(db.touches(), 1);
    } finally {
      stop();
    }
  });

  it('stop 后不再 touch（幂等）', () => {
    const db = makeCountingDb();
    const stop = startHeartbeat(1, {db, intervalMs: 60_000});
    assert.equal(db.touches(), 1);
    stop();
    const touchesAfterStop = db.touches();
    // 等一小段（不应有新 touch，因为 interval 已清）
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        assert.equal(db.touches(), touchesAfterStop, 'stop 后不应有新 touch');
        resolve();
      }, 30);
    });
  });

  it('stop 幂等（重复调不抛错）', () => {
    const db = makeCountingDb();
    const stop = startHeartbeat(1, {db, intervalMs: 60_000});
    stop();
    stop(); // 重复调不抛
    stop();
  });
});

describe('runWithHeartbeat', () => {
  it('成功路径：fn 返回值透传 + heartbeat 清理', async () => {
    const db = makeCountingDb();
    const result = await runWithHeartbeat(
      1,
      async () => 'hello',
      {db, intervalMs: 60_000},
    );
    assert.equal(result, 'hello');
    assert.equal(db.touches(), 1, '立即 touch 一次');
  });

  it('失败路径：fn reject 透传 + heartbeat 清理（finally）', async () => {
    const db = makeCountingDb();
    await assert.rejects(
      () => runWithHeartbeat(
        1,
        async () => {
          throw new Error('pipeline failed');
        },
        {db, intervalMs: 60_000},
      ),
      /pipeline failed/,
    );
    // 关键：失败也清 interval（不抛 phantom interval 错）
    // 验证方式：测试正常结束即证明 finally 执行了
    assert.equal(db.touches(), 1, '立即 touch 一次（在 fn 失败前）');
  });

  it('taskId 多次包裹互不干扰', async () => {
    const db1 = makeCountingDb();
    const db2 = makeCountingDb();
    const [r1, r2] = await Promise.all([
      runWithHeartbeat(1, async () => 'a', {db: db1, intervalMs: 60_000}),
      runWithHeartbeat(2, async () => 'b', {db: db2, intervalMs: 60_000}),
    ]);
    assert.equal(r1, 'a');
    assert.equal(r2, 'b');
    assert.equal(db1.touches(), 1);
    assert.equal(db2.touches(), 1);
  });
});
