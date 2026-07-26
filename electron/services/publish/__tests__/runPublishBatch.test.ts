/**
 * runPublishBatch.test.ts — 批量分发入口（#154/T1，对齐 pipeline:run）。
 *
 * 测试策略（对齐 chaojimeijiePublisher.test.ts / publishWorkflowService.test.ts 模式）：
 *   - 注入 mock db（内存状态 + prepare 按 SQL 模式分发 get/run + transaction）
 *   - 用 overrideRegistry 注入 mock publisher（绕过真实 OSS / createOrder）
 *   - 不触网 / 不触 OSS / 不触 LLM
 *
 * 覆盖验收标准：
 *   1. 全部成功：N 个 resource → N 条 record，全部到 publishing
 *   2. 部分失败：某条 execute 抛错 → 该条 status=failed + reason；其他条不受影响
 *   3. plan 阶段失败（事务内）：抛错，不留半截 pending 记录
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {runPublishBatch, transitionPublish} from '../publishWorkflowService.ts';
import {overrideRegistry} from '../publisherRegistry.ts';
import type {IPublisher} from '../chaojimeijie/chaojimeijiePublisher.ts';

// ── mock db ──────────────────────────────────────────────────────────────────

interface RecordRow {
  id: number;
  status: string;
  artifact_id: number;
  project_id: number;
  channel_type: string | null;
  publish_title: string | null;
}

interface MockDbState {
  records: Map<number, RecordRow>;
  nextId: number;
}

function makeDb(state: MockDbState) {
  return {
    state,
    prepare(sql: string) {
      return {
        get: (...args: unknown[]) => {
          if (/INSERT INTO publish_records/.test(sql)) {
            return undefined; // INSERT 用 run，不该走 get
          }
          if (/SELECT status FROM publish_records/.test(sql)) {
            const id = args[0] as number;
            return state.records.get(id);
          }
          if (/SELECT artifact_id, project_id, channel_type, publish_title FROM publish_records/.test(sql)) {
            const id = args[0] as number;
            const r = state.records.get(id);
            return r
              ? {
                  artifact_id: r.artifact_id,
                  project_id: r.project_id,
                  channel_type: r.channel_type,
                  publish_title: r.publish_title,
                }
              : undefined;
          }
          if (/SELECT project_id, artifact_id FROM publish_records/.test(sql)) {
            const id = args[0] as number;
            const r = state.records.get(id);
            return r ? {project_id: r.project_id, artifact_id: r.artifact_id} : undefined;
          }
          return undefined;
        },
        all: () => [] as unknown[],
        run: (...args: unknown[]) => {
          if (/INSERT INTO publish_records/.test(sql)) {
            // INSERT INTO publish_records (artifact_id, project_id, platform, channel_name, channel_type, status, created_at)
            // VALUES (?, ?, ?, ?, ?, 'pending', datetime('now'))
            const id = ++state.nextId;
            state.records.set(id, {
              id,
              status: 'pending',
              artifact_id: args[0] as number,
              project_id: args[1] as number,
              channel_type: args[4] as string | null,
              publish_title: null,
            });
            return {changes: 1, lastInsertRowid: BigInt(id)};
          }
          if (/UPDATE publish_records/.test(sql)) {
            // 解析 SET 子句列序：按 ? 出现顺序匹配
            const setClause = sql.split('WHERE')[0];
            const cols: string[] = [];
            const re = /(\w+)\s*=\s*\?/g;
            let m: RegExpExecArray | null;
            while ((m = re.exec(setClause)) !== null) cols.push(m[1]);
            // 最后一个 ? 是 WHERE id 的参数
            const idArg = args[args.length - 1] as number;
            const row = state.records.get(idArg);
            if (!row) return {changes: 0};
            for (let i = 0; i < cols.length; i++) {
              const col = cols[i];
              const val = args[i];
              if (col === 'status') row.status = val as string;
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

// ── mock publisher ───────────────────────────────────────────────────────────
//
// 对齐真实 chaojimeijiePublisher 的契约：publish() 内部自己 transitionPublish(pending →
// publishing) 写状态（见 chaojimeijiePublisher.ts:165-170）。mock 也要这么做，否则
// runPublishBatch 不显式 approve，record 会一直停在 pending。

function makeMockPublisher(
  opts: {failOnRecordIds?: Set<number>; failAll?: boolean},
  db: ReturnType<typeof import('../../../db/connection').getDb>,
): {publisher: IPublisher; calls: number[]} {
  const calls: number[] = [];
  const publisher: IPublisher = {
    channelType: 'chaojimeijie',
    async publish(input) {
      calls.push(input.publishRecordId);
      if (opts.failAll) {
        throw new Error('publisher 全量失败（余额不足）');
      }
      if (opts.failOnRecordIds?.has(input.publishRecordId)) {
        throw new Error(`publisher 失败（recordId=${input.publishRecordId}，超预算）`);
      }
      // 对齐真实 publisher：pending → publishing（写状态）
      transitionPublish(input.publishRecordId, 'publishing', {trigger: 'chaojimeijie_order_creating'}, db);
      return {
        partnerSn: 'CJM-mock',
        orderSn: 'sn-mock',
        previewUrl: 'http://preview',
        resourceId: 1,
      };
    },
  };
  return {publisher, calls};
}

// ── tests ────────────────────────────────────────────────────────────────────

const BASE_INPUT = {
  artifactId: 42,
  projectId: 7,
  resources: [
    {resourceId: 101, name: '新浪网', channelType: 'chaojimeijie', price: 30},
    {resourceId: 102, name: '网易', channelType: 'chaojimeijie', price: 50},
    {resourceId: 103, name: '腾讯', channelType: 'chaojimeijie', price: 80},
  ],
};

describe('runPublishBatch — 全部成功', () => {
  it('3 个 resource → 3 条 record，全部到 publishing', async () => {
    const state: MockDbState = {records: new Map(), nextId: 1000};
    const db = makeDb(state);
    const {publisher, calls} = makeMockPublisher({}, db);
    const restore = overrideRegistry(new Map([['chaojimeijie', publisher]]));
    try {
      const {results} = await runPublishBatch(BASE_INPUT, db);

      assert.equal(results.length, 3, '3 个 resource → 3 个 result');
      assert.equal(calls.length, 3, 'publisher.publish 调用 3 次');
      assert.deepEqual(
        results.map((r) => r.status),
        ['publishing', 'publishing', 'publishing'],
        '全部到 publishing',
      );
      // 没有 reason 字段（成功分支）
      for (const r of results) {
        assert.equal(r.reason, undefined, `record ${r.recordId} 成功不应带 reason`);
      }
      // plan 阶段建了 3 条 pending record（id 递增）
      assert.equal(state.records.size, 3, 'plan 建了 3 条 record');
      // executePublish 走 publisher 分支不重复 transition（status 留在 publishing）
      for (const row of state.records.values()) {
        assert.equal(row.status, 'publishing', `record ${row.id} 最终态 publishing`);
        assert.equal(row.channel_type, 'chaojimeijie', 'channel_type=chaojimeijie');
      }
    } finally {
      restore();
    }
  });
});

describe('runPublishBatch — 部分失败', () => {
  it('3 个 resource 其中 1 个 execute 抛错 → 该条 failed + reason；另 2 条继续', async () => {
    const state: MockDbState = {records: new Map(), nextId: 2000};
    const db = makeDb(state);
    // plan 建出的 recordId 是 2001/2002/2003；让中间那条（2002）失败
    const {publisher, calls} = makeMockPublisher({failOnRecordIds: new Set([2002])}, db);
    const restore = overrideRegistry(new Map([['chaojimeijie', publisher]]));
    try {
      const {results} = await runPublishBatch(BASE_INPUT, db);

      assert.equal(results.length, 3, '仍返回 3 个 result（部分失败不影响其他条）');
      // publisher 仍被调了 3 次（失败的也调了，只是抛错）
      assert.equal(calls.length, 3, 'publisher 被调 3 次（失败也算一次调用）');

      const byId = new Map(results.map((r) => [r.recordId, r]));
      assert.equal(byId.get(2001)?.status, 'publishing', '第一条不受影响');
      assert.equal(byId.get(2002)?.status, 'failed', '第二条失败');
      assert.match(
        byId.get(2002)?.reason ?? '',
        /超预算/,
        '失败原因透传给前端',
      );
      assert.equal(byId.get(2003)?.status, 'publishing', '第三条不受影响');

      // DB 里 failed 那条最终态是 failed
      assert.equal(state.records.get(2002)?.status, 'failed', 'DB 里第二条标 failed');
      assert.equal(state.records.get(2001)?.status, 'publishing', 'DB 里第一条 publishing');
      assert.equal(state.records.get(2003)?.status, 'publishing', 'DB 里第三条 publishing');
    } finally {
      restore();
    }
  });

  it('全部失败 → 全部 failed + reason，不抛错（per-record try/catch 兜底）', async () => {
    const state: MockDbState = {records: new Map(), nextId: 3000};
    const db = makeDb(state);
    const {publisher} = makeMockPublisher({failAll: true}, db);
    const restore = overrideRegistry(new Map([['chaojimeijie', publisher]]));
    try {
      const {results} = await runPublishBatch(
        {artifactId: 42, projectId: 7, resources: BASE_INPUT.resources.slice(0, 2)},
        db,
      );
      assert.equal(results.length, 2);
      assert.deepEqual(
        results.map((r) => r.status),
        ['failed', 'failed'],
      );
      for (const r of results) {
        assert.match(r.reason ?? '', /余额不足/, '失败原因透传');
      }
    } finally {
      restore();
    }
  });
});

describe('runPublishBatch — plan 阶段失败（事务回滚）', () => {
  it('plan INSERT 抛错 → 抛出，不留半截 pending 记录', async () => {
    // 构造一个 plan 阶段就抛错的 db：INSERT 抛错
    const state: MockDbState = {records: new Map(), nextId: 4000};
    const realDb = makeDb(state);
    // 包装 prepare，让第二条 INSERT 抛错模拟事务内失败
    const realPrepare = realDb.prepare.bind(realDb);
    let insertCount = 0;
    const db = {
      prepare(sql: string) {
        const stmt = realPrepare(sql);
        if (/INSERT INTO publish_records/.test(sql)) {
          const realRun = stmt.run.bind(stmt);
          return {
            ...stmt,
            run: (...args: unknown[]) => {
              insertCount++;
              if (insertCount === 2) {
                throw new Error('模拟 plan 阶段第二条 INSERT 失败（磁盘满）');
              }
              return realRun(...args);
            },
          };
        }
        return stmt;
      },
      transaction<T>(fn: () => T): () => T {
        // 关键：模拟事务语义——fn 抛错则"回滚"（不让 fn 内的部分副作用可见）。
        // 这里让 transaction 真的包裹：try 中不提交，catch 时清空 records 模拟回滚。
        return () => {
          try {
            return fn();
          } catch (err) {
            // 模拟 ROLLBACK：清掉 fn 内已写入的 records
            state.records.clear();
            throw err;
          }
        };
      },
    } as unknown as ReturnType<typeof import('../../../db/connection').getDb>;

    const {publisher} = makeMockPublisher({}, db);
    const restore = overrideRegistry(new Map([['chaojimeijie', publisher]]));
    try {
      await assert.rejects(
        () => runPublishBatch(BASE_INPUT, db),
        /磁盘满/,
        'plan 抛错应向上传播',
      );
      // 回滚后 DB 里不该有半截 pending 记录
      assert.equal(state.records.size, 0, '事务回滚，不留半截 pending 记录');
    } finally {
      restore();
    }
  });
});
