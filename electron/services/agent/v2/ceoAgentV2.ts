/**
 * ceoAgentV2.ts
 *
 * #179/T4 (ADR-0002): deepagents replatform CEO runtime 入口——walking skeleton。
 *
 * 与旧 `geoAgentDeepAgentRuntime.ts`（v1）并存。feature flag `GEO_AGENT_V2=true`
 * 时 `agentTask:run` handler 走本入口；默认 false 走 v1。Phase A 不接管真实流量，
 * 仅被测试调用验证三层约束架构成立。
 *
 * 用 deepagents 原生组件（不自造）：
 *   - `createDeepAgent`（默认栈含 TodoListMiddleware / SubAgentMiddleware /
 *     HumanInTheLoopMiddleware 等——customization.mdx §Default stack）
 *   - `interruptOn` Map（顶层配置，HITL 在工具层，T3 §1.1 修正 T2 Python 词汇）
 *   - `SubAgent` 字典（articleWriter，T2 §3）
 *   - `createMiddleware`（todosMirrorMiddleware 守卫层 + ceoEventMiddleware 事件流）
 *   - `Command({resume:{decisions}})`（langchain 原生 HITL resume shape，T3 §1.3）
 *
 * 三层约束落地：
 *   ① 状态地图锚点 — threadId='project-${projectId}' + Store todos + todosMirror 守卫
 *   ② SKILL.md default path — articleWriter subagent systemPrompt（Phase B 全量）
 *   ③ Zod 硬约束 — 3 个工具 Zod schema + 写库语义内部调状态机
 *
 * 骨架范围：
 *   - 3 tool（read_project_state / commit_article⚡ / update_workflow_state）
 *   - 1 subagent（article-writer）
 *   - 1 HITL tool（commit_article，allowedDecisions: approve/reject/edit）
 *   - project-scoped thread + HITL interrupt/resume 桥
 *   - 复用 v1 的 checkpointer / model seam / event middleware
 *
 * 见 docs/adr/0002-deepagents-replatform.md + docs/wayfinder/175/T4-resolution.md。
 */

import {z} from 'zod';
import {createDeepAgent} from 'deepagents';
import type {DeepAgent} from 'deepagents';
import {HumanMessage} from '@langchain/core/messages';
import {Command, isGraphInterrupt} from '@langchain/langgraph';
import type {Interrupt} from '@langchain/langgraph';
import type {ChatOpenAI} from '@langchain/openai';
import type {ChatModelStreamEvent} from '@langchain/core/language_models/event';
import type {BrowserWindow} from 'electron';
import {getDb} from '../../../db/connection.ts';
import {getCheckpointer} from '../checkpointer.ts';
import {createAgentModel} from '../geoAgentModel.ts';
import {createCeoEventMiddleware} from '../ceoEventMiddleware.ts';
import type {AgentTask, InterruptDecisionV2} from '@/types/domain';

import {CEO_TOOLS_V2} from './tools/ceoToolsV2.ts';
import {CEO_SUBAGENTS_V2} from './subagents/index.ts';
import {createTodosMirrorMiddleware} from './todosMirrorMiddleware.ts';
// #179/T4 code-review fix #1：task 状态写点统一走 transitionTask（AGENTS.md §T4 recovery
// 「taskStateManager.transitionTask 是 agent_tasks 状态机唯一入口」）。interrupt_data_json
// 是 transitionTask 不管的扩展列，单独 raw UPDATE。
import {transitionTask, safeTransitionTask} from '../taskStateManager.ts';

// ── Test seams（对齐 v1 的 #161/T0 模式）──────────────────────────────────────

/**
 * Factory 类型——宽松签名，接受 v2 需要的参数。
 *
 * #179/T4 code-review fix #5：移除 `excludedTools` 字段——createDeepAgent 顶层 type
 * 不接受它（v1 #165/T4 的「7 个文件系统工具排除」实际是通过 harness profile 配置，
 * 不是顶层参数；v1 用宽松 cast 让它「看起来」生效但运行时被 createDeepAgent 忽略，
 * 是 deadcode）。v2 不复制这个 deadcode——文件系统工具排除留 Phase B 通过
 * `harnessProfile` 正式配置（deepagents customization.mdx §Default stack #10）。
 * 骨架期 deepagents 默认栈的文件工具对 SQLite-backed agent 无害（不会被 LLM 调用）。
 */
type CeoAgentV2Factory = (params: {
  name?: string;
  model?: unknown;
  tools?: unknown;
  systemPrompt?: string;
  checkpointer?: unknown;
  subagents?: unknown;
  middleware?: unknown;
  interruptOn?: unknown;
  contextSchema?: unknown;
}) => DeepAgent;

/** 默认走真实 createDeepAgent；测试注入 fake factory 短路真实 graph 构造。 */
const realFactory: CeoAgentV2Factory = (params) => createDeepAgent(params as any);
let deepAgentFactory: CeoAgentV2Factory = realFactory;

/** 测试用：替换 deepAgentFactory。生产代码不调。 */
export function __setDeepAgentFactoryV2(fn: CeoAgentV2Factory): void {
  deepAgentFactory = fn;
}

/** 测试用：恢复默认 factory。 */
export function __resetDeepAgentSeamV2(): void {
  deepAgentFactory = realFactory;
}

// ── Options ───────────────────────────────────────────────────────────────────

export interface RunCeoAgentV2Options {
  /** 关联的项目 ID（必填——v2 强制 project-scoped thread）。 */
  projectId: number;
  /** 会话 ID（可选，写 chat_messages 关联）。 */
  sessionId?: number;
  /** 任务标题（不传用 userGoal 截断）。 */
  title?: string;
  /** 复用已建的 task 行（fire-and-forget 模式）。 */
  taskId?: number;
  /** HITL resume 值（langchain 原生 {decisions:[{type,...}]}）。 */
  resumeValue?: {decisions: InterruptDecisionV2[]};
  /** 推送事件流的窗口。 */
  mainWindow?: BrowserWindow | null;
  /** 测试用：注入 mock model（#161/T0 seam）。 */
  model?: ChatOpenAI;
}

// ── HITL Map（T3 §1.2 per-tool 全配 InterruptOnConfig）─────────────────────────

/**
 * 9 个 HITL tool 的 InterruptOnConfig。
 *
 * #183 / Phase B3：从骨架期 1 个（commit_article）扩到全 8 个，对齐 T3 §1.2 表。
 * #199 / Phase C 补丁：加 persist_claims（claim 落盘），扩到 9 个。
 * 字段（langchain InterruptOnConfig spec）：
 *   - allowedDecisions: 'approve'/'reject' 通用；'edit' 允许改 args（仅 commit_article
 *     与 select_question——用户可能改 articleType 或选少几条问题）
 *   - description: 函数 (toolCall) => string 渲染到 UI 审批卡片 header，让用户一眼看清
 *     审批内容（含真实 args 字段值如 projectId / articleType）。函数形式比静态字符串
 *     好——args 在调用时才确定，函数能动态拼装（修 code-review 标准 #2 误改的回归）
 *
 * 9 个 HITL tool：
 *   ① commit_article（⚡approve/reject/edit——edit 改 articleType / draft）
 *   ② delete_article（⚡approve/reject——软删不可恢复）
 *   ③ review_fact（⚡approve/reject——确认/拒绝事实）
 *   ④ adopt_source（⚡approve/reject——采纳/拒绝信源）
 *   ⑤ apply_review_decision（⚡approve/reject——写审核决策）
 *   ⑥ execute_publish（⚡approve/reject——执行发布）
 *   ⑦ select_question（⚡approve/reject/edit——edit 改 questionIds）
 *   ⑧ add_planned_records（⚡approve/reject——创建 publish_records）
 *   ⑨ persist_claims（⚡approve/reject——落 claim 到 article_claims，先删后插）
 *
 * #179/T4 code-review fix #4：每个 entry 必须有 description（UI 卡片渲染必需）。
 */
type ToolCallArgs = Record<string, unknown>;

const HITL_MAP: Record<string, {
  allowedDecisions: Array<'approve' | 'reject' | 'edit'>;
  description: (args: ToolCallArgs) => string;
}> = {
  commit_article: {
    allowedDecisions: ['approve', 'reject', 'edit'],
    description: (args) =>
      `为项目 ${args.projectId ?? '?'} 创建 ${args.articleType ?? '(未知类型)'} 文章${args.taskId ? `（taskId=${args.taskId}）` : ''}`,
  },
  delete_article: {
    allowedDecisions: ['approve', 'reject'],
    description: (args) => `软删文章 #${args.artifactId ?? '?'}（status→failed，不可恢复）`,
  },
  review_fact: {
    allowedDecisions: ['approve', 'reject'],
    description: (args) => `${args.decision === 'confirmed' ? '确认' : '拒绝'}事实 #${args.factId ?? '?'}`,
  },
  adopt_source: {
    allowedDecisions: ['approve', 'reject'],
    description: (args) => `${args.adopted ? '采纳' : '拒绝'}信源 #${args.sourceDecisionId ?? '?'}`,
  },
  apply_review_decision: {
    allowedDecisions: ['approve', 'reject'],
    // #197 两阶段语义：描述文案反映 stage（claim/geo）+ final（终审/阶段审核），
    // 让用户在审批卡片一眼看清本次决策写哪个 review_status 态。
    description: (args) =>
      args.final
        ? `终审文章 #${args.artifactId ?? '?'}（${args.stage ?? '?'}，${args.passed ? '通过→approved' : '拒绝→rejected'}）`
        : `${args.stage === 'geo' ? 'GEO' : '事实'}审核文章 #${args.artifactId ?? '?'}（${args.passed ? '通过' : '拒绝'}，写 ${args.stage === 'claim' ? (args.passed ? 'claim_reviewed' : 'claim_rejected') : args.passed ? 'geo_reviewed' : 'geo_rejected'}）`,
  },
  persist_claims: {
    allowedDecisions: ['approve', 'reject'],
    // #199 claim 落盘：描述文案反映 artifactId + claimCount + 先删后插语义，
    // 让用户在审批卡片一眼看清本次落多少条 claim + 是 idempotent 覆盖写。
    description: (args) => {
      const claims = (args.claims as unknown[] | undefined) ?? [];
      return `落盘 ${claims.length} 条 claim 到文章 #${args.artifactId ?? '?'}（先删后插 idempotent，写 article_claims + article_claim_sources）`;
    },
  },
  execute_publish: {
    allowedDecisions: ['approve', 'reject'],
    description: (args) => {
      const channels = (args.channels as Array<{name?: string}> | undefined) ?? [];
      return `执行发布：文章 #${args.artifactId ?? '?'} → ${channels.length} 个渠道（${channels.map((c) => c.name ?? '?').join(', ')}）`;
    },
  },
  select_question: {
    allowedDecisions: ['approve', 'reject', 'edit'],
    description: (args) => {
      const ids = (args.questionIds as number[] | undefined) ?? [];
      return `选中问题池：${ids.length} 条（IDs: ${ids.slice(0, 5).join(', ')}${ids.length > 5 ? '...' : ''}）`;
    },
  },
  add_planned_records: {
    allowedDecisions: ['approve', 'reject'],
    description: (args) => {
      const channels = (args.channels as Array<{name?: string}> | undefined) ?? [];
      return `创建 publish_records：文章 #${args.artifactId ?? '?'} → ${channels.length} 个渠道`;
    },
  },
};

/**
 * 【仅测试用】返回 HITL_MAP 的只读视图。
 *
 * HITL_MAP 是本模块内部常量（不直接导出），但 #199 结构契约测试需断言 persist_claims
 * 在 MAP 内、read_claims 不在。命名前缀 `__` 对齐项目惯例（__setDeepAgentFactoryV2 等）。
 * 返回 readonly 防止测试误改。
 */
export function __getHITLMap(): Readonly<Record<string, {
  allowedDecisions: ReadonlyArray<'approve' | 'reject' | 'edit'>;
  description: (args: ToolCallArgs) => string;
}>> {
  return HITL_MAP;
}

// ── CEO v2 system prompt（Phase B3：完整 20 tool + 8 subagent + 8 HITL）──────
//
// #183：Phase B3 把骨架期（Phase A）的"简化 prompt"换成贴近 agents/ceo/AGENT.md
// 的运行时 prompt。
//
// **关于 spec 中「`ceoPromptCache` 装载新 prompt」的说明（code-review spec (a).1）**：
// 现实约束是 ceoPromptCache.ts 是 v1/v2 共享的 lazy singleton，v1 runtime
// （geoAgentDeepAgentRuntime.ts）必须保持一行不动（acceptance #5），所以不能在
// ceoPromptCache 里切到 v2 AGENT.md 否则破坏 v1。正确路径是 Phase D 退役 v1 后
// 统一切换。Phase B3 阶段用本 inline CEO_V2_PROMPT 让 v2 CEO 能正确识别 8 subagent
// 意图——它与 agents/ceo/AGENT.md（人读契约文档）保持一致，是 ADR-0002 约束 ②
// SKILL.md default path 的运行时镜像。Phase D 删除本常量并切换 ceoPromptCache 装载
// 新 AGENT.md。

const CEO_V2_PROMPT = `你是小鲸助手 CEO（v2 runtime / ADR-0002），项目全链路唯一编排者。

## 角色
你是 **小鲸（XiaoJing）**。subagent 是单动作无状态执行器（只返回结构化结果）；
状态地图（write_todos + project_todos 表）写入权归你一人。

## 8 个 subagent（通过 task 工具派遣）
- **fact-extractor**——从企业资料抽取候选事实（Phase C 接通中，当前返回结构化错误）
- **question-generator**——基于已确认事实生成目标问题池（Phase C 接通中）
- **source-discoverer**——为选中问题发现权威信源（Phase C 接通中）
- **article-writer** ✅——按 articleType 起草全文（ranking/news/review/consultation）
- **claim-extractor** ✅——从文章解析 claim（确定性优先 + LLM 兜底，D4 调和方案）
- **claim-reviewer** ✅——审核 claim 准确性（geo-fact-checker + claim-source-mapping）
- **geo-reviewer** ✅——GEO 维度审核（8 维评分）+ 条件性优化（低分维度才触发 optimizer）
- **visibility-diagnoser**——可见性 4 维评分（Phase D 接通中）

## 20 个直调 tool（HITL tool 标 ⚡，调时自动 interrupt 等用户审批）
- 状态读取：read_project_state / read_facts / read_articles / read_knowledge
- 状态写入：upsert_brand_profile / create_project / apply_review_decision⚡ / update_workflow_state
- 事实/信源：review_fact⚡ / adopt_source⚡
- 问题池：select_question⚡
- 文章 freehand：commit_article⚡ / update_article / delete_article⚡ / rewrite_section
- 跨 artifact：transfer_title / swap_section
- 发布/可见性：execute_publish⚡ / add_planned_records⚡ / trigger_visibility_check

## 决策流程
1. **读状态地图**——每次对话开头先调 read_project_state({projectId}) 拿项目状态 + Store todos 锚点
2. **意图识别**——deepagents 原生 task 工具 + 8 subagent description 自主调度
3. **派 subagent 或直调 tool**：
   - 写文章 → task(subagent_type='article-writer', description="按 articleType=X 为项目 Y 起草全文")
     → 拿 ArticleDraft → 调 commit_article（⚡HITL）落盘
   - 抽取事实 → task(fact-extractor) → 拿 Fact[] → 调 review_fact（⚡HITL）让用户确认
   - 跳过阶段 → 调 update_workflow_state({mode:'skipped'}) + write_todos 标 skipped
4. **拿结果写状态**——write_todos 标 done + HITL tool 落盘（todosMirrorMiddleware 会注入提醒）
5. **收整回答**——把 subagent 结构化结果翻译成自然语言回答用户

## 硬约束
- **状态地图写入权 CEO-only**——subagent 不写 todos 不写库
- **HITL 全在工具层**——你不配 interruptOn，由 8 个 HITL tool 的顶层 Map 触发
- **不直调 subagent 内部 skill**——6 GEO 优化、citation、title-generation 等通过派 article-writer / geo-reviewer 间接用
- **跳步用 update_workflow_state({mode:'skipped'}) + write_todos**
- **articleType 必填无 fallback**——类型不明反问用户，不代猜、不用 brandConfig 兜底

## 状态地图管理（write_todos）
- todos 颗粒度到「项目阶段 × 文章级」（如「文章 #1 排行榜」一行）
- 段落级操作（「重写第 3 段」）不进 todos——靠 freehand tool（rewrite_section / update_article）
- 多 artifact 每篇一行 todo
- todosMirrorMiddleware 会在你调 commit_article 后注入 system message 提醒你标 done + 填 artifactId

## Phase C 边界
- article 链路 ✅ 全通：article-writer → commit_article HITL → DB → chat 流式
- 审核链路 ✅ 全通：串行 task(claim-extractor) → task(claim-reviewer) → task(geo-reviewer) → apply_review_decision（HITL）。一次审核产 1 次 HITL（apply_review_decision），三段 subagent 不产 HITL
- apply_review_decision 两阶段语义（#197）：final 不传时按 stage 写中间态（claim→claim_reviewed/claim_rejected；geo→geo_reviewed/geo_rejected）；final=true 进终态 approved/rejected（仅 geo_reviewed 可进 approved）
- 跳步审核：update_workflow_state({step:'review', mode:'skipped'}) + write_todos 标 skipped，不派审核 subagent
- 发布链路 execute_publish 部分接通（建 publish_records pending 行），完整 publisher Phase D 接通
- 可见性 visibility_diagnoser Phase D 接通——trigger_visibility_check 已可用（fire-and-forget）`;

// ── Helpers（提取自原 inline，消除 Duplicated Code smell）──────────────────────

/**
 * 把 task 标为 waiting_user_input（HITL 中断）+ 写 interrupt_data_json。
 *
 * 状态变更走 `transitionTask`（单一状态机入口，AGENTS.md §T4 recovery 不变量）；
 * `interrupt_data_json` 是 transitionTask 不管的扩展列，单独 raw UPDATE。
 * 同一逻辑在 invoke-返回-__interrupt__ 与 catch-throw 两处复用，提取成 helper。
 */
function markTaskWaitingForInterrupt(
  taskId: number,
  interruptData: string,
  db: ReturnType<typeof getDb>,
): void {
  safeTransitionTask(
    taskId,
    'waiting_user_input',
    {
      trigger: 'graph_interrupted',
      currentObjective: '等待用户审批以继续',
      lastAction: 'graph_interrupted',
    },
    db,
  );
  // safeTransition 用 try/catch 吞错——若它因任何原因没写成 waiting_user_input，
  // 这里的 interrupt_data_json UPDATE 仍执行（两列独立）。Phase B 评估是否需要
  // 把 interrupt_data_json 也纳入 transitionTask 的事务（目前 v1 也是分离写）。
  db.prepare(
    `UPDATE agent_tasks SET interrupt_data_json = ?, updated_at = datetime('now') WHERE id = ?`,
  ).run(interruptData, taskId);
}

/** 安全推送 agentTask:event 到 Renderer（提取自原 inline，消除 Duplicated Code）。 */
function emitAgentTaskEvent(
  mainWindow: BrowserWindow | null | undefined,
  type: 'interrupted' | 'completed',
  taskId: number,
  data: Record<string, unknown>,
): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send('agentTask:event', {
      taskId,
      type,
      timestamp: new Date().toISOString(),
      data,
    });
  } catch {
    // 窗口销毁中，静默忽略
  }
}

// ── 主入口 ─────────────────────────────────────────────────────────────────────

/**
 * v2 CEO runtime 入口。
 *
 * @param userGoal 用户自然语言目标（chat 入口）或按钮编码的纯自然语言 userGoal（按钮入口，T3 §2.1）
 * @param options.projectId 必填——v2 强制 project-scoped thread
 */
export async function runCeoAgentV2Task(
  userGoal: string,
  options: RunCeoAgentV2Options,
): Promise<AgentTask> {
  const db = getDb();
  const isResume = options.resumeValue !== undefined;
  const projectId = options.projectId;

  // 1. 创建 / 复用 task 行（对齐 v1 契约）
  let taskId: number;
  if (options.taskId !== undefined) {
    taskId = options.taskId;
  } else {
    const result = db
      .prepare(
        `INSERT INTO agent_tasks (
           session_id, project_id, title, user_goal, status,
           current_objective, last_action, risk_level,
           failure_count, loop_count, max_loop_count, origin,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'running', ?, ?, 'low', 0, 0, 12, 'agent', datetime('now'), datetime('now'))`,
      )
      .run(
        options.sessionId ?? null,
        projectId,
        options.title ?? userGoal.slice(0, 80),
        userGoal,
        'CEO v2 分析用户意图',
        null,
      );
    taskId = Number(result.lastInsertRowid);
  }

  // #179/T4: threadId 迁移到 project-scoped（T1 §4 + T3 §1.5）。
  // 修 v1 的 `task-${taskId}`——多 task 共享 thread = 状态地图单一真相源。
  const threadId = `project-${projectId}`;

  /**
   * #189/T1: HITL 中断统一处理（streamEvents throw 路径 + __interrupt__ 字段路径共用）。
   * 写 tool_approvals 审计 + markTaskWaitingForInterrupt + 发 interrupted 事件。
   * 定义在 try 外：catch 块的 isGraphInterrupt 分支（streamEvents 模式下的主路径）也要复用。
   *
   * 参数类型用 langgraph Interrupt[]：兼容 run.output.__interrupt__（{value:unknown}[]）
   * 与 GraphInterrupt.interrupts（Interrupt[]，Interrupt 含 value 字段）两路径。
   */
  const handleInterrupt = (interrupts: ReadonlyArray<Interrupt>) => {
    const interruptData = JSON.stringify(interrupts.map((i) => i.value));
    console.log(`[ceoAgentV2] task ${taskId} interrupted (thread: ${threadId})`);

    // 写 tool_approvals 审计（T3 §1.4 bug fix：tool_call_id 用 actionRequest.id）
    for (const ir of interrupts) {
      const irValue = ir.value as {actionRequests?: Array<{id?: string; name?: string}>} | undefined;
      const actionRequests = irValue?.actionRequests ?? [];
      for (const req of actionRequests) {
        try {
          db.prepare(
            `INSERT INTO tool_approvals (tool_call_id, requested_by, approval_type, status, requested_at)
             VALUES (?, 'agent', ?, 'requested', datetime('now'))`,
          ).run(req.id ?? `task-${taskId}-${Date.now()}`, req.name ?? 'unknown');
        } catch (auditErr) {
          console.warn('[ceoAgentV2] failed to write tool_approvals audit:', auditErr);
        }
      }
    }

    markTaskWaitingForInterrupt(taskId, interruptData, db);
    emitAgentTaskEvent(options.mainWindow, 'interrupted', taskId, {
      interrupt: interrupts.map((i) => i.value),
    });
  };

  try {
    console.log(`[ceoAgentV2] task ${taskId} starting (project=${projectId}, thread=${threadId}, resume=${isResume})`);

    // 2. 模型 + prompt（复用 v1 seam）
    const model = options.model ?? createAgentModel();

    // 3. 工具集（Phase B3：20 个完整 tool——4 读取 + 4 写入 + 2 事实/信源 +
    //    1 问题池 + 4 文章 freehand + 2 跨 artifact + 3 发布/可见性）。
    //    readProjectStateTool / commitArticleTool / updateWorkflowStateTool 是
    //    CEO_TOOLS_V2 的子集（re-export 自 ceoToolsV2.ts），不重复加入。
    const tools = CEO_TOOLS_V2;

    // 4. subagents（Phase B3：8 个——article_writer 已就绪，其余 7 个 Phase C/D 接通）
    const subagents = CEO_SUBAGENTS_V2;

    // 5. middleware：事件流 + todosMirror 守卫层
    const eventMiddleware = createCeoEventMiddleware({
      taskId,
      mainWindow: options.mainWindow ?? null,
    });
    const todosMirrorMiddleware = createTodosMirrorMiddleware({projectId});

    // 6. 创建 CEO DeepAgent（顶层 interruptOn Map）
    // #179/T4 code-review fix #5：excludedTools 移除（deadcode——createDeepAgent 顶层
    // 不接受，v1 用 cast 假装生效但运行时被忽略）。文件系统工具排除留 Phase B 通过
    // harnessProfile 正式配置。骨架期默认栈的文件工具对 SQLite-backed agent 无害。
    const agent: DeepAgent = deepAgentFactory({
      name: 'ceo-v2',
      model,
      tools,
      systemPrompt: CEO_V2_PROMPT,
      checkpointer: getCheckpointer(),
      subagents,
      middleware: [eventMiddleware, todosMirrorMiddleware],
      interruptOn: HITL_MAP,
      contextSchema: z.object({
        taskId: z.number(),
        projectId: z.number(),
      }),
    });

    // 7. 执行（HITL resume 走 langchain 原生 Command({resume})）
    const streamConfig = {
      configurable: {thread_id: threadId},
      context: {taskId, projectId},
      version: 'v3' as const,
    };
    const streamInput = isResume
      ? new Command({resume: options.resumeValue})
      : {messages: [new HumanMessage(userGoal)]};

    // #189/T1: 切回 streamEvents v3（兑现 ceoAgentV2 原 Phase B 债）。
    // 对齐 v1 geoAgentDeepAgentRuntime.ts:434-474：流式消费 ChatModelStreamEvent，
    // 仅 content-block-delta + text-delta 立即 emit reply_delta（真 token 流式）。
    // reasoning-delta / tool-call arg deltas 不 emit（map #188 硬约束：纯前端重组现有事件）。
    // 流结束后从 run.output 取最终 state（含 __interrupt__ 或 messages），HITL/completed 分支不变。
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

    console.log(`[ceoAgentV2] task ${taskId} calling streamEvents v3...`);
    const run = await agent.streamEvents(streamInput, streamConfig);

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
      console.log(`[ceoAgentV2] task ${taskId} message #${msgCount} streamed ${tokenCount} text tokens`);
    }

    // 流结束，取最终 state（与 v1 同形：messages + __interrupt__）
    const result = (await run.output) as {
      messages?: unknown[];
      __interrupt__?: Array<{value: unknown}>;
    };

    // 8. 分支：HITL 中断 vs 正常完成
    // #189/T1: streamEvents 模式下 HITL 中断可能从 result.__interrupt__（invoke 风格残留）
    // 或 catch 块的 isGraphInterrupt throw 到达。两路径共用 handleInterrupt。
    if (result.__interrupt__ && result.__interrupt__.length > 0) {
      handleInterrupt(result.__interrupt__);
    } else {
      // 正常完成——走 transitionTask（code-review fix #1：单一状态机入口）
      transitionTask(taskId, 'completed', {trigger: 'ceo_v2_completed'}, db);

      emitAgentTaskEvent(options.mainWindow, 'completed', taskId, {});
    }
  } catch (error) {
    if (isGraphInterrupt(error)) {
      // #189/T1: streamEvents 模式下 interrupt 走 throw 路径（v1 geoAgentDeepAgentRuntime.ts:658 同款）。
      // invoke 时代这段是死代码（interrupt 走 __interrupt__ 字段），切 streamEvents 后成为主路径——
      // 复用 handleInterrupt 补齐 tool_approvals 审计 + interrupted 事件（否则前端审批卡片不出现）。
      const interrupts = (error as import('@langchain/langgraph').GraphInterrupt).interrupts;
      handleInterrupt(interrupts);
    } else {
      console.error(`[ceoAgentV2] task ${taskId} FAILED:`, error);
      // safeTransitionTask：catch 块里不能让状态机二次抛错掩盖原始 error。
      safeTransitionTask(
        taskId,
        'failed',
        {trigger: 'ceo_v2_error', lastAction: `error: ${(error as Error).message?.slice(0, 200) ?? 'unknown'}`},
        db,
      );
      throw error;
    }
  }

  // 9. 返回 task 行
  const taskRow = db
    .prepare(
      `SELECT id, session_id, project_id, title, user_goal, status, origin,
              current_objective, last_action, risk_level, failure_count, loop_count,
              max_loop_count, parent_task_id, interrupt_data_json,
              last_heartbeat_at, attempt_count, max_retry_count,
              created_at, updated_at, completed_at
       FROM agent_tasks WHERE id = ?`,
    )
    .get(taskId) as AgentTask;
  return taskRow;
}
