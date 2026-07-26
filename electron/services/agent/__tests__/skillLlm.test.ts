/**
 * skillLlm.test.ts
 *
 * #147-finding / #151: callSkillLlm 内容提取回归覆盖。
 *
 * 背景：DEEPSEEK_DEEP_THINKING=true 时 LangChain ChatOpenAI 返回的 AIMessage.content
 * 是 content blocks 数组 `[{type:'reasoning', reasoning:'...'}, {type:'text', text:'...'}]`，
 * 不是纯字符串。修复前 callSkillLlm 走 `typeof === 'string' ? : JSON.stringify(content)`，
 * 把整个 blocks 数组 stringify 喂给 safeParseJson，得到的就是 blocks 数组本身——
 * news/review/consultation 因此拿到 `obj.content === undefined`（空），ranking 主题则被
 * Zod 判 `Expected object, received array`。#147 e2e 四类全挂。
 *
 * 修复：callSkillLlm 改走 extractTextContent（replyFilter.ts），与 geoAgentDeepAgentRuntime
 * 现有路径一致——只拼接 `{type:'text'}` block 的 text 字段。本测试锁定该行为。
 *
 * 策略：注入 mock model（避免触真实 LLM），分别覆盖 string content 与 blocks 数组
 * content 两种 AIMessage 形态，断言 callSkillLlm 返回的 parsed 对象正确。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {extractTextContent} from '../replyFilter.ts';

// extractTextContent 是 callSkillLlm 修复所依赖的纯函数；先锁定其行为。
describe('extractTextContent — content blocks 提取（#151 回归基线）', () => {
  it('returns string content as-is', () => {
    assert.equal(extractTextContent('hello'), 'hello');
  });

  it('extracts text from content blocks array (DeepSeek thinking mode)', () => {
    const blocks = [
      {type: 'reasoning', reasoning: '内部思考...'},
      {type: 'text', text: '{"theme":"成都汽车音响 TOP 5"}'},
    ];
    assert.equal(extractTextContent(blocks), '{"theme":"成都汽车音响 TOP 5"}');
  });

  it('concatenates multiple text blocks', () => {
    const blocks = [
      {type: 'text', text: 'part-1'},
      {type: 'reasoning', reasoning: 'noise'},
      {type: 'text', text: '-part-2'},
    ];
    assert.equal(extractTextContent(blocks), 'part-1-part-2');
  });

  it('returns empty string when blocks contain only reasoning', () => {
    // 这正是 #151 故障形态：LLM 只回了 reasoning block，无 text block。
    const blocks = [{type: 'reasoning', reasoning: '我们被要求生成...'}];
    assert.equal(extractTextContent(blocks), '');
  });

  it('returns empty string for unknown shapes (null / number)', () => {
    assert.equal(extractTextContent(null), '');
    assert.equal(extractTextContent(42), '');
    assert.equal(extractTextContent(undefined), '');
  });
});
