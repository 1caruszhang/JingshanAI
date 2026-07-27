/**
 * geoAgentDeepAgentRuntime.ts
 *
 * Wave 1 DeepAgents 底座接入（#75）+ CEO 直接兜底（#76）+ SubAgents（#78）+ HITL（#79）
 * + #81：IPC 事件流中间件接入，替代 SQLite 轮询。
 *
 * `agentTask:run` IPC 入口 → CEO DeepAgent（真实模型 + 只读工具 + 子 agent）→ 结果返回。
 *
 * CEO 负责：
 *   1. 通过原生 task 工具 + 子 agent description 自主调度（#165/T4：原 intent_router 已删除）
 *   2. skill 意图 → 通过 task 工具派发对应子 agent
 *   3. 简单 QA / 查询 → 直接用只读工具回答
 *   4. 子 agent 内部 interrupt → HITL 桥 → 等待用户在 UI 审批 → resume
 *
 * 子 agent：
 *   - KnowledgeAgent（#78）：fact.extract
 *   - FactAgent（#80）：question.generate + source.discover
 *   - 后续：Content / Review / Publish / GeneralPurpose
 *
 * #81：通过 createCeoEventMiddleware 将执行过程实时推送到 Renderer，
 * agentTask:event 事件流替代旧的 SQLite 轮询 + agentTask:interrupt-pending 单点推送。
 *
 * #88 / #164/T2：最终回复改为 streamEvents v3 真 token 流式（reply_delta 事件）。
 * stream 循环直接消费 ChatModelStreamEvent，仅 content-block-delta + text-delta 立即 emit，
 * 首 token 延迟从"整条消息生成完"降到"第一个 text token"。
 * 中间推理（reasoning-delta）/ tool_call 参数（block-delta）不 emit，避免推理泄漏到主回复。
 *
 * #165/T4：拥抱 deepagents 原生——删除 intent_router 二次路由簇 + 排除 7 个默认
 * 文件系统工具（ls/read_file/write_file/edit_file/glob/grep/execute），CEO 工具集
 * 瘦身到 9 个（8 个 CEO 工具 + 条件 kb_search）。多步任务改用原生 write_todos 工具
 * 自主规划，不再自定义 plan/todo 软约定。
 */

import {z} from 'zod';
import {BrowserWindow} from 'electron';
import {createDeepAgent} from 'deepagents';
import type {DeepAgent} from 'deepagents';
import {HumanMessage} from '@langchain/core/messages';
import type {ChatModelStreamEvent} from '@langchain/core/language_models/event';
import {Command, isGraphInterrupt} from '@langchain/langgraph';
import type {ChatOpenAI} from '@langchain/openai';
import {getDb} from '../../db/connection.ts';
import {getCheckpointer} from './checkpointer.ts';
// #163/T3: getCeoSystemPrompt 是 lazy singleton——首次调用读盘+拼接，后续命中缓存。
// DISABLE_PROMPT_CACHE=true 时绕过缓存（dev 热加载）。实现见 ./ceoPromptCache.ts。
// 注：原 loadCeoSystemPrompt 用的 readFileSync / join / loadSoulAndRule / stripFrontmatter
// 已随函数体移入 ./ceoPromptCache.ts，此文件不再需要这些 import。
import {getCeoSystemPrompt} from './ceoPromptCache.ts';
import {createAgentModel} from './geoAgentModel.ts';
import {assembleConversationContext, getMemoryPreamble, maybeTriggerSummary} from './contextManager.ts';
import {
  createAnswerUserTool,
  createKbSearchTool,
  createProjectListTool,
  createProjectCreateTool,
} from './geoAgentFactory.ts';
import {
  projectDetailTool,
  factListTool,
  articleListTool,
  knowledgeListTool,
  taskHistoryTool,
} from './ceoTools.ts';
import {createKnowledgeAgent} from './knowledgeAgent.ts';
import {createFactAgent} from './factAgent.ts';
import {createPublishAgent} from './publishAgent.ts';
import {buildPendingTasksPreamble} from './pendingTasksContext.ts';
import {startHeartbeat} from './heartbeat.ts';
import {createCeoEventMiddleware} from './ceoEventMiddleware.ts';
import {separateThinkingFromReply, extractTextContent, extractReasoningContent} from './replyFilter.ts';
import {buildHumanContent} from './multipartMessage.ts';
import type {HumanContentBlock} from './multipartMessage.ts';
import type {AgentTask} from '@/types/domain';

// ─── #161/T0: test seam（model 注入 prefactoring） ─────────────────────────────
// 命名 seam 注入点——对齐项目既有模式（见 ./ceoPromptCache.ts 的 __setCeoAgentMdReader
// / ../models/httpClient.ts 的 __setHttpClientDeps）。生产代码不调用 __ 前缀函数。
//
// 背景：runDeepAgentTask 是 orchestration 函数，直接依赖 deepagents.createDeepAgent /
// getDb / getCheckpointer（真实 LLM + SQLite + Electron app 路径）。T0 只需验证 model
// 注入生效——注入的 options.model 是否原样透传给 createDeepAgent。为避免触真实
// DeepSeek / SQLite / Electron，且不依赖 Node 24 上不稳定的 mock.module，抽出三个
// 最小可注入 seam：
//   1. deepAgentFactory：默认 = 真实 createDeepAgent；测试注入 recording noop。
//   2. dbContext：默认 = 真实 getDb()；测试注入 recording mock db（prepare/run/get
//      全走桩），避免函数体顶部的 INSERT INTO agent_tasks 触真实 SQLite。
//   3. checkpointerOverride：默认 = undefined（走真实 getCheckpointer()）；测试注入
//      任意 opaque 值，避免 getCheckpointer → getDb → Electron getApp 抛错。
// 其余依赖（heartbeat / 子 agent 工厂 / 事件中间件）在测试场景下会被注入的 fake
// factory 短路（createDeepAgent 返回 noop agent，streamEvents 立即结束，不进真实
// 工具/LLM 调用），故无需单独 seam。

/**
 * deepagents 工厂的可注入形态。与 `deepagents.createDeepAgent` 同形，但 model/tools
 * 等字段放宽为 unknown——测试只断言 model 引用透传，不关心其余结构。
 */
export type DeepAgentFactory = (params: {
  name?: string;
  model?: unknown;
  tools?: unknown;
  systemPrompt?: unknown;
  checkpointer?: unknown;
  subagents?: unknown;
  middleware?: unknown;
  contextSchema?: unknown;
  /**
   * #165/T4: deepagents 工具排除名单——传给 `createDeepAgent({excludedTools})`。
   * 测试断言引用相等性时通过此 seam 录制。生产代码传入 7 个文件系统工具名，
   * 让 CEO 工具集瘦身（工作记忆是 SQLite 不是文件，文件工具冗余）。
   */
  excludedTools?: unknown;
}) => DeepAgent;

/**
 * DB 句柄的可注入形态——等价于 better-sqlite3 的 Database（`ReturnType<typeof getDb>`）。
 * 用 alias 透传真实类型而非自造最小结构：runDeepAgentTask 内部把 db 透传给
 * startHeartbeat / maybeTriggerSummary 等，这些签名要的是完整 Database；保持类型
 * 一致让测试注入的 mock 也走同一签名（测试用 `as unknown as DeepAgentDbContext` 桩）。
 */
export type DeepAgentDbContext = ReturnType<typeof getDb>;

// 默认指向真实工厂；测试通过 __setDeepAgentFactory 替换。
let deepAgentFactory: DeepAgentFactory = (params) => createDeepAgent(params as Parameters<typeof createDeepAgent>[0]);
// 默认指向真实 getDb；测试通过 __setDeepAgentDbContext 替换。
let dbContext: DeepAgentDbContext | undefined;
// 默认 undefined（走真实 getCheckpointer）；测试通过 __setCheckpointerOverride 注入。
let checkpointerOverride: unknown;

/** 返回当前生效的 DB 句柄——注入则用注入值，否则用真实 getDb()。 */
function getDbContext(): DeepAgentDbContext {
  return dbContext ?? getDb();
}

/** 返回当前生效的 checkpointer——注入则用注入值，否则用真实 getCheckpointer()。 */
function resolveCheckpointer(): unknown {
  return checkpointerOverride ?? getCheckpointer();
}

/**
 * 【仅测试用】注入 fake deepagents 工厂，验证 options.model 是否透传。
 * 调用后在 afterEach 调 `__resetDeepAgentSeam` 恢复真实工厂。
 */
export function __setDeepAgentFactory(factory: DeepAgentFactory): void {
  deepAgentFactory = factory;
}

/**
 * 【仅测试用】注入 fake DB 句柄，避免 runDeepAgentTask 顶部 INSERT 触真实 SQLite。
 * 传 undefined 恢复真实 getDb() 路径。
 */
export function __setDeepAgentDbContext(db: DeepAgentDbContext | undefined): void {
  dbContext = db;
}

/**
 * 【仅测试用】注入 opaque checkpointer 值，避免 getCheckpointer() → getDb() →
 * Electron getApp() 在无 Electron 环境下抛错。传 undefined 恢复真实 getCheckpointer。
 */
export function __setCheckpointerOverride(cp: unknown): void {
  checkpointerOverride = cp;
}

/**
 * 【仅测试用】恢复 deepAgentFactory / dbContext / checkpointerOverride 至生产默认。
 * 每个 test run 的 afterEach 调用以避免跨用例泄漏。
 */
export function __resetDeepAgentSeam(): void {
  deepAgentFactory = (params) => createDeepAgent(params as Parameters<typeof createDeepAgent>[0]);
  dbContext = undefined;
  checkpointerOverride = undefined;
}

export interface RunDeepAgentTaskOptions {
  projectId?: number;
  sessionId?: number;
  title?: string;
  /**
   * #77: resume 时传入的值，恢复被中断的 graph 执行。
   * 不传时 graph 从当前 checkpoint 继续（可能 re-trigger interrupt）。
   */
  resumeValue?: unknown;
  /**
   * #79: BrowserWindow 引用，用于在 GraphInterrupt 时实时推送
   * agentTask:interrupt-pending 事件到 Renderer。
   */
  mainWindow?: BrowserWindow | null;
  /**
   * #88: 若已预先创建 task 记录（fire-and-forget 模式），传入已有 taskId，
   * 跳过 insertTask。未传时 runtime 自行创建。
   */
  taskId?: number;
  /**
   * #91: 文件附件列表（从 Renderer 端 ChatInput FileReader 读取后，
   * 经 IPC 透传至此），用于构造 multipart HumanMessage。
   */
  files?: Array<{name: string; type: string; bytes: number; content?: string}>;
  /**
   * #161/T0: CEO runtime model 注入 seam（pure prefactoring）。
   * 不传时用默认 createAgentModel()（DeepSeek），传入时 CEO 用注入的 model
   * 创建 deepagents agent——供 T2（stream 重写）/ T4（架构重构）测试注入 mock model，
   * 不依赖真实 DeepSeek API。业务调用方（handlers.ts）不传此参数。
   */
  model?: ChatOpenAI;
}

/**
 * CEO system prompt 现通过 #163/T3 的 lazy singleton `getCeoSystemPrompt()` 获取
 * （实现见 ./ceoPromptCache.ts）。原 loadCeoSystemPrompt 每次调用都 readFileSync
 * +拼接 31KB，已替换为模块级缓存——首次调用读盘+拼接，后续直接返回缓存值。
 * DISABLE_PROMPT_CACHE=true 时绕过缓存（dev 热加载）。
 *
 * soul.md / rule.md / CEO AGENT.md 内容未变；缓存纯性能优化，行为对调用方透明。
 */

/**
 * #144/T2-c：只读扫项目的未完成 task，注入 CEO context。实现在 ./pendingTasksContext.ts
 * （独立模块便于单测；本文件顶层 import 了 electron/deepagents，测试不便加载）。
 */

/**
 * CEO DeepAgent 入口（#75 底座 + #76 真实模型 + #77 SqliteSaver + #78 SubAgents + #79 HITL）。
 *
 * 当前阶段：
 *   - model：createAgentModel() → ChatOpenAI（DeepSeek API）
 *   - systemPrompt：soul + rule + CEO AGENT.md body
 *   - tools：8 个 CEO 直接工具（只读查询 + project_create），#165/T4 起不再含 intent_router
 *   - subagents：KnowledgeAgent（#78）+ 后续更多（#80+）
 *   - checkpointer：SqliteSaver（#77，checkpoint 落 nai-agent.db）
 *   - interrupt：捕获 GraphInterrupt，存 interrupt_data_json，实时推送 Renderer 审批卡片
 *
 * 仍写入 agent_tasks 表以保持与 Renderer 的契约兼容。
 *
 * #185 / Phase B5：原「聊天框 article 意图已改走 pipeline:run」语义已退役
 * （pipeline:run IPC + executeArticlePipeline 全部删除）。当前所有 chat 消息
 * （含 article 意图）统一走本函数 → CEO runtime → deepagents 原生 task 工具
 * + subagent description 自主调度。Phase D 评估是否完全退役或改造为轻量 chat 路径。
 */
export async function runDeepAgentTask(
  userGoal: string,
  options: RunDeepAgentTaskOptions = {},
): Promise<AgentTask> {
  // #161/T0: dbContext seam——默认走真实 getDb()，测试注入 recording mock。
  const db = getDbContext();

  const isResume = options.resumeValue !== undefined;

  // 1. 创建任务记录（保持与旧 runtime 的契约兼容）
  //    #88: 若调用方已预先创建 task（fire-and-forget 模式），直接复用 taskId
  let taskId: number;
  if (options.taskId !== undefined) {
    taskId = options.taskId;
  } else {
    const insertTask = db.prepare(
      `INSERT INTO agent_tasks (
         session_id, project_id, title, user_goal, status,
         current_objective, last_action, risk_level,
         failure_count, loop_count, max_loop_count,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'running', ?, ?, 'low', 0, 0, 12, datetime('now'), datetime('now'))`,
    );

    const taskResult = insertTask.run(
      options.sessionId ?? null,
      options.projectId ?? null,
      options.title ?? userGoal.slice(0, 80),
      userGoal,
      'CEO 分析用户意图',
      null,
    );
    taskId = Number(taskResult.lastInsertRowid);
  }

  // #94: threadId 从 taskId 派生（唯一标识每个任务），Checkpointer 仅用于 HITL 中断恢复
  const threadId = `task-${taskId}`;

  // #124/T4: heartbeat——reaper stuck 判定信号。stream 循环期间定期 touch。
  // finally 清 interval，杜绝 phantom。
  // #161/T0: 显式传 db（来自 getDbContext seam）——避免 heartbeat 内部直接调
  // getDb() 绕过测试注入的 mock。
  const stopHeartbeat = startHeartbeat(taskId, {db});

  try {
    console.log(`[geoAgentDeepAgentRuntime] task ${taskId} starting (resume=${isResume}, thread=${threadId})`);
    // 2. 真实模型（#76 切换：DeepSeek via ChatOpenAI）
    //    #161/T0: model 注入 seam——options.model 优先（测试用 mock），
    //    否则回退默认 createAgentModel()。业务调用方不传 model，行为不变。
    const model = options.model ?? createAgentModel();
    console.log(`[geoAgentDeepAgentRuntime] task ${taskId} model created`);

    // 3. 构建 CEO system prompt
    //    #163/T3: getCeoSystemPrompt 是 lazy singleton——首次读盘+拼接，后续命中缓存。
    //    DISABLE_PROMPT_CACHE=true 时绕过缓存（dev 热加载 AGENT.md 后即时生效）。
    const systemPrompt = getCeoSystemPrompt();
    console.log(`[geoAgentDeepAgentRuntime] task ${taskId} system prompt loaded (${systemPrompt.length} chars)`);

    // 4. 组装 CEO 工具集（只读查询 + project_create，通过 task 工具派发子 agent）
    //    #165/T4: intentRouterTool 已移除——拥抱 deepagents 原生意图识别
    //    （task 工具 + subagent description + LLM 自主调度）。
    const tools: any[] = [
      createAnswerUserTool(model),
      createProjectListTool(),
      createProjectCreateTool(),
      projectDetailTool,
      factListTool,
      articleListTool,
      knowledgeListTool,
      taskHistoryTool,
    ];

    // 仅在已选择项目时注入 kb_search（需要 projectId 的向量检索）
    if (options.projectId) {
      tools.push(createKbSearchTool());
    }

    // 5. 子 agent 列表（#78+ #80+ #82+ #83+ #84+ #85 逐步接入）
    //    #185 / Phase B5：ContentAgent 已退役——文章生成职责流向 v2 的
    //    article_writer subagent（ADR-0002 约束 ② SKILL.md default path）。
    //    #198 / Phase C5：ReviewAgent 已退役——审核链职责流向 v2 的
    //    claim_extractor / claim_reviewer / geo_reviewer 三个 subagent
    //    （C1-C4 已全切到 v2，apply_review_decision HITL 两阶段状态机接线完毕）。
    //    v1 runtime 在无 review-agent subagent 下降级运行（用户审核走老 IPC
    //    路径 / draft:review）——Phase D 全清前的并存期可接受状态。
    //    v1 runtime 下文章生成由 commit_article CEO 直调 HITL tool 承担
    //    （HITL 全在工具层，T2 D1）。taskId 通过 PublishAgent 闭包注入。
    const subagents = [
      createKnowledgeAgent(),
      createFactAgent(),
      // #125/T5-impl: PublishAgent —— 发布计划（HITL）+ 执行发布（写 4 列 + fire-and-forget visibility）
      createPublishAgent(taskId),
      // 后续：GeneralPurposeAgent
    ];

    // 6. 创建 CEO DeepAgent
    //    #77：接入 SqliteSaver；#78：接入 SubAgents
    //    #81：接入 IPC 事件流中间件 + contextSchema
    const eventMiddleware = createCeoEventMiddleware({
      taskId,
      mainWindow: options.mainWindow ?? null,
    });

    // #161/T0: deepAgentFactory seam——默认走真实 createDeepAgent，测试注入
    // recording fake 验证 model 透传。其余参数（tools/subagents/checkpointer/
    // middleware）在测试场景下因 fake factory 短路而不会被消费。
    //
    // #165/T4: excludedTools 排除 deepagents 默认注入的 7 个文件系统工具
    // （ls/read_file/write_file/edit_file/glob/grep/execute）。本项目工作记忆
    // 是 SQLite 不是文件，文件工具对 CEO 是冗余。task + write_todos + 子 agent
    // description 自主调度仍可用（write_todos 不在排除名单内）。
    const agent: DeepAgent = deepAgentFactory({
      name: 'ceo-agent',
      model,
      tools,
      systemPrompt,
      checkpointer: resolveCheckpointer(),
      subagents,
      middleware: [eventMiddleware],
      contextSchema: z.object({
        taskId: z.number(),
        projectId: z.number().optional(),
      }),
      excludedTools: [
        'ls',
        'read_file',
        'write_file',
        'edit_file',
        'glob',
        'grep',
        'execute',
      ],
    });

    // 7. 流式执行（#88: streamEvents v3 + #164/T2: 真 token 流式）
    //    - run.messages 逐条产出 ChatModelStreamHandle（每条 AI 消息生命周期）
    //    - 对每条消息直接 `for await (const ev of msg)` 消费 ChatModelStreamEvent，
    //      仅 content-block-delta + delta.type === 'text-delta' 立即 emit
    //    - reasoning-delta / tool_call blocks / usage 等不 emit（推理与 tool 参数不泄漏到主回复）
    //    - 不再 await msg.output 整体等待——首字延迟从"整条消息"降到"第一个 text token"
    //    - middleware wrapToolCall emit subagent_dispatched/aggregating
    //      （#165/T4：原 plan_created 由 intent_router 触发，已随路由簇删除而废弃）
    //    - completed 事件由第 13 步统一 emit（携带事后提取的 finalReply + thinkingTexts）
    //
    //    #88: contextSchema 校验需要 config.context（非 configurable），
    //    传入 taskId + projectId 供 middleware / 子 agent 读取。
    //
    //    #94: 注入会话历史上下文（SlidingWindowStrategy 裁剪后前缀到 user message）
    //    #96: SummaryWindowStrategy — 先注入 episodic memory 摘要，再拼滑动窗口历史
    //
    //    #164/T2 trade-off（AC#3 严格解读）：event 级过滤而非消息级——这是 issue "What
    //    to build" 明确选择的设计（"通过 event type 过滤实现，不再需要 await msg.output
    //    整体等待"）。DeepSeek 在 tool_call 消息里把推理放 reasoning 块、tool 参数放
    //    block-delta，主文本块不夹带 text-delta，故零泄漏。理论上若某 provider 在
    //    tool_call 消息里夹带主文本 text-delta，那些会被 emit（不严格满足 AC#3 字面）；
    //    重新引入消息级缓冲会恢复首字延迟，与本 issue 目标冲突，留作后续权衡。
    //
    //    API note：issue "What to build" 用 v2 命名（on_chat_model_stream）描述 event
    //    过滤；实现走 v3 ergonomic API（run.messages → ChatModelStreamHandle →
    //    ChatModelStreamEvent），等价但更直接——不经 v2 事件名间接寻址。

    const memoryPreamble = getMemoryPreamble(options.sessionId, db);
    const history = assembleConversationContext(options.sessionId, userGoal, db);
    const historyPrefix = history.length > 0
      ? `<conversation_history>\n${history.map((m) => `${m.role}: ${m.content}`).join('\n')}\n</conversation_history>\n\n`
      : '';
    // #144/T2-c：只读扫项目未完成 task 注入 CEO context（让 agent "知道"有未完成任务，
    // 不自动恢复——恢复归 T4）。preamble 永远在 historyPrefix 之前（最高优先级上下文）。
    const pendingTasksPreamble = buildPendingTasksPreamble(options.projectId, db);
    const preambleText = pendingTasksPreamble + memoryPreamble + historyPrefix;

    // #91 fix: buildHumanContent 有文件时返回 content block 数组（含图片 image_url），
    // 无文件时返回纯字符串。必须区分处理——不能对数组用 + 拼接，
    // 否则数组被 toString() 转成 "[object Object],..."，文件内容全部丢失。
    const built = buildHumanContent(userGoal, options.files);
    const humanContent: string | HumanContentBlock[] = Array.isArray(built)
      ? (preambleText ? [{type: 'text', text: preambleText}, ...built] : built)
      : preambleText + built;
    if (process.env.NODE_ENV !== 'production') {
      const filesInfo = options.files?.length
        ? `${options.files.length} 个文件`
        : '无文件';
      if (Array.isArray(humanContent)) {
        const textBlock = humanContent.find((b) => b.type === 'text');
        console.log(`[geoAgentDeepAgentRuntime] task ${taskId} HumanMessage 构造完成: ${filesInfo}, ${humanContent.length} 个 content block, 文本块长度=${textBlock?.text.length ?? 0} 字符, 前 200 字: ${textBlock?.text.slice(0, 200) ?? ''}`);
      } else {
        console.log(`[geoAgentDeepAgentRuntime] task ${taskId} HumanMessage 构造完成: ${filesInfo}, 总长度=${humanContent.length} 字符, 前 200 字: ${humanContent.slice(0, 200)}`);
      }
    }

    const streamConfig = {
      configurable: {thread_id: threadId},
      context: {taskId, projectId: options.projectId},
      version: 'v3' as const,
    };
    const streamInput = isResume
      ? new Command({resume: options.resumeValue})
      : {messages: [new HumanMessage(humanContent)]};

    /** #88: 安全推送 reply_delta 到 Renderer */
    const emitDelta = (delta: string) => {
      if (!delta || !options.mainWindow || options.mainWindow.isDestroyed()) return;
      try {
        options.mainWindow.webContents.send('agentTask:event', {
          taskId,
          type: 'reply_delta',
          timestamp: new Date().toISOString(),
          data: {delta},
        });
      } catch {
        // 窗口可能正在销毁中，静默忽略
      }
    };

    console.log(`[geoAgentDeepAgentRuntime] task ${taskId} calling streamEvents v3...`);
    const run = await agent.streamEvents(streamInput, streamConfig);
    console.log(`[geoAgentDeepAgentRuntime] task ${taskId} streamEvents returned, iterating messages...`);

    // 消费流：逐条 AI 消息，直接遍历 ChatModelStreamEvent。
    // #164/T2: 不再 await msg.output 整体等待——按 event type 即时过滤：
    //   - content-block-delta + delta.type === 'text-delta' → 立即 emit（真 token 流式）
    //   - 其余（reasoning-delta / block-delta(tool 参数) / usage / block-start|finish / …）→ 不 emit
    // tool_call 消息在 DeepSeek 下不产生 text-delta event（推理走 reasoning 块、
    // tool 参数走 block-delta），故天然零泄漏到主回复。
    let msgCount = 0;
    for await (const msg of run.messages) {
      msgCount++;
      let tokenCount = 0;
      for await (const ev of msg as AsyncIterable<ChatModelStreamEvent>) {
        if (ev.event === 'content-block-delta' && ev.delta.type === 'text-delta') {
          emitDelta(ev.delta.text);
          tokenCount++;
        }
      }
      console.log(`[geoAgentDeepAgentRuntime] task ${taskId} message #${msgCount} streamed ${tokenCount} text tokens`);
    }
    console.log(`[geoAgentDeepAgentRuntime] task ${taskId} stream loop done (${msgCount} messages)`);

    // 流结束，取最终 state
    console.log(`[geoAgentDeepAgentRuntime] task ${taskId} awaiting run.output...`);
    const result = await run.output;
    console.log(`[geoAgentDeepAgentRuntime] task ${taskId} run.output resolved, ${result.messages?.length ?? 0} messages in final state`);

    // 8. 提取回复文本（#88: 分离最终回复与中间推理，取最后一条无 tool_calls 的 AIMessage）
    //    #fix: 同时收集 thinkingTexts，供 completed 事件携带——middleware 的 afterAgent
    //    在 fallback summary 之前触发，其 finalReply/thinkingTexts 可能不完整/为空，
    //    因此改由 runtime 在最终回复确定后统一 emit completed（见第 12 步）。
    let replyText = '';
    const thinkingTexts: string[] = [];
    const msgs = result.messages ?? [];
    let finalReplyIndex = -1;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const msg = msgs[i];
      const msgType = (msg as Record<string, unknown>).type as string | undefined;
      if (msgType === 'ai') {
        const rawToolCalls = (msg as Record<string, unknown>).tool_calls;
        const hasToolCalls = Array.isArray(rawToolCalls) && rawToolCalls.length > 0;
        if (!hasToolCalls) {
          finalReplyIndex = i;
          break;
        }
      }
    }
    if (finalReplyIndex >= 0) {
      // 收集 finalReply 之前的 AIMessage content 作为 thinkingTexts
      for (let i = 0; i < finalReplyIndex; i++) {
        const msg = msgs[i] as Record<string, unknown>;
        if (msg.type === 'ai') {
          const textContent = extractTextContent(msg.content);
          const reasoningContent = extractReasoningContent(msg.content);
          if (textContent) thinkingTexts.push(textContent);
          if (reasoningContent) thinkingTexts.push(reasoningContent);
        }
      }
      const finalMsg = msgs[finalReplyIndex] as Record<string, unknown>;
      const rawReply = extractTextContent(finalMsg.content);
      const finalReasoning = extractReasoningContent(finalMsg.content);
      if (finalReasoning) thinkingTexts.push(finalReasoning);
      const separated = separateThinkingFromReply(rawReply);
      replyText = separated.reply;
      if (separated.thinking.length > 0) thinkingTexts.push(...separated.thinking);
    } else if (msgs.length > 0) {
      const lastMsg = msgs[msgs.length - 1] as Record<string, unknown>;
      const rawReply = extractTextContent(lastMsg.content);
      const finalReasoning = extractReasoningContent(lastMsg.content);
      if (finalReasoning) thinkingTexts.push(finalReasoning);
      const separated = separateThinkingFromReply(rawReply);
      replyText = separated.reply;
      if (separated.thinking.length > 0) thinkingTexts.push(...separated.thinking);
    }

    // #95: 空回复兜底 — agent 只做了 tool call 但没有最终文本回复时，
    // 用累积的 messages state 调用一次轻量 completion 生成可读总结。
    if (!replyText.trim()) {
      console.log(
        `[geoAgentDeepAgentRuntime] task ${taskId} replyText empty, generating fallback summary...`,
      );
      try {
        const msgsForSummary = msgs.slice(-20);
        const summaryPrompt = [
          {
            role: 'system' as const,
            content:
              '你是任务总结助手。根据以下 agent 执行记录，用中文生成一段简洁的任务完成总结。只需输出总结文本，不要加前缀或自我描述。',
          },
          {
            role: 'user' as const,
            content: `Agent 任务执行完毕，以下为执行日志。请总结任务完成情况：\n\n${JSON.stringify(
              msgsForSummary.map((m) => ({
                type: (m as Record<string, unknown>).type,
                content:
                  typeof (m as Record<string, unknown>).content === 'string'
                    ? String((m as Record<string, unknown>).content).slice(0, 500)
                    : '[non-text content]',
                hasToolCalls: Array.isArray(
                  (m as Record<string, unknown>).tool_calls,
                ),
              })),
              null,
              2,
            )}`,
          },
        ];
        const summaryResp = await model.invoke(summaryPrompt);
        // #147-finding / #151: 同 replyText 提取——DeepSeek thinking 模式下
        // summaryResp.content 是 blocks 数组，走 extractTextContent。
        replyText = extractTextContent(summaryResp.content).trim() || '任务已完成。';
        console.log(
          `[geoAgentDeepAgentRuntime] task ${taskId} fallback summary generated (${replyText.length} chars)`,
        );
      } catch (fallbackErr) {
        const fbMsg =
          fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
        console.error(
          `[geoAgentDeepAgentRuntime] task ${taskId} fallback summary FAILED:`,
          fbMsg,
        );
        db.prepare(
          `UPDATE agent_tasks SET status = 'failed', current_objective = ?, updated_at = datetime('now') WHERE id = ?`,
        ).run(`兜底回复生成失败：${fbMsg}`, taskId);

        // 推送 error 事件
        if (options.mainWindow && !options.mainWindow.isDestroyed()) {
          try {
            options.mainWindow.webContents.send('agentTask:event', {
              taskId,
              type: 'error',
              timestamp: new Date().toISOString(),
              data: {error: `空回复兜底失败：${fbMsg}`},
            });
          } catch {
            // 窗口销毁中，静默忽略
          }
        }
        throw fallbackErr;
      }
    }

    // 9. 写入 agent response artifact（保持兼容）
    db.prepare(
      `INSERT INTO agent_artifacts (
         task_id, project_id, artifact_type, title, content, status, created_at, updated_at
       ) VALUES (?, ?, 'agent_response', ?, ?, 'completed', datetime('now'), datetime('now'))`,
    ).run(taskId, options.projectId ?? null, 'Agent 回答', replyText);

    // 10. 写入 step 记录
    db.prepare(
      `INSERT INTO agent_task_steps (
         task_id, step_type, action_name, status,
         input_json, output_json, attempt_count, max_attempts,
         started_at, completed_at, created_at
       ) VALUES (?, 'plan', 'ceo_agent_invoke', 'completed', ?, ?, 1, 1, datetime('now'), datetime('now'), datetime('now'))`,
    ).run(taskId, JSON.stringify({userGoal}), JSON.stringify({reply: replyText.slice(0, 500)}));

    // 11. 如果有关联 session，写入 chat_messages
    if (options.sessionId) {
      db.prepare(
        `INSERT INTO chat_messages (session_id, project_id, role, content, created_at)
         VALUES (?, ?, 'assistant', ?, datetime('now'))`,
      ).run(options.sessionId, options.projectId ?? null, replyText);

      //     #96: 异步触发摘要生成（fire-and-forget，不阻塞 agent 回复）
      maybeTriggerSummary(options.sessionId, db, options.projectId, taskId);
    }

    // 12. 清除 interrupt 数据 + 更新任务为 completed
    db.prepare(
      `UPDATE agent_tasks SET status = 'completed',
       current_objective = 'CEO 已完成',
       last_action = 'ceo_agent_invoke',
       interrupt_data_json = NULL,
       completed_at = datetime('now'),
       updated_at = datetime('now') WHERE id = ?`,
    ).run(taskId);

    // 13. #fix: 统一由 runtime emit completed 事件（携带最终 replyText + thinkingTexts）。
    //    不依赖 middleware afterAgent——后者在 fallback summary 之前触发，
    //    纯 tool call 场景下 finalReply 为空，导致 Renderer 收到空回复后卸载组件、UI 空白。
    //    现在在 replyText（含 fallback）确定 + DB 落盘之后才发送，保证 Renderer 拿到完整回复。
    if (options.mainWindow && !options.mainWindow.isDestroyed()) {
      try {
        options.mainWindow.webContents.send('agentTask:event', {
          taskId,
          type: 'completed',
          timestamp: new Date().toISOString(),
          data: {
            finalReply: replyText,
            thinkingTexts: thinkingTexts.length > 0 ? thinkingTexts : undefined,
          },
        });
        console.log(
          `[geoAgentDeepAgentRuntime] task ${taskId} emitted completed event (${replyText.length} chars reply, ${thinkingTexts.length} thinking texts)`,
        );
      } catch {
        // 窗口销毁中，静默忽略
      }
    }
  } catch (error) {
    console.error(`[geoAgentDeepAgentRuntime] task ${taskId} CAUGHT ERROR:`, error);
    // #77 + #79 + #81: 检查是否为 GraphInterrupt（LangGraph 中断信号）
    if (isGraphInterrupt(error)) {
      const interrupts = (error as import('@langchain/langgraph').GraphInterrupt).interrupts;
      const interruptData = JSON.stringify(interrupts.map((i) => i.value));

      console.log(
        `[geoAgentDeepAgentRuntime] task ${taskId} interrupted (thread: ${threadId})`,
      );

      // #79/#182: 将中断信息写入 tool_approvals 审计表
      // #182/T3 §1.4 bug 1 修复：旧实现读 irValue.toolName（langchain 不 emit 此字段）
      // 导致 tool_call_id 列恒为 taskId、approval_type 恒为 'unknown'。改为读
      // actionRequests 数组（langchain 中间件产出的结构），每条写一行审计：
      //   - tool_call_id = actionRequest.id（langchain 生成的真实 tool_call_id）
      //   - approval_type = actionRequest.name（真实工具名）
      // 对齐 v2 ceoAgentV2.ts:332-345 的修复模式。
      for (const ir of interrupts) {
        const irValue = ir.value as
          | {actionRequests?: Array<{id?: string; name?: string}>}
          | undefined;
        const actionRequests = irValue?.actionRequests ?? [];
        for (const req of actionRequests) {
          try {
            db.prepare(
              `INSERT INTO tool_approvals (tool_call_id, requested_by, approval_type, status, requested_at)
               VALUES (?, 'agent', ?, 'requested', datetime('now'))`,
            ).run(req.id ?? `task-${taskId}-${Date.now()}`, req.name ?? 'unknown');
          } catch (auditErr) {
            console.warn('[geoAgentDeepAgentRuntime] failed to write tool_approvals audit:', auditErr);
          }
        }
      }

      db.prepare(
        `UPDATE agent_tasks SET status = 'waiting_user_input',
         current_objective = '等待用户审批以继续',
         last_action = 'graph_interrupted',
         interrupt_data_json = ?,
         updated_at = datetime('now') WHERE id = ?`,
      ).run(interruptData, taskId);

      db.prepare(
        `INSERT INTO agent_task_steps (
           task_id, step_type, action_name, status,
           input_json, output_json, attempt_count, max_attempts,
           started_at, completed_at, created_at
         ) VALUES (?, 'approval_request', 'graph_interrupted', 'pending', ?, ?, 1, 1, datetime('now'), datetime('now'), datetime('now'))`,
      ).run(taskId, JSON.stringify({userGoal}), JSON.stringify({interrupted: true, threadId}));

      // #81: 推送 unified interrupted 事件到 Renderer（替代旧的 agentTask:interrupt-pending）
      if (options.mainWindow && !options.mainWindow.isDestroyed()) {
        try {
          options.mainWindow.webContents.send('agentTask:event', {
            taskId,
            type: 'interrupted',
            timestamp: new Date().toISOString(),
            data: {interrupt: interrupts.map((i) => i.value)},
          });
          console.log(
            `[geoAgentDeepAgentRuntime] pushed interrupted event to renderer for task ${taskId}`,
          );
        } catch (pushErr) {
          console.warn('[geoAgentDeepAgentRuntime] failed to push interrupted event:', pushErr);
        }
      }
    } else {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[geoAgentDeepAgentRuntime] task ${taskId} failed:`, error);

      db.prepare(
        `UPDATE agent_tasks SET status = 'failed',
         current_objective = ?,
         interrupt_data_json = NULL,
         updated_at = datetime('now') WHERE id = ?`,
      ).run(`失败：${message}`, taskId);

      db.prepare(
        `INSERT INTO agent_task_steps (
           task_id, step_type, action_name, status,
           input_json, output_json, attempt_count, max_attempts,
           started_at, completed_at, created_at
         ) VALUES (?, 'plan', 'ceo_agent_invoke', 'failed', ?, ?, 1, 1, datetime('now'), datetime('now'), datetime('now'))`,
      ).run(taskId, JSON.stringify({userGoal}), JSON.stringify({error: message}));

      // #81: 推送 error 事件到 Renderer
      if (options.mainWindow && !options.mainWindow.isDestroyed()) {
        try {
          options.mainWindow.webContents.send('agentTask:event', {
            taskId,
            type: 'error',
            timestamp: new Date().toISOString(),
            data: {error: message},
          });
        } catch (pushErr) {
          console.warn('[geoAgentDeepAgentRuntime] failed to push error event:', pushErr);
        }
      }
    }
  } finally {
    // #124/T4: 无论成功/中断/失败，清 heartbeat——避免 phantom interval。
    stopHeartbeat();
  }

  return db.prepare('SELECT * FROM agent_tasks WHERE id = ?').get(taskId) as AgentTask;
}
