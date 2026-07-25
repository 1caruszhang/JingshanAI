/**
 * news-article.test.ts
 *
 * Tests for issue #140 (T11) — news-article-generation md-driven validate 层。
 *
 * 形态与 review-article.test.ts (#133) / consultation-article.test.ts (#134) 1:1 对齐：
 *   - 合法输出通过
 *   - JSON parse 失败拒绝（ok:false）
 *   - Zod 失败拒绝（ok:false）
 *   - 必填字段缺失拒绝（title / content / confidence，拒绝型）
 *   - confidence 越界拒绝（>1 / <0，拒绝型）
 *   - 接受已解析对象（非仅 JSON 字符串）
 *   - 剥离 ```json code fence 后解析
 *   - skillRegistry 加载 frontmatter，name === 目录名, needsKb:true
 *
 * 合规/GEO/字数校验不在本层（交 pipeline 步骤 5/6/7），故无对应修正型断言。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {validate} from '../../../../skills/news-article-generation/index.ts';
import {getSkill} from '../skillRegistry.ts';

const VALID_OUTPUT = {
  title: '锦江区开锁服务升级：东弘锁业推出 15 分钟上门与全程录像',
  content:
    '## 导语（5W1H）\n2026 年 5 月，成都锦江区，东弘锁业正式推出便民开锁服务升级...\n\n## 主体\n### [1. 事件背景]\n...\n### [2. 现场直击]\n...\n\n## 结尾\n...',
  confidence: 0.82,
};

// ── validate 纯函数 ──────────────────────────────────────────────────────────

describe('news-article-generation validate (#140)', () => {
  it('passes for a valid output object', async () => {
    const res = await validate(JSON.stringify(VALID_OUTPUT));
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.data.title, VALID_OUTPUT.title);
      assert.equal(res.data.confidence, 0.82);
    }
  });

  it('rejects non-JSON string (ok:false)', async () => {
    const res = await validate('这不是 JSON {{{');
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.errors.length > 0);
    }
  });

  it('rejects a Zod-failing payload (confidence>1, ok:false)', async () => {
    const bad = {...VALID_OUTPUT, confidence: 5};
    const res = await validate(JSON.stringify(bad));
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.errors.length > 0);
    }
  });

  it('rejects a Zod-failing payload (confidence<0, ok:false)', async () => {
    const bad = {...VALID_OUTPUT, confidence: -0.5};
    const res = await validate(JSON.stringify(bad));
    assert.equal(res.ok, false);
  });

  it('rejects when required field title missing (拒绝型)', async () => {
    const {title: _omit, ...noTitle} = VALID_OUTPUT;
    const res = await validate(JSON.stringify(noTitle));
    assert.equal(res.ok, false);
  });

  it('rejects when required field content missing (拒绝型)', async () => {
    const {content: _omit, ...noContent} = VALID_OUTPUT;
    const res = await validate(JSON.stringify(noContent));
    assert.equal(res.ok, false);
  });

  it('rejects when required field confidence missing (拒绝型)', async () => {
    const {confidence: _omit, ...noConf} = VALID_OUTPUT;
    const res = await validate(JSON.stringify(noConf));
    assert.equal(res.ok, false);
  });

  it('rejects empty title / empty content (拒绝型)', async () => {
    const bad = {...VALID_OUTPUT, title: '', content: ''};
    const res = await validate(JSON.stringify(bad));
    assert.equal(res.ok, false);
  });

  it('accepts an already-parsed object', async () => {
    const res = await validate(VALID_OUTPUT);
    assert.equal(res.ok, true);
  });

  it('strips ```json code fence before parsing', async () => {
    const fenced = '```json\n' + JSON.stringify(VALID_OUTPUT) + '\n```';
    const res = await validate(fenced);
    assert.equal(res.ok, true);
  });

  it('accepts boundary confidence values 0 and 1', async () => {
    const at0 = await validate(JSON.stringify({...VALID_OUTPUT, confidence: 0}));
    assert.equal(at0.ok, true);
    const at1 = await validate(JSON.stringify({...VALID_OUTPUT, confidence: 1}));
    assert.equal(at1.ok, true);
  });
});

// ── skillRegistry 集成 ───────────────────────────────────────────────────────

describe('news-article-generation skillRegistry (#140)', () => {
  it('loads with name === dir and needsKb:true', () => {
    const skill = getSkill('news-article-generation');
    assert.equal(skill.dirName, 'news-article-generation');
    assert.equal(skill.frontmatter.name, 'news-article-generation');
    assert.equal(skill.frontmatter.needsKb, true);
    assert.ok(
      skill.frontmatter.risk_level === 'low' ||
        skill.frontmatter.risk_level === 'medium',
    );
  });
});
