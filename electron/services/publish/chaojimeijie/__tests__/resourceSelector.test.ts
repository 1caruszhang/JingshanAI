/**
 * resourceSelector.test.ts — 资源选择器（硬筛 + LLM 判断）（T7 / #130）。
 *
 * 测试策略：注入 mock chatFn（不触 LLM）。三层覆盖：
 *   1. 硬筛：status≠2 / record_situation≠2 / price>maxPrice 全部滤掉
 *   2. LLM 判断：mock 返回 {resourceId, reason, confidence}，选最高 confidence
 *   3. LLM 失败/非 JSON/低置信度 → 回退硬筛后 price ASC 第一名
 *
 * Seams：
 *   - `selectResource(resources, ctx, {chatFn?})`：返回 MediaResource | null
 *     （null = 硬筛后空集，无可投资源）
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {selectResource} from '../resourceSelector.ts';
import type {MediaResource} from '../client.ts';

function makeResource(over: Partial<MediaResource> & {id: number}): MediaResource {
  return {
    name: `res-${over.id}`,
    price: 30,
    status: 2, // APPROVED
    recordSituation: 2, // BAIDU_GUARANTEED
    channelType: 12, // NEWS
    pcWeight: 5,
    mobileWeight: 5,
    publishedRate: 90,
    ...over,
  };
}

const CTX = {
  title: '2024 年最佳云存储服务对比',
  industry: '云计算',
  maxPrice: 40,
};

describe('selectResource — 硬筛层', () => {
  it('status ≠ 2（非已通过）滤掉', async () => {
    const resources = [
      makeResource({id: 1, status: 1}), // 审核中
      makeResource({id: 2, status: 2}),
      makeResource({id: 3, status: 4}), // 已暂停
    ];
    const chatFn = async () => ({content: JSON.stringify({resourceId: 2, confidence: 0.9, reason: 'ok'})});
    const result = await selectResource(resources, CTX, {chatFn});
    assert.equal(result?.id, 2);
  });

  it('record_situation ≠ 2（非百度包收录）滤掉', async () => {
    const resources = [
      makeResource({id: 1, recordSituation: 1}), // 不包收录
      makeResource({id: 2, recordSituation: 2}),
    ];
    const chatFn = async () => ({content: JSON.stringify({resourceId: 2, confidence: 0.9})});
    const result = await selectResource(resources, CTX, {chatFn});
    assert.equal(result?.id, 2);
  });

  it('price > maxPrice 滤掉', async () => {
    const resources = [
      makeResource({id: 1, price: 50}), // 超 maxPrice=40
      makeResource({id: 2, price: 35}),
    ];
    const chatFn = async () => ({content: JSON.stringify({resourceId: 2, confidence: 0.9})});
    const result = await selectResource(resources, CTX, {chatFn});
    assert.equal(result?.id, 2);
  });

  it('硬筛后空集返回 null', async () => {
    const resources = [
      makeResource({id: 1, status: 1}),
      makeResource({id: 2, price: 100}),
    ];
    const chatFn = async () => ({content: '{}'});
    const result = await selectResource(resources, CTX, {chatFn});
    assert.equal(result, null);
  });
});

describe('selectResource — LLM 判断层', () => {
  it('mock 返回 resourceId + confidence，选 LLM 指定资源', async () => {
    const resources = [
      makeResource({id: 101, price: 30, name: '新浪网'}),
      makeResource({id: 102, price: 25, name: '腾讯网'}),
      makeResource({id: 103, price: 35, name: '人民网'}),
    ];
    // LLM 选了 103（不是最便宜的）
    const chatFn = async () => ({
      content: JSON.stringify({resourceId: 103, confidence: 0.85, reason: '门户权威性更高'}),
    });
    const result = await selectResource(resources, CTX, {chatFn});
    assert.equal(result?.id, 103);
  });

  it('LLM 返回 resourceId 不在候选集 → 回退 price ASC 第一名', async () => {
    const resources = [
      makeResource({id: 101, price: 30}),
      makeResource({id: 102, price: 25}), // 最便宜
    ];
    const chatFn = async () => ({
      content: JSON.stringify({resourceId: 999, confidence: 0.9}), // 不在候选
    });
    const result = await selectResource(resources, CTX, {chatFn});
    assert.equal(result?.id, 102, '回退应选 price ASC 第一名');
  });

  it('LLM confidence < 0.5 → 回退 price ASC', async () => {
    const resources = [
      makeResource({id: 101, price: 30}),
      makeResource({id: 102, price: 20}), // 最便宜
    ];
    const chatFn = async () => ({
      content: JSON.stringify({resourceId: 101, confidence: 0.3, reason: '不确定'}),
    });
    const result = await selectResource(resources, CTX, {chatFn});
    assert.equal(result?.id, 102);
  });

  it('LLM 返回非 JSON → 回退 price ASC', async () => {
    const resources = [
      makeResource({id: 101, price: 30}),
      makeResource({id: 102, price: 20}),
    ];
    const chatFn = async () => ({content: '抱歉，我无法理解'});
    const result = await selectResource(resources, CTX, {chatFn});
    assert.equal(result?.id, 102);
  });

  it('LLM 调用抛错 → 回退 price ASC（不抛）', async () => {
    const resources = [
      makeResource({id: 101, price: 30}),
      makeResource({id: 102, price: 20}),
    ];
    const chatFn = async () => {
      throw new Error('network');
    };
    const result = await selectResource(resources, CTX, {chatFn});
    assert.equal(result?.id, 102);
  });

  it('price 相同 → pcWeight DESC 作 tiebreaker', async () => {
    const resources = [
      makeResource({id: 101, price: 30, pcWeight: 3}),
      makeResource({id: 102, price: 30, pcWeight: 7}), // 权重更高
    ];
    const chatFn = async () => ({content: 'not json'});
    const result = await selectResource(resources, CTX, {chatFn});
    assert.equal(result?.id, 102);
  });
});

describe('selectResource — 候选裁剪', () => {
  it('候选 > N（默认 10）时只把前 N 交给 LLM（按 price ASC 预排）', async () => {
    const resources: MediaResource[] = [];
    for (let i = 1; i <= 15; i++) {
      resources.push(makeResource({id: i, price: 10 + i}));
    }
    let receivedCandidates = '';
    const chatFn = async (_role: 'chat', msgs: {role: string; content: string}[]) => {
      // 抓 user prompt 里的候选列表
      const userMsg = msgs.find((m) => m.role === 'user')?.content ?? '';
      receivedCandidates = userMsg;
      return {content: JSON.stringify({resourceId: 1, confidence: 0.9})};
    };
    await selectResource(resources, CTX, {chatFn});
    // 候选应被裁到 ≤10（数 user prompt 里出现的 "id=" 行数）
    const candidateLines = receivedCandidates.split('\n').filter((l) => /id=/.test(l));
    assert.ok(candidateLines.length <= 10, `候选应 ≤10，实际 ${candidateLines.length}`);
    assert.ok(candidateLines.length >= 5, `候选应 ≥5，实际 ${candidateLines.length}`);
  });
});
