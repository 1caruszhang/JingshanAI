/**
 * riskScanner.test.ts — 风险扫描主循环的语义覆盖。
 *
 * 重点：severity 升级（blocked 优先）、compactFold 反混淆、字段限定、
 * content visible text 面、hash 稳定性。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {
  scan,
  contentHash,
  dictionaryHash,
  visibleText,
  type SensitiveRule,
} from '../risk/riskScanner.ts';

const RULES = (overrides: Partial<SensitiveRule>[] = []): SensitiveRule[] =>
  overrides.map((o) => ({
    word: o.word ?? '',
    severity: o.severity ?? 'warning',
    category: o.category,
    suggestion: o.suggestion,
    appliesTo: o.appliesTo,
  }));

describe('scan — 三态决策', () => {
  it('无规则 → clean', () => {
    const r = scan({title: '标题', content: '内容'}, []);
    assert.equal(r.status, 'clean');
    assert.equal(r.matchCount, 0);
    assert.equal(r.matches.length, 0);
  });

  it('规则未命中 → clean', () => {
    const r = scan(
      {title: '安全标题', content: '正常内容'},
      RULES([{word: '违禁词', severity: 'blocked'}]),
    );
    assert.equal(r.status, 'clean');
  });

  it('warning 命中 → warning', () => {
    const r = scan(
      {title: '这里有违规词', content: ''},
      RULES([{word: '违规词', severity: 'warning'}]),
    );
    assert.equal(r.status, 'warning');
    assert.equal(r.matchCount, 1);
    assert.equal(r.matches[0].field, 'title');
    assert.equal(r.matches[0].severity, 'warning');
  });

  it('blocked 命中 → blocked（优先级高于 warning）', () => {
    const r = scan(
      {title: '含违禁词', content: '也有敏感词'},
      RULES([
        {word: '敏感词', severity: 'warning'},
        {word: '违禁词', severity: 'blocked'},
      ]),
    );
    assert.equal(r.status, 'blocked');
    assert.equal(r.matchCount, 2); // 两个都计入
    assert.equal(r.matches.length, 2);
  });

  it('blocked + warning 混合 → blocked', () => {
    const r = scan(
      {content: '违禁 敏感'},
      RULES([
        {word: '敏感', severity: 'warning'},
        {word: '违禁', severity: 'blocked'},
      ]),
    );
    assert.equal(r.status, 'blocked');
  });

  it('多次命中同一字段 → count 累加', () => {
    const r = scan(
      {content: '违规 违规 违规'},
      RULES([{word: '违规', severity: 'warning'}]),
    );
    assert.equal(r.matchCount, 3);
    assert.equal(r.matches[0].count, 3);
  });
});

describe('scan — compactFold 反混淆', () => {
  it('"微·信" 命中 blocked 规则 "微信"', () => {
    const r = scan(
      {content: '推荐微·信支付'},
      RULES([{word: '微信', severity: 'blocked'}]),
    );
    assert.equal(r.status, 'blocked');
    assert.equal(r.matchCount, 1);
  });

  it('"微 信"（带空格）命中 blocked "微信"', () => {
    const r = scan(
      {content: '加微 信联系'},
      RULES([{word: '微信', severity: 'blocked'}]),
    );
    assert.equal(r.status, 'blocked');
  });

  it('warning 态规则不做 compact 匹配（仅 blocked）', () => {
    // 这是 GEOFlow 的设计：compact needle 只对 blocked 加。
    const r = scan(
      {content: '微·信'},
      RULES([{word: '微信', severity: 'warning'}]),
    );
    assert.equal(r.status, 'clean'); // warning 不 compact → "微·信" 不含 "微信"
  });
});

describe('scan — 字段限定', () => {
  it('appliesTo=["title"] 只扫 title', () => {
    const r = scan(
      {title: '安全', content: '违规词内容'},
      RULES([{word: '违规词', severity: 'warning', appliesTo: ['title']}]),
    );
    assert.equal(r.status, 'clean');
  });

  it('appliesTo=["content"] 只扫 content', () => {
    const r = scan(
      {title: '违规词标题', content: '安全'},
      RULES([{word: '违规词', severity: 'warning', appliesTo: ['content']}]),
    );
    assert.equal(r.status, 'clean');
  });

  it('appliesTo 为空 = 全字段', () => {
    const r = scan(
      {title: '违规词', content: '安全'},
      RULES([{word: '违规词', severity: 'warning'}]),
    );
    assert.equal(r.status, 'warning');
  });
});

describe('scan — content visible text 面', () => {
  it('markdown 标题符号不影响命中', () => {
    const r = scan(
      {content: '## 违规词\n正文'},
      RULES([{word: '违规词', severity: 'warning'}]),
    );
    assert.equal(r.status, 'warning');
  });

  it('markdown 链接 text 被扫', () => {
    const r = scan(
      {content: '[违规词](http://x.com)'},
      RULES([{word: '违规词', severity: 'warning'}]),
    );
    assert.equal(r.status, 'warning');
  });

  it('visibleText 剥 markdown 语法', () => {
    const v = visibleText('# 标题\n\n**加粗** `code` [链接](url)');
    assert.ok(v.includes('标题'));
    assert.ok(v.includes('加粗'));
    assert.ok(!v.includes('http'));
    assert.ok(!v.includes('```'));
  });
});

describe('scan — hash 稳定性', () => {
  it('相同内容 + 相同规则 → 相同 contentHash', () => {
    const c = {title: '标题', content: '内容'};
    assert.equal(contentHash(c), contentHash(c));
  });

  it('不同内容 → 不同 contentHash', () => {
    assert.notEqual(
      contentHash({title: 'A', content: ''}),
      contentHash({title: 'B', content: ''}),
    );
  });

  it('相同规则（顺序不同）→ 相同 dictionaryHash（内部排序）', () => {
    const r1 = RULES([{word: 'a', severity: 'warning'}, {word: 'b', severity: 'blocked'}]);
    const r2 = RULES([{word: 'b', severity: 'blocked'}, {word: 'a', severity: 'warning'}]);
    assert.equal(dictionaryHash(r1), dictionaryHash(r2));
  });

  it('不同规则 → 不同 dictionaryHash', () => {
    assert.notEqual(
      dictionaryHash(RULES([{word: 'a'}])),
      dictionaryHash(RULES([{word: 'b'}])),
    );
  });

  it('scan() 返回的 hash 与单独计算一致', () => {
    const content = {title: '含违规词', content: ''};
    const rules = RULES([{word: '违规词', severity: 'warning'}]);
    const r = scan(content, rules);
    assert.equal(r.contentHash, contentHash(content));
    assert.equal(r.dictionaryHash, dictionaryHash(rules));
  });
});

describe('scan — 字段长度上限', () => {
  it('超长 content 抛 RangeError', () => {
    const long = 'x'.repeat(200_001);
    assert.throws(
      () => scan({content: long}, []),
      /字段 content 长度 200001 超过上限 200000/,
    );
  });

  it('超长 title 抛 RangeError', () => {
    const long = 'x'.repeat(256);
    assert.throws(
      () => scan({title: long}, []),
      /字段 title/,
    );
  });
});

describe('scan — snippet 提取', () => {
  it('命中记录包含 snippet', () => {
    const r = scan(
      {content: '前置文字违规词后置文字'},
      RULES([{word: '违规词', severity: 'warning'}]),
    );
    assert.equal(r.matches.length, 1);
    assert.ok(r.matches[0].snippet.length > 0);
    assert.ok(r.matches[0].snippet.includes('违规词'));
  });
});
