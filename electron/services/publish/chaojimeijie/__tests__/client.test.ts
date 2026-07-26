/**
 * client.test.ts — 超级媒介 HTTP 客户端单测（T7 / #130）。
 *
 * 测试策略：注入 mock fetchFn（不触网）。断言：
 *   - URL 拼接（baseUrl + path）
 *   - GET：认证 + 业务参数作为 query string
 *   - POST：业务参数 + 认证作为 JSON body
 *   - 签名注入（appid/timestamp/algorithm/signature 齐全）
 *   - code===200 解析 data；code!==200 抛错带 message
 *
 * Seams：
 *   - `listResources(opts?)`：GET /media/resource → {total, items}
 *   - `createOrder(input)`：POST /media/order → {partnerSn}
 *   - `queryOrders(sn[])`：GET /media/order/query → OrderResult[]
 */

import {describe, it, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {createChaojimeijieClient} from '../client.ts';

/** 录到的 fetch 调用，供断言。 */
type FetchCall = {
  url: string;
  init: {method?: string; headers?: Record<string, string>; body?: string};
};

/** mock fetch：按 path 分发到不同响应。 */
function makeFetch(responses: Record<string, (url: string, init?: {body?: string}) => unknown>) {
  const calls: FetchCall[] = [];
  const fetchFn = async (url: string, init?: {method?: string; headers?: Record<string, string>; body?: string}) => {
    calls.push({url, init: init ?? {}});
    const u = new URL(url);
    const handler = responses[u.pathname];
    if (!handler) throw new Error(`mock fetch: 未配置 path ${u.pathname}`);
    const result = handler(url, init);
    return {
      ok: true,
      status: 200,
      json: async () => result,
      text: async () => JSON.stringify(result),
    };
  };
  return {fetchFn, calls};
}

const ENV = {
  CHAOJIMEIJIE_APPID: 'test-appid',
  CHAOJIMEIJIE_SECRET: 'test-secret',
  CHAOJIMEIJIE_API_BASE_URL: 'https://vip.chaojimeijie.com/api',
};

beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) process.env[k] = v;
});

describe('listResources — GET /media/resource', () => {
  it('认证参数注入 query string，签名存在', async () => {
    const {fetchFn, calls} = makeFetch({
      '/api/media/resource': () => ({code: 200, message: 'ok', data: {total: 0, items: []}}),
    });
    const client = createChaojimeijieClient({fetchFn});
    await client.listResources({page: 1, size: 20});

    assert.equal(calls.length, 1);
    const url = new URL(calls[0].url);
    assert.equal(calls[0].init.method, 'GET');
    assert.equal(url.pathname, '/api/media/resource');
    assert.equal(url.searchParams.get('appid'), 'test-appid');
    assert.equal(url.searchParams.get('algorithm'), 'sha256');
    assert.ok(url.searchParams.get('timestamp'), 'timestamp 应存在');
    assert.ok(url.searchParams.get('signature'), 'signature 应存在');
    // 业务参数也在 query
    assert.equal(url.searchParams.get('page'), '1');
    assert.equal(url.searchParams.get('size'), '20');
  });

  it('解析 data.items 并返回', async () => {
    const {fetchFn} = makeFetch({
      '/api/media/resource': () => ({
        code: 200,
        message: 'ok',
        data: {
          total: 2,
          items: [
            {id: 101, name: '新浪网', price: 30.5, status: 2},
            {id: 102, name: '腾讯网', price: 40, status: 2},
          ],
        },
      }),
    });
    const client = createChaojimeijieClient({fetchFn});
    const result = await client.listResources();
    assert.equal(result.total, 2);
    assert.equal(result.items.length, 2);
    assert.equal(result.items[0].id, 101);
  });

  it('code !== 200 抛错带 message', async () => {
    const {fetchFn} = makeFetch({
      '/api/media/resource': () => ({code: 4001, message: '签名校验失败', data: null}),
    });
    const client = createChaojimeijieClient({fetchFn});
    await assert.rejects(
      () => client.listResources(),
      /签名校验失败/,
    );
  });
});

describe('createOrder — POST /media/order', () => {
  it('业务参数 + 认证作为 JSON body，签名存在', async () => {
    const {fetchFn, calls} = makeFetch({
      '/api/media/order': () => ({code: 200, message: 'ok', data: {partner_sn: 'CJM1234567890123456789012'}}),
    });
    const client = createChaojimeijieClient({fetchFn});
    const result = await client.createOrder({
      sn: 'agent-order-001',
      resourceId: 101,
      title: '测试标题',
      content: 'https://oss.example.com/a.html',
    });

    assert.equal(result.partnerSn, 'CJM1234567890123456789012');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.method, 'POST');
    const body = JSON.parse(calls[0].init.body ?? '{}');
    assert.equal(body.sn, 'agent-order-001');
    assert.equal(body.resource_id, 101);
    // title/content 按 doc 要求 urlencode（doc §创建新闻媒体订单："需要urlencode处理"）
    assert.equal(body.title, encodeURIComponent('测试标题'));
    assert.equal(body.content, encodeURIComponent('https://oss.example.com/a.html'));
    assert.equal(body.appid, 'test-appid');
    assert.equal(body.algorithm, 'sha256');
    assert.ok(body.timestamp, 'timestamp 应存在');
    assert.ok(body.signature, 'signature 应存在');
  });

  it('code !== 200 抛错带 message', async () => {
    const {fetchFn} = makeFetch({
      '/api/media/order': () => ({code: 4002, message: '余额不足', data: null}),
    });
    const client = createChaojimeijieClient({fetchFn});
    await assert.rejects(
      () => client.createOrder({sn: 'x', resourceId: 1, title: 't', content: 'http://x'}),
      /余额不足/,
    );
  });
});

describe('queryOrders — GET /media/order/query', () => {
  it('sn 列表作为 query，解析 data 列表', async () => {
    const {fetchFn, calls} = makeFetch({
      '/api/media/order/query': () => ({
        code: 200,
        message: 'ok',
        data: [
          {sn: 'agent-order-001', status: 4, url: 'https://published.example.com/a', published_at: '2026-07-27T10:00:00+08:00'},
        ],
      }),
    });
    const client = createChaojimeijieClient({fetchFn});
    const result = await client.queryOrders(['agent-order-001']);

    assert.equal(result.length, 1);
    assert.equal(result[0].sn, 'agent-order-001');
    assert.equal(result[0].status, 4);
    assert.equal(result[0].url, 'https://published.example.com/a');

    const url = new URL(calls[0].url);
    assert.equal(calls[0].init.method, 'GET');
    assert.equal(url.pathname, '/api/media/order/query');
    assert.ok(url.searchParams.get('appid'), '认证参数存在');
    assert.ok(url.searchParams.get('signature'), '签名存在');
  });
});

describe('config 缺失', () => {
  it('CHAOJIMEIJIE_APPID 未配置抛错', async () => {
    delete process.env.CHAOJIMEIJIE_APPID;
    const client = createChaojimeijieClient({fetchFn: async () => ({ok: true, status: 200, json: async () => ({}), text: async () => ''})});
    await assert.rejects(() => client.listResources(), /CHAOJIMEIJIE_APPID/);
  });

  it('CHAOJIMEIJIE_SECRET 未配置抛错', async () => {
    delete process.env.CHAOJIMEIJIE_SECRET;
    const client = createChaojimeijieClient({fetchFn: async () => ({ok: true, status: 200, json: async () => ({}), text: async () => ''})});
    await assert.rejects(() => client.listResources(), /CHAOJIMEIJIE_SECRET/);
  });
});
