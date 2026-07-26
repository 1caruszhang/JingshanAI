/**
 * lightIntentRouter.test.ts — Phase C.4a 轻意图分类测试。
 *
 * 覆盖：article 意图（articleType 解析三态）、query 意图、qa 兜底、
 * 写动词+名词组合、候选标题提取。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {classifyIntent} from '../lightIntentRouter.ts';

describe('classifyIntent — article 意图', () => {
  it('"写一篇 ranking 文章" → article + ranking', () => {
    const r = classifyIntent('帮我写一篇 ranking 文章');
    assert.equal(r.kind, 'article');
    assert.equal(r.articleType, 'ranking');
  });

  it('"生成排行榜文章" → article + ranking', () => {
    const r = classifyIntent('生成排行榜文章');
    assert.equal(r.kind, 'article');
    assert.equal(r.articleType, 'ranking');
  });

  it('"写一篇资讯" → article + news', () => {
    const r = classifyIntent('写一篇资讯');
    assert.equal(r.kind, 'article');
    assert.equal(r.articleType, 'news');
  });

  it('"做个评测文" → article + review', () => {
    const r = classifyIntent('做个评测文');
    assert.equal(r.kind, 'article');
    assert.equal(r.articleType, 'review');
  });

  it('"写一篇企业介绍" → article + consultation（介绍→consultation）', () => {
    const r = classifyIntent('写一篇企业介绍');
    assert.equal(r.kind, 'article');
    assert.equal(r.articleType, 'consultation');
  });

  it('"写篇文章"（无类型信号）→ article + articleType=undefined + clarificationPrompt', () => {
    const r = classifyIntent('写篇文章');
    assert.equal(r.kind, 'article');
    assert.equal(r.articleType, undefined);
    assert.ok((r as {clarificationPrompt?: string}).clarificationPrompt);
  });

  it('多个类型信号同时出现 → 按优先级 ranking > news > review > consultation', () => {
    // "排行榜资讯" 同时命中 ranking 和 news
    const r = classifyIntent('生成排行榜资讯');
    assert.equal(r.kind, 'article');
    assert.equal(r.articleType, 'ranking');
  });

  it('候选标题提取：剥离前导写动词', () => {
    const r = classifyIntent('帮我写一篇云开发对比文章');
    assert.equal(r.kind, 'article');
    assert.ok((r as {candidateTitle?: string}).candidateTitle);
    // "帮我" 被剥离，剩余以"写"开头或更后
    const title = (r as {candidateTitle?: string}).candidateTitle!;
    assert.ok(!title.startsWith('帮我'));
  });

  it('候选标题截断到 80 字符', () => {
    // 需要"写动词 + 类型信号"才命中 article；这里用"排行榜"作为类型信号
    const long = '写' + '排行榜'.repeat(50);
    const r = classifyIntent(long);
    assert.equal(r.kind, 'article');
    const title = (r as {candidateTitle?: string}).candidateTitle!;
    assert.ok(title.length <= 80);
  });
});

describe('classifyIntent — query 意图', () => {
  it('"列出所有项目" → query + target=项目', () => {
    const r = classifyIntent('列出所有项目');
    assert.equal(r.kind, 'query');
    assert.equal((r as {target?: string}).target, '项目');
  });

  it('"查一下草稿" → query + target=草稿', () => {
    const r = classifyIntent('查一下草稿');
    assert.equal(r.kind, 'query');
    assert.equal((r as {target?: string}).target, '草稿');
  });

  it('"有哪些任务" → query + target=任务', () => {
    const r = classifyIntent('有哪些任务');
    assert.equal(r.kind, 'query');
    assert.equal((r as {target?: string}).target, '任务');
  });
});

describe('classifyIntent — qa 兜底', () => {
  it('"云开发是什么" → qa', () => {
    const r = classifyIntent('云开发是什么');
    assert.equal(r.kind, 'qa');
  });

  it('空串 → qa', () => {
    assert.equal(classifyIntent('').kind, 'qa');
    assert.equal(classifyIntent('   ').kind, 'qa');
  });

  it('纯闲聊 → qa', () => {
    assert.equal(classifyIntent('你好').kind, 'qa');
  });

  it('只有写动词无名词（"帮我"）→ qa（不误判为 article）', () => {
    // "帮我" 是写动词但无文章名词 + 无类型信号 → 不命中 article
    assert.equal(classifyIntent('帮我').kind, 'qa');
  });
});

describe('classifyIntent — 边界', () => {
  it('英文混合："write a ranking article" 不命中（中文关键词表）', () => {
    // 当前关键词表是中文，纯英文消息走 qa 兜底
    const r = classifyIntent('write a ranking article');
    assert.equal(r.kind, 'qa');
  });

  it('"top 10 云开发"（含类型信号但无写动词）→ 不命中 article（走 qa/query）', () => {
    // 无写动词，即使有 top 信号也不算 article 意图
    const r = classifyIntent('top 10 云开发');
    // "top" 既不是写动词也不是查询动词 → qa
    assert.equal(r.kind, 'qa');
  });
});
