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
import type {ChatOpenAI} from '@langchain/openai';
import type {BrowserWindow} from 'electron';
import {getDb} from '../../../db/connection.ts';
import {getCheckpointer} from '../checkpointer.ts';
import {createAgentModel} from '../geoAgentModel.ts';
import {createCeoEventMiddleware} from '../ceoEventMiddleware.ts';
import type {AgentTask, InterruptDecisionV2} from '@/types/domain';

import {readProjectStateTool} from './tools/readProjectState.ts';
import {commitArticleTool} from './tools/commitArticle.ts';
import {updateWorkflowStateTool} from './tools/updateWorkflowState.ts';
import {articleWriter} from './subagents/articleWriter.ts';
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
 * commit_article 的 InterruptOnConfig。
 *
 * 骨架期只配 commit_article 一个 HITL tool。Phase B-D 补全 8 个：
 * commit_article / delete_article / review_fact / adopt_source /
 * apply_review_decision / execute_publish / select_question / add_planned_records。
 *
 * 字段（对齐 T3 §1.2 注 + langchain InterruptOnConfig spec）：
 *   - allowedDecisions: 'approve'/'reject' 通用；'edit' 允许改 articleType
 *   - description: 函数（args → string）渲染到 UI 审批卡片 header，让用户一眼看清审批内容
 *   - argsSchema: Zod 校验编辑后的 args（edit 决策时 UI 按 schema 生成编辑表单）
 *
 * #179/T4 code-review fix #4：补 description 字段（原遗漏，T3 §1.2 注 lines 60-61
 * 明确这是 UI 卡片渲染必需）。
 */
const HITL_MAP: Record<string, {
  allowedDecisions: Array<'approve' | 'reject' | 'edit'>;
  description: (args: Record<string, unknown>) => string;
}> = {
  commit_article: {
    allowedDecisions: ['approve', 'reject', 'edit'],
    description: (args) =>
      `为项目 ${args.projectId} 创建 ${args.articleType ?? '(未知类型)'} 文章${args.taskId ? `（taskId=${args.taskId}）` : ''}`,
  },
};

// ── CEO v2 system prompt（骨架简化版，Phase B 重写）───────────────────────────

const CEO_V2_PROMPT = `你是小鲸助手 CEO（v2 runtime），全链路编排者。

## 角色
你是唯一编排者。subagent（article-writer）是单动作无状态执行器，只返回结构化结果；
状态地图（write_todos + project_todos 表）写入权归你一人。

## 决策流程
1. **读状态地图**——每次对话开头先调 read_project_state({projectId}) 拿项目状态 + todos 锚点
2. **意图识别**——deepagents 原生 task 工具 + subagent description 自主调度
3. **派 subagent 或直调 tool**：
   - 写文章 → 派 article-writer task → 拿草稿 → 调 commit_article（⚡HITL）落盘
   - 跳过阶段 → 调 update_workflow_state({mode:'skipped'}) + write_todos 标 skipped
4. **拿结果写状态**——write_todos 标 done + HITL tool 落盘
5. **收整回答**——把 subagent 结构化结果翻译成自然语言回答用户

## 硬约束
- 状态地图写入权 CEO-only——subagent 不写 todos 不写库
- HITL 全在工具层——你不配 interruptOn，由 commit_article 等工具的 interruptOn Map 触发
- 不直调 subagent 内部 skill（article-writer 内部的 citation/structured 等通过派 subagent 间接用）
- 跳步用 update_workflow_state({mode:'skipped'}) + write_todos

## 状态地图管理（write_todos）
- todos 颗粒度到「项目阶段 × 文章级」（如「文章 #1 排行榜」一行）
- 段落级操作（「重写第 3 段」）不进 todos——靠 freehand tool
- 多 artifact 每篇一行 todo
- todosMirrorMiddleware 会在你调 commit_article 后注入 system message 提醒你标 done

骨架期（Phase A）：仅验证三层约束架构。Phase B 起接入完整 20 tool + 8 subagent。`;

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

  try {
    console.log(`[ceoAgentV2] task ${taskId} starting (project=${projectId}, thread=${threadId}, resume=${isResume})`);

    // 2. 模型 + prompt（复用 v1 seam）
    const model = options.model ?? createAgentModel();

    // 3. 工具集（骨架 3 个，Phase B 补全 20）
    const tools = [readProjectStateTool, commitArticleTool, updateWorkflowStateTool];

    // 4. subagents（骨架 1 个，Phase B 补全 8）
    const subagents = [articleWriter];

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

    // 骨架期：用 invoke 而非 streamEvents（简化——Phase B 切回 streamEvents v3 真 token 流式）。
    // invoke 返回最终 state，含 __interrupt__ 字段（若有 HITL 中断）或最终 messages。
    const result = (await agent.invoke(streamInput, streamConfig)) as {
      messages?: unknown[];
      __interrupt__?: Array<{value: unknown}>;
    };

    // 8. 分支：HITL 中断 vs 正常完成
    if (result.__interrupt__ && result.__interrupt__.length > 0) {
      const interrupts = result.__interrupt__;
      const interruptData = JSON.stringify(interrupts.map((i) => i.value));

      console.log(`[ceoAgentV2] task ${taskId} interrupted (thread: ${threadId})`);

      // 写 tool_approvals 审计（对齐 v1，但修 T3 §1.4 bug：tool_call_id 用 actionRequest.id）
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
    } else {
      // 正常完成——走 transitionTask（code-review fix #1：单一状态机入口）
      transitionTask(taskId, 'completed', {trigger: 'ceo_v2_completed'}, db);

      emitAgentTaskEvent(options.mainWindow, 'completed', taskId, {});
    }
  } catch (error) {
    if (isGraphInterrupt(error)) {
      // invoke 模式下 interrupt 通常走 __interrupt__ 字段而非 throw，但兼容 throw 路径。
      const interrupts = (error as import('@langchain/langgraph').GraphInterrupt).interrupts;
      const interruptData = JSON.stringify(interrupts.map((i) => i.value));
      console.log(`[ceoAgentV2] task ${taskId} interrupted via throw (thread: ${threadId})`);
      markTaskWaitingForInterrupt(taskId, interruptData, db);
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
