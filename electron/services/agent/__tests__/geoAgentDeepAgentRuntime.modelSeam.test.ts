/**
 * geoAgentDeepAgentRuntime.modelSeam.test.ts
 *
 * #161/T0: 验证 CEO runtime 的 model 注入 seam——`runDeepAgentTask` 的 options.model
 * 被传入时，CEO 用注入的 model 创建 deepagents agent；不传时回退默认 createAgentModel。
 *
 * 这是 pure prefactoring 的最小单元测试，目标只有一个：证明 seam 生效（注入的 model
 * 原样透传给 createDeepAgent，引用相等）。其余业务行为（DB 写盘 / IPC 事件 / stream
 * 流式 / 子 agent 派发）由其他测试覆盖，本测试一律用 fake 屏蔽，不触真实 DeepSeek API、
 * 不触真实 SQLite、不触真实 deepagents。
 *
 * 测试策略（对齐项目既有 node:test + tsx + 命名 seam 风格）：
 *   - 通过 __setDeepAgentFactory 注入 recording fake——录制 createDeepAgent 收到的
 *     model 参数，并返回 noop agent（streamEvents 立即结束，run.output 含一条非空
 *     AI 消息以跳过"空回复兜底"，避免 model.invoke 触真实网络）。
 *   - 通过 __setDeepAgentDbContext 注入 recording mock db——prepare/run/get 全走桩，
 *     避免 runDeepAgentTask 顶部的 INSERT INTO agent_tasks 触真实 SQLite。
 *   - 通过 __setCheckpointerOverride 注入 opaque 占位——避免 getCheckpointer → getDb
 *     → Electron getApp 在无 Electron 环境下抛错。
 *   - 注入占位 DEEPSEEK_API_KEY——子 agent 工厂（createKnowledgeAgent 等）在
 *     createDeepAgent 之前各自调 createAgentModel()，占位 key 让其构造成功（不发 HTTP）。
 *   - 业务 model 用一个伪造的 ChatOpenAI-shape 对象（带 .invoke 桩），通过 model 引用
 *     相等性（===）断言 seam 透传。
 *
 * 不使用 mock.module——Node 24 + tsx 下 mock.module 不稳定（既有 ceoPromptCache /
 * httpClient 测试已确立命名 seam 模式，本测试沿用）。
 *
 * AC（issue #161 T0）：
 *   - 传 options.model 时，createDeepAgent 收到注入的 model（引用相等）
 *   - 不传 options.model 时，createDeepAgent 收到的 model 非空（回退默认 createAgentModel）
 */

import {describe, it, beforeEach, afterEach} from 'node:test';
import assert from 'node:assert/strict';
import type {DeepAgent} from 'deepagents';

import {
  runDeepAgentTask,
  __setDeepAgentFactory,
  __setDeepAgentDbContext,
  __setCheckpointerOverride,
  __resetDeepAgentSeam,
  type DeepAgentFactory,
  type DeepAgentDbContext,
} from '../geoAgentDeepAgentRuntime.ts';

// ── recording fake：deepagents 工厂 ──────────────────────────────────────────
// 录制每次 createDeepAgent 收到的 model 参数；返回 noop agent，其 streamEvents
// 返回空 messages async iterable + output={messages:[]}，让 runDeepAgentTask 内部
// 的 stream 循环立即结束（不进真实工具/LLM 调用），随后走"空回复兜底"路径调用
// model.invoke(summaryPrompt)——这正是我们要断言的：注入的 model 被使用。

interface RecordedCall {
  model: unknown;
  name?: string;
}

const noopMessages = (async function* () {
  // 空 async generator——stream 循环零迭代
})();

// output 含一条无 tool_calls 的 AI 消息（content 非空）——让 runDeepAgentTask 的
// 回复提取命中"最终回复"分支，replyText 非空，跳过"空回复兜底"（避免 model.invoke
// 触真实网络请求；T0 只验证 model 透传，不应依赖外部 API）。
const noopRun = {
  messages: noopMessages,
  output: Promise.resolve({messages: [{type: 'ai', content: 'mock reply'}]}),
};

function makeRecordingFactory(): {
  factory: DeepAgentFactory;
  calls: RecordedCall[];
  reset: () => void;
} {
  const calls: RecordedCall[] = [];
  const factory: DeepAgentFactory = (params) => {
    calls.push({model: params.model, name: params.name});
    // noop agent——streamEvents 返回 noopRun，断点短路后续真实逻辑。
    return {
      streamEvents: () => Promise.resolve(noopRun),
    } as unknown as DeepAgent;
  };
  return {factory, calls, reset: () => { calls.length = 0; }};
}

// ── recording mock db ────────────────────────────────────────────────────────
// runDeepAgentTask 会执行大量 prepare/run/get（INSERT agent_tasks、INSERT step、
// UPDATE agent_tasks、最终 SELECT agent_tasks 等）。全部走桩；最后的 get() 返回一个
// 最小合法行，让函数 return 值结构合规。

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
  return {
    prepare: () => stubStatement,
  };
}

// ── 测试 ────────────────────────────────────────────────────────────────────
//
// 注：runDeepAgentTask 内部的子 agent 工厂（createKnowledgeAgent / createFactAgent
// / ...）各自调用 createAgentModel() 构造真实 ChatOpenAI——这些发生在 createDeepAgent
// 之前。createAgentModel 仅需 DEEPSEEK_API_KEY 即可构造（不发真实 HTTP），故测试
// setup 注入一个占位 key，让子 agent 工厂走通，从而让控制流抵达 createDeepAgent
// （被 __setDeepAgentFactory 替换的 recording fake）——断言点即此。

const FAKE_DEEPSEEK_KEY = 'test-key-for-model-seam';

describe('#161/T0 runDeepAgentTask model 注入 seam', () => {
  let factory: ReturnType<typeof makeRecordingFactory>;
  let hadKey: string | undefined;

  beforeEach(() => {
    factory = makeRecordingFactory();
    __setDeepAgentFactory(factory.factory);
    __setDeepAgentDbContext(makeMockDb());
    // checkpointer opaque 占位——避免 getCheckpointer → getDb → Electron getApp 抛错
    // （fake createDeepAgent 收到此参数后忽略，streamEvents 立即短路）。
    __setCheckpointerOverride({__fakeCheckpointer: true});
    // 子 agent 工厂会调 createAgentModel()——占位 key 让其构造成功（不发 HTTP）。
    hadKey = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = FAKE_DEEPSEEK_KEY;
  });

  afterEach(() => {
    __resetDeepAgentSeam();
    // 恢复 DEEPSEEK_API_KEY（可能原本就未设置）。
    if (hadKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = hadKey;
  });

  it('传 options.model 时，createDeepAgent 收到注入的 model（引用相等）', async () => {
    // 伪造 ChatOpenAI-shape 对象——运行时只断言引用透传。
    // .invoke 桩返回最小 AIMessage-shape（content 字符串），兼容空回复兜底路径。
    const injectedModel = {
      __isMockModel: true,
      invoke: async () => ({content: 'mock reply'}),
    } as unknown as import('@langchain/openai').ChatOpenAI;

    await runDeepAgentTask('测试 goal', {model: injectedModel});

    assert.ok(factory.calls.length >= 1, 'createDeepAgent 应被调用至少一次');
    const last = factory.calls[factory.calls.length - 1]!;
    assert.equal(
      last.model,
      injectedModel,
      '注入的 model 应原样透传给 createDeepAgent（引用相等）',
    );
  });

  it('不传 options.model 时，createDeepAgent 收到的 model 非空（回退默认 createAgentModel）', async () => {
    // 不传 model——CEO 回退默认 createAgentModel()，构造真实 ChatOpenAI。
    // 这里不关心是哪个实例，只验证 seam 的回退分支：传给 createDeepAgent 的 model
    // 不为 undefined（证明走了 options.model ?? createAgentModel() 的右侧分支）。
    // 子 agent 内部的 createAgentModel() 调用不在本断言范围内（它们各自构造独立实例）。
    const callsBefore = factory.calls.length;

    await runDeepAgentTask('测试 goal（默认 model）', {});

    assert.ok(
      factory.calls.length > callsBefore,
      '默认分支也应触发 createDeepAgent',
    );
    const last = factory.calls[factory.calls.length - 1]!;
    assert.ok(
      last.model !== undefined && last.model !== null,
      '默认 model 应为非 undefined/null 的 ChatOpenAI 实例（回退 createAgentModel）',
    );
  });
});
