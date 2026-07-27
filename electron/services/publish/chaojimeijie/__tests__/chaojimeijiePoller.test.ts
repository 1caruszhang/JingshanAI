/**
 * chaojimeijiePoller.test.ts — 超级媒介订单轮询（T7 / #130）。
 *
 * 测试策略：注入 mock db / client，验证：
 *   1. scanPublishingChaojimeijieRecords：扫 status='publishing' AND channel_type='chaojimeijie'
 *   2. runChaojimeijiePollPass：按 order_sn 批量查询，命中 status=4 → transitionPublish(published)
 *      写 published_url/external_id/actual_price；命中 status=2 → markPublishFailed；
 *      其他态保持 publishing（继续轮询）
 *   3. 单条记录抛错不影响其他记录（per-record try/catch）
 *   4. queryOrders 按 order_sn 批量（≤20）
 *
 * Seams：
 *   - `scanPublishingChaojimeijieRecords(opts)`：纯读扫描
 *   - `runChaojimeijiePollPass(opts)`：一轮轮询（扫 + 查 + 转换）
 */

import {describe, it, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {
  scanPublishingChaojimeijieRecords,
  runChaojimeijiePollPass,
  type PollPassOptions,
} from '../chaojimeijiePoller.ts';
import type {OrderResult} from '../client.ts';

/**
 * 构造 mock client：news 路径 queryOrders 由调用方提供；
 * we-media 路径默认返回空（测试场景都是 news channel_type）。
 */
function makeClient(queryOrders: (sn: string[]) => Promise<OrderResult[]>): PollPassOptions['client'] {
  return {
    queryOrders,
    queryWeMediaOrders: async () => [],
  };
}

// ── mock db ──────────────────────────────────────────────────────────────────

interface MockRow {
  id: number;
  order_sn: string;
  status: string;
  /** channel_type，默认 'chaojimeijie'（news）。scan SQL 用 IN 过滤需命中。 */
  channel_type?: string;
}

function makeDb(rows: MockRow[], state: Record<number, {status: string; published_url?: string | null; external_id?: string | null; actual_price?: number | null}>) {
  return {
    prepare(sql: string) {
      return {
        get: (...args: unknown[]) => {
          if (/SELECT status FROM publish_records/.test(sql)) {
            const id = args[0] as number;
            return {status: state[id]?.status ?? 'publishing'};
          }
          return undefined;
        },
        all: () => rows.map((r) => ({...r, channel_type: r.channel_type ?? 'chaojimeijie'})),
        run: (...args: unknown[]) => {
          if (/UPDATE publish_records/.test(sql)) {
            const setClause = sql.split('WHERE')[0];
            const cols: string[] = [];
            const re = /(\w+)\s*=\s*\?/g;
            let m: RegExpExecArray | null;
            while ((m = re.exec(setClause)) !== null) cols.push(m[1]);
            // 最后一个 ? 是 WHERE id 的 id
            const idArg = args[args.length - 1] as number;
            let idx = 0;
            for (const col of cols) {
              const v = args[idx++];
              if (!state[idArg]) state[idArg] = {status: 'publishing'};
              if (col === 'status') state[idArg].status = v as string;
              else if (col === 'published_url') state[idArg].published_url = v as string | null;
              else if (col === 'external_id') state[idArg].external_id = v as string | null;
              else if (col === 'actual_price') state[idArg].actual_price = v as number | null;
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
  } as unknown as ReturnType<typeof import('../../../../db/connection').getDb>;
}

beforeEach(() => {
  process.env.AUTO_PUBLISH_MAX_PRICE = '40';
});

describe('scanPublishingChaojimeijieRecords — 纯读扫描', () => {
  it('返回 status=publishing AND channel_type=chaojimeijie 的 record', () => {
    const rows: MockRow[] = [
      {id: 1, order_sn: 'sn-1', status: 'publishing'},
      {id: 2, order_sn: 'sn-2', status: 'publishing'},
    ];
    const db = makeDb(rows, {});
    const result = scanPublishingChaojimeijieRecords({db});
    assert.equal(result.length, 2);
    assert.equal(result[0].id, 1);
    assert.equal(result[0].orderSn, 'sn-1');
  });

  it('空集时返回空数组', () => {
    const db = makeDb([], {});
    assert.equal(scanPublishingChaojimeijieRecords({db}).length, 0);
  });
});

describe('runChaojimeijiePollPass — 一轮轮询', () => {
  it('命中 status=4（已发布）→ transitionPublish(published) 写 published_url/external_id', async () => {
    const rows: MockRow[] = [{id: 1, order_sn: 'sn-1', status: 'publishing'}];
    const state: Record<number, {status: string; published_url?: string | null; external_id?: string | null; actual_price?: number | null}> = {1: {status: 'publishing'}};
    const db = makeDb(rows, state);
    const client = makeClient(async (sn: string[]) => {
      assert.deepEqual(sn, ['sn-1']);
      return [{
        sn: 'sn-1',
        status: 4,
        url: 'https://published.example.com/article-1',
        publishedAt: '2026-07-27T10:00:00+08:00',
      }];
    });

    const result = await runChaojimeijiePollPass({db, client});
    assert.equal(result.processed, 1);
    assert.equal(result.published, 1);
    assert.equal(state[1].status, 'published');
    assert.equal(state[1].published_url, 'https://published.example.com/article-1');
  });

  it('命中 status=2（已拒稿）→ markPublishFailed', async () => {
    const rows: MockRow[] = [{id: 1, order_sn: 'sn-1', status: 'publishing'}];
    const state = {1: {status: 'publishing'}};
    const db = makeDb(rows, state);
    const client = makeClient(async () => [{
      sn: 'sn-1',
      status: 2,
      url: null,
      feedback: {reason: '内容不符合要求'},
    }]);

    const result = await runChaojimeijiePollPass({db, client});
    assert.equal(result.failed, 1);
    assert.equal(state[1].status, 'failed');
  });

  it('命中 status=3（发布中）→ 保持 publishing，继续轮询', async () => {
    const rows: MockRow[] = [{id: 1, order_sn: 'sn-1', status: 'publishing'}];
    const state = {1: {status: 'publishing'}};
    const db = makeDb(rows, state);
    const client = makeClient(async () => [{sn: 'sn-1', status: 3, url: null}]);

    const result = await runChaojimeijiePollPass({db, client});
    assert.equal(result.processed, 1);
    assert.equal(result.published, 0);
    assert.equal(result.failed, 0);
    assert.equal(state[1].status, 'publishing', '仍 publishing 等下一轮');
  });

  it('多记录批量查询（≤20/批）+ 单条失败不影响其他', async () => {
    const rows: MockRow[] = [
      {id: 1, order_sn: 'sn-1', status: 'publishing'},
      {id: 2, order_sn: 'sn-2', status: 'publishing'},
      {id: 3, order_sn: 'sn-3', status: 'publishing'},
    ];
    const state = {1: {status: 'publishing'}, 2: {status: 'publishing'}, 3: {status: 'publishing'}};
    const db = makeDb(rows, state);
    let queryCallCount = 0;
    const client = makeClient(async (sn: string[]) => {
      queryCallCount++;
      // sn-1 已发布，sn-2 拒稿，sn-3 仍在发布中
      return sn.map((s) => {
        if (s === 'sn-1') return {sn: s, status: 4, url: 'https://x/1'};
        if (s === 'sn-2') return {sn: s, status: 2, url: null, feedback: {reason: '拒'}};
        return {sn: s, status: 3, url: null};
      });
    });

    const result = await runChaojimeijiePollPass({db, client});
    assert.equal(result.processed, 3);
    assert.equal(result.published, 1);
    assert.equal(result.failed, 1);
    assert.equal(state[1].status, 'published');
    assert.equal(state[2].status, 'failed');
    assert.equal(state[3].status, 'publishing');
    assert.equal(queryCallCount, 1, '3 条 ≤20 应一次性批量查询');
  });

  it('queryOrders 抛错 → 该记录跳过（不转 failed，等下轮重试）', async () => {
    const rows: MockRow[] = [{id: 1, order_sn: 'sn-1', status: 'publishing'}];
    const state = {1: {status: 'publishing'}};
    const db = makeDb(rows, state);
    const client = makeClient(async () => { throw new Error('network'); });

    const result = await runChaojimeijiePollPass({db, client});
    assert.equal(result.processed, 0);
    assert.equal(result.errors, 1);
    assert.equal(state[1].status, 'publishing', '网络错误不改状态，等下轮');
  });

  it('order_sn 缺失的记录跳过（不查）', async () => {
    const rows: MockRow[] = [{id: 1, order_sn: '', status: 'publishing'}];
    const state = {1: {status: 'publishing'}};
    const db = makeDb(rows, state);
    let called = false;
    const client = makeClient(async () => { called = true; return []; });

    const result = await runChaojimeijiePollPass({db, client});
    assert.equal(result.processed, 0);
    assert.equal(called, false, 'order_sn 空 → 不调 queryOrders');
  });
});
