/**
 * ceoPromptCache.test.ts
 *
 * #163/T3: 验证 CEO system prompt 的 lazy singleton 缓存行为。
 *
 * 背景：loadCeoSystemPrompt()（已重命名为 getCeoSystemPrompt）原本每次调用都
 * readFileSync 三个文件（soul.md + rule.md + CEO AGENT.md 28KB）并拼接 ~31KB。
 * 改为模块级 lazy singleton——首次调用读盘+拼接，后续直接返回缓存值。
 *
 * AC（issue #163）：
 *   - 第一次调用 getCeoSystemPrompt() 触发 readFileSync
 *   - 第二次调用不再触发 readFileSync（命中缓存）
 *   - DISABLE_PROMPT_CACHE=true 时绕过缓存（每次都读盘，dev 热加载）
 *   - 多次调用返回的字符串完全一致（缓存值与首次读盘值相同）
 *
 * 测试策略：
 *   - 使用 __setCeoAgentMdReader 注入带计数器的 mock reader，精确断言
 *     "reader 被调几次"——这等价于"readFileSync 被调几次"（生产 reader 内部即
 *     readFileSync）。
 *   - __resetCeoSystemPromptCache 在 beforeEach 清空缓存槽 + 恢复默认 reader，
 *     确保每个用例起点干净。
 *   - 不依赖 mock.module（Node 24 上不稳定），用命名 seam 更可靠。
 *
 * 注意：第二个 AC（"第二次 turn 起无 readFileSync 调用"）的端到端验证需要真实 CEO
 * 对话，无法在此自动化覆盖。本测试以"第二次调用 getCeoSystemPrompt 不触发 reader
 * 调用"作为替代证据。完整验证留待人类最终验收。
 */

import {describe, it, beforeEach, afterEach} from 'node:test';
import assert from 'node:assert/strict';

import {
  getCeoSystemPrompt,
  __setCeoAgentMdReader,
  __resetCeoSystemPromptCache,
} from '../ceoPromptCache.ts';

// ── 计数 reader ──────────────────────────────────────────────────────────────
// 注入到 ceoPromptCache 的 reader seam——每次调用计数 +1，返回占位 CEO AGENT.md 内容。

function makeCountingReader() {
  let calls = 0;
  const reader = () => {
    calls++;
    return '# Mock CEO AGENT.md body\n\nCEO 角色与决策流程占位内容。';
  };
  return {
    reader,
    count: () => calls,
    reset: () => {
      calls = 0;
    },
  };
}

// ── 测试 ────────────────────────────────────────────────────────────────────

describe('#163/T3 getCeoSystemPrompt — lazy singleton cache', () => {
  let reader: ReturnType<typeof makeCountingReader>;

  beforeEach(() => {
    reader = makeCountingReader();
    __setCeoAgentMdReader(reader.reader);
    __resetCeoSystemPromptCache(); // 清缓存槽（reader 已被上一行替换，但 reset 不影响 reader）
    __setCeoAgentMdReader(reader.reader); // reset 会恢复默认 reader，需重新注入
    delete process.env.DISABLE_PROMPT_CACHE;
  });

  afterEach(() => {
    __resetCeoSystemPromptCache();
    delete process.env.DISABLE_PROMPT_CACHE;
  });

  it('首次调用触发 reader（等价于 readFileSync）', () => {
    const result = getCeoSystemPrompt();

    assert.equal(
      reader.count(),
      1,
      '首次调用应触发 reader 一次（等价于一次 readFileSync）',
    );

    // 返回值非空且包含 soul+rule 与 body 的拼接
    assert.ok(result.length > 0, '返回值不应为空');
    assert.ok(
      result.includes('Mock CEO AGENT.md body'),
      '返回值应包含 reader 返回的 body 内容',
    );
  });

  it('第二次调用不再触发 reader（命中缓存）', () => {
    const first = getCeoSystemPrompt();
    const countAfterFirst = reader.count();

    const second = getCeoSystemPrompt();

    // 关键断言：第二次调用不再新增 reader 调用（等价于"不触发 readFileSync"）
    assert.equal(
      reader.count(),
      countAfterFirst,
      `第二次调用不应触发 reader（before=${countAfterFirst}, after=${reader.count()}）`,
    );

    // 返回值与首次完全一致（缓存值）
    assert.equal(second, first, '缓存值应与首次读盘值完全一致');
  });

  it('多次（>2）调用累计只触发一次 reader', () => {
    getCeoSystemPrompt();
    getCeoSystemPrompt();
    getCeoSystemPrompt();
    getCeoSystemPrompt();

    assert.equal(
      reader.count(),
      1,
      `reader 应只被调一次（无论 getCeoSystemPrompt 调用次数），实际 ${reader.count()} 次`,
    );
  });

  it('DISABLE_PROMPT_CACHE=true 时每次调用都触发 reader（dev 热加载）', () => {
    process.env.DISABLE_PROMPT_CACHE = 'true';

    getCeoSystemPrompt();
    const readsAfterFirst = reader.count();

    getCeoSystemPrompt();
    const readsAfterSecond = reader.count();

    getCeoSystemPrompt();
    const readsAfterThird = reader.count();

    assert.equal(readsAfterFirst, 1, '首次调用应读盘');
    assert.equal(
      readsAfterSecond,
      2,
      'DISABLE_PROMPT_CACHE=true 时第二次调用应再次读盘',
    );
    assert.equal(
      readsAfterThird,
      3,
      'DISABLE_PROMPT_CACHE=true 时第三次调用应再次读盘',
    );
  });

  it('DISABLE_PROMPT_CACHE 关闭后恢复缓存行为', () => {
    // 先开启绕过，再关闭，验证缓存行为恢复
    process.env.DISABLE_PROMPT_CACHE = 'true';
    getCeoSystemPrompt();
    getCeoSystemPrompt();
    assert.equal(reader.count(), 2, '前置：绕过模式下每次都读');

    delete process.env.DISABLE_PROMPT_CACHE;
    __resetCeoSystemPromptCache(); // 清缓存以模拟"从此刻起重新缓存"
    __setCeoAgentMdReader(reader.reader); // reset 后重新注入计数 reader
    reader.reset();

    getCeoSystemPrompt();
    assert.equal(reader.count(), 1, '关闭后首次调用应读盘 1 次');
    getCeoSystemPrompt();
    assert.equal(
      reader.count(),
      1,
      '关闭后第二次调用应命中缓存（reader 计数不增）',
    );
  });

  it('返回值在缓存开启时跨调用保持稳定（同值语义）', () => {
    const a = getCeoSystemPrompt();
    const b = getCeoSystemPrompt();
    const c = getCeoSystemPrompt();

    // 字符串值相等（内容稳定）
    assert.equal(a, b);
    assert.equal(b, c);
  });

  it('DISABLE_PROMPT_CACHE=true 时返回值内容仍然正确（包含 body）', () => {
    process.env.DISABLE_PROMPT_CACHE = 'true';
    const result = getCeoSystemPrompt();
    assert.ok(
      result.includes('Mock CEO AGENT.md body'),
      '绕过缓存时返回值仍应正确拼接 reader 输出',
    );
  });
});
