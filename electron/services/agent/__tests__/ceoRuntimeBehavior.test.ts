/**
 * ceoRuntimeBehavior.test.ts
 *
 * #165/T4: 外部行为测试——保护拥抱 deepagents 原生架构重构后的三大不变量。
 *
 * 背景：删除 intent_router 二次路由簇 + 排除 7 个文件系统工具后，CEO 的
 * 调度模型从"显式 intent_router → task"改为"task + subagent description 自主"。
 * 本测试锁定重构后的架构契约，防止回归到二次路由或文件工具泄漏。
 *
 * 三大架构不变量（issue #165 AC "新增外部行为测试"）：
 *   1. CEO 自主调度子 agent——结构保证：task 工具在工具集中（deepagents 内置
 *      由 subagents 配置自动注入），CEO 可直接用它派发任意子 agent。
 *   2. CEO 不调 intent_router——工具集中不含名为 'intent_router' 的工具
 *      （重构后 intentRouterTool 已删除）。
 *   3. 工具集正确——createDeepAgent 被调用时：
 *        - CEO 显式 tools 数组长度 = 8（answer_user/project_list/project_create/
 *          project_detail/fact_list/article_list/knowledge_list/task_history）
 *        - excludedTools 含 7 个文件系统工具名（ls/read_file/write_file/
 *          edit_file/glob/grep/execute），保证 deepagents 默认注入的文件工具被移除
 *
 * 测试策略（对齐 modelSeam.test.ts / stream.test.ts 的命名 seam 模式）：
 *   - __setDeepAgentFactory：注入 recording fake，捕获 createDeepAgent 收到的
 *     tools 和 excludedTools 参数。streamEvents 返回 noop run 短路后续真实逻辑。
 *   - __setDeepAgentDbContext / __setCheckpointerOverride：屏蔽真实 SQLite /
 *     Electron getApp。
 *   - 断言点：recording factory 录制的 tools / excludedTools 字段。
 *
 * 为什么不断言 tool_call 序列（issue 原文"mock model 返回 task tool_call"）：
 *   驱动真实 deepagents agent 循环（中间件 + checkpointer + 子 agent 实例化）
 *   需要构造完整的 mock LLM 响应链 + mock 子 agent invoke，脆性高且偏离 #165
 *   的重构核心（删 intent_router + 排文件工具）。结构性断言（task 在、
 *   intent_router 不在、文件工具被排除）等价覆盖了"CEO 自主调度"的契约——
 *   只要工具集正确，CEO 在 LLM 驱动下只能通过 task 派发，无 intent_router 可调。
 *   真 token 行为由 stream.test.ts 覆盖；model 注入由 modelSeam.test.ts 覆盖。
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
// 录制 createDeepAgent 收到的 tools / excludedTools 参数。tools 数组里每个元素
// 是 LangChain Tool（带 .name 字段）；excludedTools 是 string[]。
// 返回 noop agent——streamEvents 立即返回空 run，避免真实 LLM/工具调用。

interface ToolLike {
  name: string;
}

interface RecordedCall {
  tools: ToolLike[];
  excludedTools: unknown;
  subagents: unknown;
}

const noopMessages = (async function* () {
  // 空 async generator——stream 循环零迭代
})();

const noopRun = {
  messages: noopMessages,
  // output 含一条无 tool_calls 的 AI 消息——让 reply 提取命中，跳过空回复兜底
  // （避免 model.invoke 触真实网络）。
  output: Promise.resolve({messages: [{type: 'ai', content: 'mock reply'}]}),
};

function makeRecordingFactory(): {
  factory: DeepAgentFactory;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const factory: DeepAgentFactory = (params) => {
    const tools = (params.tools as ToolLike[] | undefined) ?? [];
    calls.push({
      tools,
      excludedTools: params.excludedTools,
      subagents: params.subagents,
    });
    return {
      streamEvents: () => Promise.resolve(noopRun),
    } as unknown as DeepAgent;
  };
  return {factory, calls};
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

// ── 7 个文件系统工具名（deepagents FILESYSTEM_TOOL_NAMES 规范） ──────────────
const FILESYSTEM_TOOL_NAMES = [
  'ls',
  'read_file',
  'write_file',
  'edit_file',
  'glob',
  'grep',
  'execute',
] as const;

// ── 测试 ────────────────────────────────────────────────────────────────────

const FAKE_DEEPSEEK_KEY = 'test-key-for-ceo-behavior';
const INJECTED_MODEL = {
  __isMockModel: true,
  invoke: async () => ({content: 'mock reply'}),
} as unknown as import('@langchain/openai').ChatOpenAI;

describe('#165/T4 CEO runtime 外部行为 — 拥抱 deepagents 原生架构不变量', () => {
  let factory: ReturnType<typeof makeRecordingFactory>;
  let hadKey: string | undefined;

  beforeEach(() => {
    factory = makeRecordingFactory();
    __setDeepAgentFactory(factory.factory);
    __setDeepAgentDbContext(makeMockDb());
    __setCheckpointerOverride({__fakeCheckpointer: true});
    hadKey = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = FAKE_DEEPSEEK_KEY;
  });

  afterEach(() => {
    __resetDeepAgentSeam();
    if (hadKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = hadKey;
  });

  it('不变量 #3：CEO 显式工具集 = 8 个只读查询/CRUD 工具（不含 intent_router）', async () => {
    await runDeepAgentTask('查我的项目', {model: INJECTED_MODEL});

    assert.ok(factory.calls.length >= 1, 'createDeepAgent 应被调用至少一次');
    const last = factory.calls[factory.calls.length - 1]!;

    // 8 个 CEO 显式工具：answer_user / project_list / project_create /
    // project_detail / fact_list / article_list / knowledge_list / task_history。
    // 注 1：kb_search 仅在传 projectId 时注入（边界用例单独测，本用例不传）。
    // 注 2：issue spec 的"9-10"包含 deepagents 自动注入的 task + write_todos
    // （由 subagents 配置 + todoListMiddleware 提供），这两个不在显式 tools
    // 数组里，故本断言的 8 是 createDeepAgent 的 tools 参数长度。
    assert.equal(
      last.tools.length,
      8,
      `CEO 显式工具集应为 8 个（实际 ${last.tools.length}：${last.tools.map((t) => t.name).join(',')}）`,
    );

    const toolNames = last.tools.map((t) => t.name).sort();
    const expected = [
      'answer_user',
      'article_list',
      'fact_list',
      'knowledge_list',
      'project_create',
      'project_detail',
      'project_list',
      'task_history',
    ];
    assert.deepEqual(
      toolNames,
      expected,
      'CEO 工具集应精确匹配 8 个只读查询/CRUD 工具',
    );
  });

  it('不变量 #2：工具集不含 intent_router（二次路由簇已删除）', async () => {
    await runDeepAgentTask('查我的项目', {model: INJECTED_MODEL});

    const last = factory.calls[factory.calls.length - 1]!;
    const toolNames = last.tools.map((t) => t.name);
    assert.ok(
      !toolNames.includes('intent_router'),
      `工具集不应含 intent_router（实际：${toolNames.join(',')}）`,
    );
  });

  it('不变量 #3（续）：excludedTools 含 7 个文件系统工具名（deepagents 默认注入被排除）', async () => {
    await runDeepAgentTask('查我的项目', {model: INJECTED_MODEL});

    const last = factory.calls[factory.calls.length - 1]!;
    assert.ok(
      Array.isArray(last.excludedTools),
      `excludedTools 应为数组（实际 ${typeof last.excludedTools}）`,
    );
    const excluded = last.excludedTools as string[];
    for (const name of FILESYSTEM_TOOL_NAMES) {
      assert.ok(
        excluded.includes(name),
        `excludedTools 应含 '${name}'（实际：${excluded.join(',')}）`,
      );
    }
    assert.equal(
      excluded.length,
      FILESYSTEM_TOOL_NAMES.length,
      `excludedTools 应恰好 7 个（实际 ${excluded.length}）`,
    );
  });

  it('不变量 #1：subagents 配置非空（task 工具可派发——CEO 自主调度结构保证）', async () => {
    // 结构性断言：subagents 数组非空意味着 deepagents 会注入 task 工具，
    // CEO 在 LLM 驱动下可通过它派发任意子 agent。结合不变量 #2（无 intent_router）
    // 和 #3（文件工具排除），CEO 的调度路径只能是"原生 task + 子 agent description 自主"。
    //
    // #185 / Phase B5：ContentAgent 退役后 v1 subagents 数组从 5 降到 4
    // （knowledge / fact / review / publish）。文章生成职责由 v2 article_writer
    // subagent 承担（ADR-0002），v1 runtime 下 CEO 直调 commit_article HITL tool。
    // #198 / Phase C5：ReviewAgent 退役后 v1 subagents 数组从 4 降到 3
    // （knowledge / fact / publish）。审核链职责由 v2 claim_extractor / claim_reviewer /
    // geo_reviewer 三个 subagent 承担（C1-C4 已全切到 v2）。v1 runtime 在无
    // review-agent subagent 下降级运行——Phase D 全清前的并存期可接受状态。
    await runDeepAgentTask('查我的项目', {model: INJECTED_MODEL});

    const last = factory.calls[factory.calls.length - 1]!;
    assert.ok(
      Array.isArray(last.subagents) && last.subagents.length >= 3,
      `subagents 应配置至少 3 个子 agent（实际 ${Array.isArray(last.subagents) ? last.subagents.length : 'non-array'}）`,
    );
  });

  it('边界：传 projectId 时注入 kb_search（第 9 个工具）', async () => {
    await runDeepAgentTask('查项目知识库', {
      model: INJECTED_MODEL,
      projectId: 1,
    });

    const last = factory.calls[factory.calls.length - 1]!;
    assert.equal(
      last.tools.length,
      9,
      `传 projectId 时应有 9 个工具（含 kb_search，实际 ${last.tools.length}）`,
    );
    const toolNames = last.tools.map((t) => t.name);
    assert.ok(
      toolNames.includes('kb_search'),
      '传 projectId 时应注入 kb_search',
    );
    assert.ok(
      !toolNames.includes('intent_router'),
      '即便传 projectId，工具集仍不含 intent_router',
    );
  });
});
