/**
 * geoAgentDeepAgentRuntime.stream.test.ts
 *
 * #164/T2: 验证 CEO runtime 的 stream 循环——从"等整条消息生成完才回放"（块级）
 * 改为"token 级流式"——直接消费 ChatModelStreamEvent，仅 text-delta 立即 emit。
 *
 * 测试覆盖（issue #164 AC #4 + #5）：
 *   A. mock model 发 "Hello" 分 5 个 text-delta token → emit 顺序匹配（AC #4）
 *   B. mock model 发 tool_call 消息 → 无 text-delta 事件 → 零 emit（AC #5）
 *   C. 多消息混合（先 tool_call，再文本回复）→ 仅文本消息 emit，tool_call 零 emit
 *
 * 测试策略（对齐项目既有 node:test + tsx + 命名 seam 模式，见 modelSeam.test.ts）：
 *   - __setDeepAgentFactory 注入 fake：返回 agent.streamEvents() → 自定义 run，
 *     run.messages 由测试给定的 fake ChatModelStreamHandle 列表驱动；run.output
 *     给一个含最终 AI 文本消息的 state，让事后 reply 提取命中、不走 fallback summary
 *     （避免 model.invoke 触真实网络）。
 *   - __setDeepAgentDbContext / __setCheckpointerOverride：与 modelSeam.test.ts 同形，
 *     屏蔽真实 SQLite / Electron getApp。
 *   - recording mainWindow：webContents.send 录制所有 agentTask:event 调用，
 *     断言点即 reply_delta 事件的 data.delta 序列。
 *
 * 依赖 #161/T0 的 model 注入 seam（options.model）——传一个带 .invoke 桩的伪造
 * ChatOpenAI-shape 对象；即便事后 fallback 触发（理论上不该触发），invoke 也返回
 * 静态文本不触网。
 */

import {describe, it, beforeEach, afterEach} from 'node:test';
import assert from 'node:assert/strict';
import type {DeepAgent} from 'deepagents';
import type {ChatModelStreamEvent} from '@langchain/core/language_models/event';

import {
  runDeepAgentTask,
  __setDeepAgentFactory,
  __setDeepAgentDbContext,
  __setCheckpointerOverride,
  __resetDeepAgentSeam,
  type DeepAgentFactory,
  type DeepAgentDbContext,
} from '../geoAgentDeepAgentRuntime.ts';

// ── fake ChatModelStreamHandle ──────────────────────────────────────────────
// ChatModelStreamHandle 是 AsyncIterable<ChatModelStreamEvent>。生产代码用
// `for await (const ev of msg)` 直接消费 event。这里用 async generator 伪装。
function makeFakeMsgHandle(events: ChatModelStreamEvent[]): AsyncIterable<ChatModelStreamEvent> {
  return {
    [Symbol.asyncIterator]: async function* () {
      for (const ev of events) yield ev;
    },
  };
}

// ── 事件构造助手（ChatModelStreamEvent 是 discriminated union） ────────────────

function msgStart(): ChatModelStreamEvent {
  return {event: 'message-start'};
}

function textBlockStart(): ChatModelStreamEvent {
  return {event: 'content-block-start', index: 0, content: {type: 'text', text: ''}};
}

function textDelta(text: string): ChatModelStreamEvent {
  return {event: 'content-block-delta', index: 0, delta: {type: 'text-delta', text}};
}

function textBlockFinish(text: string): ChatModelStreamEvent {
  return {event: 'content-block-finish', index: 0, content: {type: 'text', text}};
}

function msgFinish(reason?: 'stop' | 'tool_use'): ChatModelStreamEvent {
  return {event: 'message-finish', reason: reason ?? 'stop'};
}

// tool_call 消息：content-block-start 的 content.type='tool_call'，delta 用 block-delta
// （模拟 tool 参数流式拼接）——无任何 text-delta 事件。
function toolCallBlockStart(): ChatModelStreamEvent {
  return {
    event: 'content-block-start',
    index: 0,
    content: {type: 'tool_call', name: 'fake_tool', args: {}},
  } as ChatModelStreamEvent;
}

function toolCallBlockDelta(): ChatModelStreamEvent {
  // block-delta：tool 参数流式 chunk，不应触发 text emit
  return {
    event: 'content-block-delta',
    index: 0,
    delta: {type: 'block-delta', fields: {type: 'tool_call_chunk', args: '{"q":"wea'}},
  } as ChatModelStreamEvent;
}

function toolCallBlockFinish(): ChatModelStreamEvent {
  return {
    event: 'content-block-finish',
    index: 0,
    content: {type: 'tool_call', name: 'fake_tool', args: {q: 'weather'}},
  } as ChatModelStreamEvent;
}

// 完整 tool_call 消息事件序列（Test B / C 复用）：无任何 text-delta。
function toolCallMessageEvents(): ChatModelStreamEvent[] {
  return [msgStart(), toolCallBlockStart(), toolCallBlockDelta(), toolCallBlockFinish(), msgFinish('tool_use')];
}

// ── recording mainWindow ────────────────────────────────────────────────────
// 录制所有 webContents.send('agentTask:event', payload) 调用——payload.type
// 为 'reply_delta' 的即为 token emit。其余 type（completed / interrupted / error）
// 不在本测试断言范围（由事后 reply 提取 / catch 块决定）。

interface RecordedEvent {
  type: string;
  data: Record<string, unknown>;
}

function makeRecordingMainWindow() {
  const events: RecordedEvent[] = [];
  const mainWindow = {
    isDestroyed: () => false,
    webContents: {
      send: (_channel: string, payload: {type: string; data: Record<string, unknown>}) => {
        events.push({type: payload.type, data: payload.data});
      },
    },
  };
  return {mainWindow, events};
}

// ── recording fake：deepagents 工厂 ──────────────────────────────────────────
// 与 modelSeam.test.ts 同形，但 streamEvents 返回由测试参数驱动的 run——
// run.messages 产出给定的 fake handle 序列；run.output 给一个含最终 AI 文本
// 消息的 state（不走 fallback summary）。

interface FakeRun {
  messages: AsyncIterable<unknown>;
  output: Promise<unknown>;
}

function makeFakeFactory(run: FakeRun): DeepAgentFactory {
  return () =>
    ({
      streamEvents: () => Promise.resolve(run),
    } as unknown as DeepAgent);
}

async function* messagesFrom(handles: unknown[]): AsyncIterable<unknown> {
  for (const h of handles) yield h;
}

// ── recording mock db（与 modelSeam.test.ts 同形） ─────────────────────────

function makeMockDb(): DeepAgentDbContext {
  const stubStatement = {
    run: () => ({lastInsertRowid: 1, changes: 1}),
    get: () => ({
      id: 1,
      status: 'completed',
      user_goal: 'test goal',
      current_objective: 'CEO 已完成',
      last_action: 'ceo_agent_invoke',
      risk_level: 'low',
      failure_count: 0,
      loop_count: 0,
      max_loop_count: 12,
      session_id: null,
      project_id: null,
      title: 'test',
    }),
    all: () => [],
  };
  return {prepare: () => stubStatement};
}

// ── 最终 state：让事后 reply 提取命中（不走 fallback summary / model.invoke） ──
// result.messages 末尾含一条无 tool_calls 的 AI 文本消息 → replyText 非空。
const finalStateWithText = {
  messages: [{type: 'ai', content: 'final reply'}],
};

// ── 测试 ────────────────────────────────────────────────────────────────────

const FAKE_DEEPSEEK_KEY = 'test-key-for-stream';
const INJECTED_MODEL = {
  __isMockModel: true,
  invoke: async () => ({content: 'mock fallback reply'}),
} as unknown as import('@langchain/openai').ChatOpenAI;

describe('#164/T2 runDeepAgentTask 真 token 流式 stream 重写', () => {
  let hadKey: string | undefined;
  let recorder: ReturnType<typeof makeRecordingMainWindow>;

  beforeEach(() => {
    __setDeepAgentDbContext(makeMockDb());
    __setCheckpointerOverride({__fakeCheckpointer: true});
    hadKey = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = FAKE_DEEPSEEK_KEY;
    recorder = makeRecordingMainWindow();
  });

  afterEach(() => {
    __resetDeepAgentSeam();
    if (hadKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = hadKey;
  });

  it('AC#4：text-delta token 按 event 顺序立即 emit（"Hello" 分 5 个 token）', async () => {
    // 单条消息：message-start → block-start(text) → 5× text-delta → block-finish → message-finish
    const events: ChatModelStreamEvent[] = [
      msgStart(),
      textBlockStart(),
      textDelta('H'),
      textDelta('e'),
      textDelta('l'),
      textDelta('l'),
      textDelta('o'),
      textBlockFinish('Hello'),
      msgFinish('stop'),
    ];
    const run: FakeRun = {
      messages: messagesFrom([makeFakeMsgHandle(events)]),
      output: Promise.resolve(finalStateWithText),
    };
    __setDeepAgentFactory(makeFakeFactory(run));

    await runDeepAgentTask('测试 token 顺序', {
      model: INJECTED_MODEL,
      mainWindow: recorder.mainWindow as never,
    });

    const replyDeltas = recorder.events.filter((e) => e.type === 'reply_delta');
    assert.equal(replyDeltas.length, 5, '应 emit 5 个 reply_delta（每个 text-delta 一个）');
    const deltas = replyDeltas.map((e) => e.data.delta);
    assert.deepEqual(
      deltas,
      ['H', 'e', 'l', 'l', 'o'],
      'emit 顺序应与 text-delta event 顺序一致',
    );
  });

  it('AC#5：tool_call 消息不 emit text（无 text-delta event → 零 emit）', async () => {
    // tool_call 消息事件序列：无任何 text-delta
    // 最终 state 含一条无 tool_calls 的 AI 文本消息，让事后提取命中、不走 fallback
    const stateWithToolThenText = {
      messages: [
        {type: 'ai', tool_calls: [{name: 'fake_tool', args: {}}], content: ''},
        {type: 'ai', content: 'Done'},
      ],
    };
    const run: FakeRun = {
      messages: messagesFrom([makeFakeMsgHandle(toolCallMessageEvents())]),
      output: Promise.resolve(stateWithToolThenText),
    };
    __setDeepAgentFactory(makeFakeFactory(run));

    await runDeepAgentTask('测试 tool_call 不泄漏', {
      model: INJECTED_MODEL,
      mainWindow: recorder.mainWindow as never,
    });

    const replyDeltas = recorder.events.filter((e) => e.type === 'reply_delta');
    assert.equal(
      replyDeltas.length,
      0,
      'tool_call 消息无 text-delta event → 应零 emit',
    );
  });

  it('AC#4+#5：多消息混合（先 tool_call，再文本回复）→ 仅文本消息 emit', async () => {
    // 第一条消息：tool_call，无 text-delta
    // 第二条消息：文本回复 "Hi"
    const textEvents: ChatModelStreamEvent[] = [
      msgStart(),
      textBlockStart(),
      textDelta('H'),
      textDelta('i'),
      textBlockFinish('Hi'),
      msgFinish('stop'),
    ];
    const stateWithToolThenText = {
      messages: [
        {type: 'ai', tool_calls: [{name: 'fake_tool', args: {}}], content: ''},
        {type: 'ai', content: 'Hi'},
      ],
    };
    const run: FakeRun = {
      messages: messagesFrom([
        makeFakeMsgHandle(toolCallMessageEvents()),
        makeFakeMsgHandle(textEvents),
      ]),
      output: Promise.resolve(stateWithToolThenText),
    };
    __setDeepAgentFactory(makeFakeFactory(run));

    await runDeepAgentTask('测试多消息混合', {
      model: INJECTED_MODEL,
      mainWindow: recorder.mainWindow as never,
    });

    const replyDeltas = recorder.events.filter((e) => e.type === 'reply_delta');
    assert.equal(replyDeltas.length, 2, '仅第二条消息的 text-delta 被 emit（"H"+"i"）');
    assert.deepEqual(
      replyDeltas.map((e) => e.data.delta),
      ['H', 'i'],
      'emit 内容应匹配第二条文本消息的 token',
    );
  });
});
