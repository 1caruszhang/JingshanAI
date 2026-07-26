/**
 * publishWorkflowService.test.ts
 *
 * #125/T5-impl: transitionPublish 状态机测试（参照 taskStateManager.test.ts 风格）。
 *
 * 测试策略：注入 mock db（内存状态 + prepare 按 SQL 模式分发 get/all/run + transaction）。
 * 覆盖：转换图合法性 / 合法转换 / 非法转换抛 InvalidPublishTransitionError / 终态无出边 /
 *   published 边同事务写 4 列（修零写入者 bug） / safeTransitionPublish 吞错 /
 *   markPublishFailed 便捷方法。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {
  transitionPublish,
  safeTransitionPublish,
  markPublishFailed,
  isLegalPublishTransition,
  InvalidPublishTransitionError,
  getCurrentPublishStatus,
  planPublish,
  executePublish,
} from '../publishWorkflowService.ts';

/** 内存 db：模拟 better-sqlite3 的 prepare/get/run + transaction。 */
function makeDb(initial: {
  status: string;
  published_url?: string | null;
  published_at?: string | null;
  external_id?: string | null;
  actual_price?: number | null;
  /** SELECT project_id, artifact_id 返回（kickVisibility 用） */
  record?: {project_id: number; artifact_id: number | null};
}) {
  const state = {
    status: initial.status,
    published_url: initial.published_url ?? null,
    published_at: initial.published_at ?? null,
    external_id: initial.external_id ?? null,
    actual_price: initial.actual_price ?? null,
  };
  let insertIdSeq = 100;

  return {
    state,
    prepare(sql: string) {
      return {
        get: (..._args: unknown[]) => {
          if (/SELECT status FROM publish_records/.test(sql)) {
            return {status: state.status};
          }
          if (/SELECT project_id, artifact_id FROM publish_records/.test(sql)) {
            return initial.record ?? undefined;
          }
          return undefined;
        },
        all: () => [] as unknown[],
        run: (...args: unknown[]) => {
          if (/INSERT INTO publish_records/.test(sql)) {
            return {changes: 1, lastInsertRowid: BigInt(++insertIdSeq)};
          }
          if (/UPDATE publish_records/.test(sql)) {
            // 解析 SET 子句列序：按 ? 出现顺序匹配
            const setClause = sql.split('WHERE')[0];
            const colOrder: string[] = [];
            const re = /(\w+)\s*=\s*\?/g;
            let m: RegExpExecArray | null;
            while ((m = re.exec(setClause)) !== null) colOrder.push(m[1]);
            let argIdx = 0;
            for (const col of colOrder) {
              const val = args[argIdx];
              argIdx++;
              if (col === 'status') state.status = val as string;
              else if (col === 'published_url') state.published_url = val as string | null;
              else if (col === 'published_at') state.published_at = val as string | null;
              else if (col === 'external_id') state.external_id = val as string | null;
              else if (col === 'actual_price') state.actual_price = val as number | null;
            }
            return {changes: 1};
          }
          return {changes: 0};
        },
      };
    },
    transaction<T>(fn: () => T): () => T {
      return () => fn();
    },
  } as unknown as ReturnType<typeof import('../../../db/connection').getDb>;
}

// ── isLegalPublishTransition 纯函数 ──────────────────────────────────────────

describe('isLegalPublishTransition — 转换图 (#125/T5-impl)', () => {
  it('pending → publishing / rejected / failed 都合法', () => {
    for (const t of ['publishing', 'rejected', 'failed'] as const) {
      assert.equal(isLegalPublishTransition('pending', t), true, `pending → ${t} 应合法`);
    }
  });

  it('publishing → published / failed 合法，其他非法', () => {
    assert.equal(isLegalPublishTransition('publishing', 'published'), true);
    assert.equal(isLegalPublishTransition('publishing', 'failed'), true);
    assert.equal(isLegalPublishTransition('publishing', 'rejected'), false);
    assert.equal(isLegalPublishTransition('publishing', 'pending'), false);
  });

  it('published 终态：无任何合法出边', () => {
    for (const t of ['pending', 'publishing', 'failed', 'rejected'] as const) {
      assert.equal(isLegalPublishTransition('published', t), false, `published → ${t} 应非法`);
    }
  });

  it('failed 终态：无任何合法出边', () => {
    for (const t of ['pending', 'publishing', 'published', 'rejected'] as const) {
      assert.equal(isLegalPublishTransition('failed', t), false, `failed → ${t} 应非法`);
    }
  });

  it('rejected 终态：无任何合法出边', () => {
    for (const t of ['pending', 'publishing', 'published', 'failed'] as const) {
      assert.equal(isLegalPublishTransition('rejected', t), false, `rejected → ${t} 应非法`);
    }
  });
});

// ── transitionPublish ────────────────────────────────────────────────────────

describe('transitionPublish — 合法转换 (#125/T5-impl)', () => {
  it('pending → publishing（manual_approve）', () => {
    const db = makeDb({status: 'pending'});
    const result = transitionPublish(1, 'publishing', {trigger: 'manual_approve'}, db);
    assert.equal(result.status, 'publishing');
    assert.equal(db.state.status, 'publishing');
  });

  it('pending → rejected（manual_reject，合法化 rejected 入枚举）', () => {
    const db = makeDb({status: 'pending'});
    transitionPublish(1, 'rejected', {trigger: 'manual_reject'}, db);
    assert.equal(db.state.status, 'rejected');
  });

  it('publishing → published（publish_execute）', () => {
    const db = makeDb({status: 'publishing'});
    transitionPublish(
      1,
      'published',
      {
        trigger: 'publish_execute',
        publishedUrl: 'https://example.com/article/1',
        externalId: 'ext-001',
        actualPrice: 99.5,
      },
      db,
    );
    assert.equal(db.state.status, 'published');
  });

  it('published 边同事务写 4 列（修零写入者 bug）', () => {
    const db = makeDb({status: 'publishing'});
    transitionPublish(
      42,
      'published',
      {
        trigger: 'publish_execute',
        publishedUrl: 'https://example.com/a',
        externalId: 'ext-42',
        actualPrice: 12.34,
      },
      db,
    );
    assert.equal(db.state.published_url, 'https://example.com/a', 'published_url 应被写入');
    assert.notEqual(db.state.published_at, null, 'published_at 应被写入（ISO now）');
    assert.equal(db.state.external_id, 'ext-42', 'external_id 应被写入');
    assert.equal(db.state.actual_price, 12.34, 'actual_price 应被写入');
  });

  it('published 边缺省 opts 时不写 4 列（保持 NULL）', () => {
    const db = makeDb({status: 'publishing'});
    transitionPublish(1, 'published', {trigger: 'publish_execute'}, db);
    assert.equal(db.state.published_url, null);
    assert.equal(db.state.external_id, null);
    assert.equal(db.state.actual_price, null);
    // published_at 仍被写入（ISO now invariant）
    assert.notEqual(db.state.published_at, null);
  });

  it('pending → failed（reaper 兜底）', () => {
    const db = makeDb({status: 'pending'});
    transitionPublish(1, 'failed', {trigger: 'publish_failed'}, db);
    assert.equal(db.state.status, 'failed');
  });

  it('publishing → failed（publish 异常）', () => {
    const db = makeDb({status: 'publishing'});
    transitionPublish(1, 'failed', {trigger: 'publish_error'}, db);
    assert.equal(db.state.status, 'failed');
  });
});

describe('transitionPublish — 非法转换 (#125/T5-impl)', () => {
  it('published → publishing 抛 InvalidPublishTransitionError', () => {
    const db = makeDb({status: 'published'});
    assert.throws(
      () => transitionPublish(1, 'publishing', {trigger: 'bug'}, db),
      (err: unknown) => err instanceof InvalidPublishTransitionError,
    );
    assert.equal(db.state.status, 'published', '状态不应被非法转换改变');
  });

  it('failed → publishing 抛错（终态不可复活）', () => {
    const db = makeDb({status: 'failed'});
    assert.throws(
      () => transitionPublish(1, 'publishing', {trigger: 'bug'}, db),
      (err: unknown) => err instanceof InvalidPublishTransitionError,
    );
  });

  it('rejected → pending 抛错（终态不可复活）', () => {
    const db = makeDb({status: 'rejected'});
    assert.throws(
      () => transitionPublish(1, 'pending', {trigger: 'bug'}, db),
      (err: unknown) => err instanceof InvalidPublishTransitionError,
    );
  });

  it('非法 target（非枚举值）被拒绝', () => {
    const db = makeDb({status: 'pending'});
    assert.throws(
      // 故意传一个非 PublishStatus 的字面量（运行时 guard 应拦）
      () => transitionPublish(1, 'archived' as never, {trigger: 'bug'}, db),
      /非法 target/,
    );
  });

  it('record 不存在抛错', () => {
    const db = makeDb({status: 'pending'});
    (db as {prepare: unknown}).prepare = (_sql: string) => ({
      get: () => undefined,
      all: () => [],
      run: () => ({changes: 0}),
    });
    assert.throws(
      () => transitionPublish(999, 'publishing', {trigger: 'test'}, db),
      /不存在/,
    );
  });
});

// ── safeTransitionPublish ────────────────────────────────────────────────────

describe('safeTransitionPublish — 吞错 (#125/T5-impl)', () => {
  it('非法转换不抛错（吞掉）', () => {
    const db = makeDb({status: 'published'});
    safeTransitionPublish(1, 'publishing', {trigger: 'bug'}, db);
    assert.equal(db.state.status, 'published', '状态不应被非法转换改变');
  });

  it('合法转换正常执行', () => {
    const db = makeDb({status: 'pending'});
    safeTransitionPublish(1, 'failed', {trigger: 'publish_error'}, db);
    assert.equal(db.state.status, 'failed');
  });
});

// ── markPublishFailed ────────────────────────────────────────────────────────

describe('markPublishFailed — 失败终态便捷方法 (#125/T5-impl)', () => {
  it('pending → failed', () => {
    const db = makeDb({status: 'pending'});
    markPublishFailed(1, '网络异常', 'publish_error', db);
    assert.equal(db.state.status, 'failed');
  });

  it('publishing → failed', () => {
    const db = makeDb({status: 'publishing'});
    markPublishFailed(1, '远端推送超时', 'publish_error', db);
    assert.equal(db.state.status, 'failed');
  });

  it('从 failed 调 markPublishFailed 吞错（不抛）', () => {
    const db = makeDb({status: 'failed'});
    markPublishFailed(1, 'again', 'test', db);
    assert.equal(db.state.status, 'failed');
  });

  it('从 published 调 markPublishFailed 吞错（终态不可转 failed）', () => {
    const db = makeDb({status: 'published'});
    markPublishFailed(1, 'late failure', 'test', db);
    assert.equal(db.state.status, 'published', '终态 published 不应被改');
  });
});

// ── getCurrentPublishStatus ──────────────────────────────────────────────────

describe('getCurrentPublishStatus — 读当前态 (#125/T5-impl)', () => {
  it('返回 record 当前 status', () => {
    const db = makeDb({status: 'publishing'});
    assert.equal(getCurrentPublishStatus(1, db), 'publishing');
  });

  it('record 不存在抛错', () => {
    const db = makeDb({status: 'publishing'});
    (db as {prepare: unknown}).prepare = (_sql: string) => ({
      get: () => undefined,
      all: () => [],
      run: () => ({changes: 0}),
    });
    assert.throws(() => getCurrentPublishStatus(999, db), /不存在/);
  });
});

// ── planPublish（service seam） ──────────────────────────────────────────────

describe('planPublish — 制定发布计划 service seam (#125/T5-impl)', () => {
  it('每渠道建 1 条 pending publish_records，返回 record IDs', () => {
    const db = makeDb({status: 'pending'});
    const ids = planPublish(
      42,
      7,
      [
        {name: 'c1', platform: 'doubao'},
        {name: 'c2', platform: 'baidu', channelType: 'search'},
      ],
      db,
    );
    assert.equal(ids.length, 2, '2 渠道 → 2 条 record');
    assert.ok(ids.every((id) => typeof id === 'number'));
  });

  it('空渠道列表返回空数组', () => {
    const db = makeDb({status: 'pending'});
    const ids = planPublish(1, 1, [], db);
    assert.equal(ids.length, 0);
  });
});

// ── executePublish（service seam） ───────────────────────────────────────────

describe('executePublish — 执行发布 service seam (#125/T5-impl + T7/#130 分流)', () => {
  it('legacy 路径：调 transitionPublish(published) 写 4 列，返回 {status: published}', async () => {
    const db = makeDb({status: 'publishing', record: {project_id: 7, artifact_id: 42}});
    const result = await executePublish(
      {
        publishRecordId: 1,
        publishedUrl: 'https://example.com/a',
        externalId: 'ext-1',
        actualPrice: 99.5,
      },
      db,
    );
    assert.equal(result.status, 'published');
    assert.equal(db.state.status, 'published');
    assert.equal(db.state.published_url, 'https://example.com/a');
    assert.notEqual(db.state.published_at, null);
    assert.equal(db.state.external_id, 'ext-1');
    assert.equal(db.state.actual_price, 99.5);
  });

  it('legacy 路径：fire-and-forget 触发 kickVisibility（读 project_id/artifact_id）', async () => {
    const db = makeDb({status: 'publishing', record: {project_id: 7, artifact_id: 42}});
    await executePublish({publishRecordId: 1, publishedUrl: 'https://example.com/b'}, db);
    // kickVisibility 内部异步 import visibilityChecker + fire-and-forget；
    // 这里只验证它没抛（record 查询返回正常）。
    assert.equal(db.state.status, 'published', '主流程推进不受 kick 异步影响');
  });

  it('legacy 路径：publish_record 不存在时 kickVisibility 静默跳过（吞错）', async () => {
    const db = makeDb({status: 'publishing', record: undefined});
    await executePublish({publishRecordId: 1, publishedUrl: 'https://example.com/c'}, db);
    assert.equal(db.state.status, 'published');
  });

  it('legacy 路径：publishedUrl 缺失抛错', async () => {
    const db = makeDb({status: 'publishing', record: {project_id: 7, artifact_id: 42}});
    await assert.rejects(
      () => executePublish({publishRecordId: 1}, db),
      /legacy 路径需 publishedUrl/,
    );
  });
});

describe('executePublish — chaojimeijie 分流 (T7/#130)', () => {
  it('channel_type=chaojimeijie 委托 publisher，返回 {status: publishing}', async () => {
    // mock db：executePublish 先 SELECT channel_type 等，再走 publisher
    const calls: string[] = [];
    const db = {
      prepare(sql: string) {
        return {
          get: (..._args: unknown[]) => {
            if (/SELECT artifact_id, project_id, channel_type, publish_title/.test(sql)) {
              return {artifact_id: 42, project_id: 7, channel_type: 'chaojimeijie', publish_title: '标题'};
            }
            return undefined;
          },
          all: () => [] as unknown[],
          run: () => ({changes: 0}),
        };
      },
      transaction: <T>(fn: () => T) => () => fn(),
    } as unknown as ReturnType<typeof import('../../../db/connection').getDb>;

    // mock publisher（注入注册表）
    const {overrideRegistry} = await import('../publisherRegistry.ts');
    let publishCalled = false;
    const mockPublisher = {
      channelType: 'chaojimeijie',
      publish: async (input: {publishRecordId: number; artifactId: number; projectId: number; title: string}) => {
        publishCalled = true;
        calls.push(`publish(recordId=${input.publishRecordId}, artifactId=${input.artifactId}, title=${input.title})`);
        return {partnerSn: 'CJM-x', orderSn: 'sn-x', previewUrl: 'http://preview', resourceId: 1};
      },
    };
    const restore = overrideRegistry(new Map([['chaojimeijie', mockPublisher as never]]));

    try {
      const result = await executePublish({publishRecordId: 1}, db);
      assert.equal(result.status, 'publishing');
      assert.ok(publishCalled, 'publisher.publish 应被调用');
      assert.deepEqual(calls, ['publish(recordId=1, artifactId=42, title=标题)']);
    } finally {
      restore();
    }
  });

  it('channel_type 无 publisher → 走 legacy（需 publishedUrl）', async () => {
    const db = makeDb({status: 'publishing', record: {project_id: 7, artifact_id: 42}});
    // makeDb 的 SELECT 只匹配 project_id/artifact_id；channel_type 查询返回 undefined
    // → getPublisher(undefined) → undefined → legacy 路径
    const result = await executePublish(
      {publishRecordId: 1, publishedUrl: 'https://example.com/legacy'},
      db,
    );
    assert.equal(result.status, 'published');
  });
});
