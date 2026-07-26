/**
 * templateEngine.test.ts — GEOFlow prompt 模板引擎移植测试。
 *
 * 覆盖：条件块三态（已知非空 / 已知空 / 未知）、变量替换三态、
 * 大小写不敏感（Knowledge vs knowledge）、嵌套与多变量场景。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {
  renderPromptTemplate,
  promptHasKnownContextVariables,
} from '../prompt/templateEngine.ts';

describe('renderPromptTemplate — 条件块', () => {
  it('已知变量非空 → 保留 inner', () => {
    const out = renderPromptTemplate(
      '{{#if keyword}}核心关键词：{{keyword}}{{/if}}',
      {keyword: 'GEO优化'},
    );
    assert.equal(out, '核心关键词：GEO优化');
  });

  it('已知变量为空 → 删除整块', () => {
    const out = renderPromptTemplate(
      '前缀{{#if keyword}}核心关键词：{{keyword}}{{/if}}后缀',
      {keyword: ''},
    );
    assert.equal(out, '前缀后缀');
  });

  it('已知变量未提供 → 删除整块', () => {
    const out = renderPromptTemplate(
      '{{#if knowledge}}参考知识：{{knowledge}}{{/if}}',
      {},
    );
    assert.equal(out, '');
  });

  it('大小写不敏感：{{#if Knowledge}} 匹配 knowledge 变量', () => {
    const out = renderPromptTemplate(
      '{{#if Knowledge}}参考知识：{{Knowledge}}{{/if}}',
      {knowledge: '事实A'},
    );
    assert.equal(out, '参考知识：事实A');
  });

  it('未知变量 → 原样保留（不当作条件）', () => {
    const out = renderPromptTemplate(
      '{{#if customField}}这段不该被删除{{/if}}',
      {title: 'T'},
    );
    assert.equal(out, '{{#if customField}}这段不该被删除{{/if}}');
  });

  it('跨行 inner 内容（s flag）', () => {
    const out = renderPromptTemplate(
      '{{#if knowledge}}参考知识：\n{{knowledge}}\n{{/if}}',
      {knowledge: 'K1'},
    );
    assert.equal(out, '参考知识：\nK1\n');
  });
});

describe('renderPromptTemplate — 变量替换', () => {
  it('已知变量 → 替换为值', () => {
    const out = renderPromptTemplate('标题：{{title}}', {title: '我的文章'});
    assert.equal(out, '标题：我的文章');
  });

  it('已知变量为空 → 替换为空串（不留 token）', () => {
    const out = renderPromptTemplate('标题：{{title}}', {title: ''});
    assert.equal(out, '标题：');
  });

  it('未知变量 → 保留 token', () => {
    const out = renderPromptTemplate('值：{{customVar}}', {title: 'T'});
    assert.equal(out, '值：{{customVar}}');
  });

  it('大小写不敏感：{{TITLE}} 匹配 title', () => {
    const out = renderPromptTemplate('标题：{{TITLE}}', {title: 'T'});
    assert.equal(out, '标题：T');
  });

  it('多个变量混合替换', () => {
    const out = renderPromptTemplate(
      '{{title}} | {{keyword}} | {{unknown}}',
      {title: 'T', keyword: 'K'},
    );
    assert.equal(out, 'T | K | {{unknown}}');
  });
});

describe('renderPromptTemplate — 综合', () => {
  it('条件块包裹变量、变量外层条件块混合', () => {
    const tpl = `# {{title}}
{{#if keyword}}关键词：{{keyword}}
{{/if}}{{#if knowledge}}参考知识：
{{knowledge}}
{{/if}}`;
    const out = renderPromptTemplate(tpl, {
      title: '我的标题',
      keyword: '关键词值',
      knowledge: '',
    });
    assert.equal(
      out,
      `# 我的标题\n关键词：关键词值\n`,
    );
  });
});

describe('promptHasKnownContextVariables', () => {
  it('显式引用已知变量 → true', () => {
    assert.equal(
      promptHasKnownContextVariables('标题：{{title}}'),
      true,
    );
  });

  it('显式引用条件块 → true', () => {
    assert.equal(
      promptHasKnownContextVariables('{{#if knowledge}}...{{/if}}'),
      true,
    );
  });

  it('只有未知变量 → false', () => {
    assert.equal(
      promptHasKnownContextVariables('{{customVar}} 文本'),
      false,
    );
  });

  it('无任何变量 → false', () => {
    assert.equal(
      promptHasKnownContextVariables('纯文本 prompt 没有变量'),
      false,
    );
  });
});
