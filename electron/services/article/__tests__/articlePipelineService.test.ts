/**
 * articlePipelineService.test.ts
 *
 * #135/T3c: pipeline 骨架的纯函数层测试（步骤 5/6/7 + 类型解析）。
 *
 * 测试策略（#50）：checkCompliance / checkGeoSignals / countWords / resolveArticleType
 * 是纯函数，无 DB/LLM 依赖，直接断言行为。pipeline 主入口 executeArticlePipeline
 * 的端到端测试需要 mock getDb/buildEvidencePack/callSkillLlm，留给集成测试或手动验证。
 *
 * generateRankingSequence 的测试见 rankingSequence.test.ts（mock callSkillLlm）。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {
  checkCompliance,
  checkGeoSignals,
  countWords,
  resolveArticleType,
} from '../articlePipelineService.ts';
import type {BrandConfig} from '@/types/domain';

function emptyBrandConfig(overrides: Partial<BrandConfig> = {}): BrandConfig {
  return {
    projectId: 1,
    targetBrand: null,
    competitors: [],
    scoreTiers: {},
    coreKeywords: [],
    longTailKeywords: [],
    forbiddenWords: [],
    industry: null,
    articleTypes: [],
    ...overrides,
  };
}

// ── resolveArticleType（三层 fallback）──────────────────────────────────────────

describe('resolveArticleType — 三层 fallback', () => {
  it('显式传优先', () => {
    const bc = emptyBrandConfig({articleTypes: ['news', 'ranking']});
    assert.equal(resolveArticleType('review', bc), 'review');
  });

  it('未传 → brandConfig.articleTypes[0]', () => {
    const bc = emptyBrandConfig({articleTypes: ['news', 'ranking']});
    assert.equal(resolveArticleType(undefined, bc), 'news');
  });

  it('未传 + 空 articleTypes → 全局默认 ranking', () => {
    const bc = emptyBrandConfig({articleTypes: []});
    assert.equal(resolveArticleType(undefined, bc), 'ranking');
  });
});

// ── 步骤 5：checkCompliance（静默改写，不阻断）──────────────────────────────────

describe('checkCompliance — 静默改写', () => {
  it('全局替换表命中的禁用词被改写', () => {
    const result = checkCompliance('这是最快的服务，唯一首选', []);
    assert.equal(result.content, '这是较快的服务，少见优选');
    assert.equal(result.rewritten.length, 3);
  });

  it('brandConfig 自定义禁用词（无替换表）被删除', () => {
    const result = checkCompliance('本产品万能开锁绝对安全', ['万能开锁', '绝对安全']);
    assert.equal(result.content, '本产品');
    assert.equal(result.rewritten.length, 2);
  });

  it('无禁用词时不改写', () => {
    const result = checkCompliance('普通文本内容', []);
    assert.equal(result.content, '普通文本内容');
    assert.equal(result.rewritten.length, 0);
  });

  it('同一禁用词多次出现全部改写', () => {
    const result = checkCompliance('最快最快最快', []);
    assert.equal(result.content, '较快较快较快');
    assert.equal(result.rewritten.length, 1);
  });

  it('去重：全局表与 brandConfig 重叠词只改一次', () => {
    const result = checkCompliance('最快', ['最快']);
    assert.equal(result.content, '较快');
    assert.equal(result.rewritten.length, 1);
  });
});

// ── 步骤 6：checkGeoSignals（软警告）────────────────────────────────────────────

describe('checkGeoSignals — 软警告', () => {
  it('H2 不足记 warning', () => {
    const warnings = checkGeoSignals('无分段正文');
    assert.ok(warnings.some((w) => w.includes('H2')));
  });

  it('H2 充足不记该 warning', () => {
    const warnings = checkGeoSignals('## 段一\n内容\n## 段二\n内容');
    assert.ok(!warnings.some((w) => w.includes('H2')));
  });

  it('核心关键词未出现记 warning', () => {
    const warnings = checkGeoSignals('正文无关键词', ['锦江开锁']);
    assert.ok(warnings.some((w) => w.includes('锦江开锁')));
  });

  it('有 FAQ/问答格式不记问答 warning', () => {
    const warnings = checkGeoSignals('## 段一\n内容\n常见问题：答');
    assert.ok(!warnings.some((w) => w.includes('FAQ')));
  });

  it('软警告不抛错（只返回数组）', () => {
    assert.doesNotThrow(() => checkGeoSignals('', []));
  });
});

// ── 步骤 7：countWords（软警告，不截断）─────────────────────────────────────────

describe('countWords — 软警告不截断', () => {
  it('正常字数无 warning', () => {
    const result = countWords('这是一段普通正文');
    assert.equal(result.warning, undefined);
    assert.ok(result.count > 0);
  });

  it('超限记 warning 但不截断（count 反映真实长度）', () => {
    const long = '字'.repeat(2500);
    const result = countWords(long);
    assert.ok(result.warning);
    assert.ok(result.count > 2000);
  });

  it('剥离 Markdown 语法符号后计字', () => {
    const result = countWords('## 标题\n**加粗**`代码`');
    // 剥离 ## ** ` 后剩「标题加粗代码」6 字
    assert.equal(result.count, 6);
  });
});
