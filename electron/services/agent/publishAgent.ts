/**
 * publishAgent.ts
 *
 * #125/T5-impl: PublishAgent 子 agent 工厂——CEO 第 5 个子 agent。
 *
 * 发布链路三处断点之一：PublishAgent 不存在（runtime 注释「后续」）。
 * 本模块对齐 knowledgeAgent.ts:107 形态 + 原 contentAgent.ts 的 taskId 闭包注入
 * 范式（task:publish = 1:N，与 task:artifact 同构）。
 *
 * #185 / Phase B5：contentAgent 已退役，本范式说明保留作历史参考。
 *
 * 持有 2 工具：
 * - publish_plan：制定发布计划（INSERT pending publish_records + 关联 task），
 *   interruptOn:{publish_plan:true} 走 HITL——参照 KnowledgeAgent interruptOn:
 *   {fact_extract:true} 同款 GraphInterrupt 机制。
 * - publish_execute：执行发布（调 service 层 executePublish，T7/#130 async +
 *   channel_type 分流：chaojimeijie 委托 publisher / legacy 写 4 列 + kickVisibility）。
 *   不走 HITL。
 *
 * T7/#130 已接通真实外部推送（超级媒介 publisher via publisherRegistry）。
 */

import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tool} from '@langchain/core/tools';
import type {StructuredTool} from '@langchain/core/tools';
import type {SubAgent} from 'deepagents';
import {z} from 'zod';
import {getDb} from '../../db/connection.ts';
import {loadSoulAndRule, stripFrontmatter} from '../../prompts/loader.ts';
import {createAgentModel} from './geoAgentModel.ts';
import {
  planPublish,
  executePublish as executePublishService,
  type PublishChannel,
} from '../publish/publishWorkflowService.ts';
// getDb 用于 executePublishPlan/executePublish 的 dbOverride ?? getDb() 测试 seam。

// ── System prompt ────────────────────────────────────────────────────────────────

// #163/T3: lazy singleton 缓存——首次 getPublishSystemPrompt() 读盘+拼接，
// 后续直接返回缓存值。DISABLE_PROMPT_CACHE=true 时绕过缓存（dev 热加载）。
let cachedPublishSystemPrompt: string | null = null;

function getPublishSystemPrompt(): string {
  if (process.env.DISABLE_PROMPT_CACHE === 'true') {
    return buildPublishSystemPrompt();
  }
  if (cachedPublishSystemPrompt === null) {
    cachedPublishSystemPrompt = buildPublishSystemPrompt();
  }
  return cachedPublishSystemPrompt;
}

function buildPublishSystemPrompt(): string {
  const soulAndRule = loadSoulAndRule();
  const agentPath = join(process.cwd(), 'agents', 'publish', 'AGENT.md');
  const raw = readFileSync(agentPath, 'utf8');
  const body = stripFrontmatter(raw);
  return `${soulAndRule}\n\n${body}`;
}

// ── #163/T3 非 taskId 部分缓存（Option A） ────────────────────────────────────
//
// PublishAgent 的 2 个工具（publish_plan / publish_execute）都闭包 taskId，所以
// 真正"非 taskId"的部分只有 systemPrompt 与 model（ChatOpenAI）。这两者缓存为
// singleton。工厂仍保持 (taskId) => SubAgent 签名，taskId 透传给两个工具的闭包。
//
// 选择 Option A（缓存非 taskId 部分）而非 Option B（按 taskId 缓存整个 agent）：
//   - taskId 无界增长（每 CEO 派发任务一个 id），按 taskId 缓存 Map 会泄漏内存；
//   - systemPrompt / model 属于进程级静态资源，缓存收益明确；
//   - 工具闭包 taskId 是必须的（task:publish = 1:N），无法缓存。

let cachedPublishModel: ReturnType<typeof createAgentModel> | null = null;
function getPublishModel(): ReturnType<typeof createAgentModel> {
  if (process.env.DISABLE_PROMPT_CACHE === 'true') {
    return createAgentModel();
  }
  if (cachedPublishModel === null) {
    cachedPublishModel = createAgentModel();
  }
  return cachedPublishModel;
}

// ── publish_plan tool ────────────────────────────────────────────────────────────

const publishPlanInputSchema = z.object({
  artifactId: z.number().int().positive().describe('待发布的文章 artifact ID'),
  projectId: z.number().int().positive().describe('项目 ID'),
  channels: z
    .array(
      z.object({
        name: z.string().min(1).describe('渠道名（如「锦江开锁排行榜」）'),
        platform: z.string().min(1).describe('平台（doubao/baidu/website 等）'),
        channelType: z.string().optional().describe('渠道类型'),
      }),
    )
    .min(1)
    .describe('目标渠道列表（1 条发布记录 = 1 个渠道；可一次发布到多渠道）'),
});

/**
 * 执行体：制定发布计划。调 service 层 planPublish（INSERT pending publish_records，
 * 每渠道 1 条）。
 *
 * @param taskId 闭包注入的 CEO 派发任务 id（task:publish = 1:N）。
 * @param dbOverride 测试注入 mock db。
 */
export async function executePublishPlan(
  input: z.output<typeof publishPlanInputSchema>,
  taskId: number,
  dbOverride?: ReturnType<typeof getDb>,
): Promise<string> {
  const db = dbOverride ?? getDb();
  const recordIds = planPublish(
    input.artifactId,
    input.projectId,
    input.channels as PublishChannel[],
    db,
  );
  return JSON.stringify({
    status: 'success',
    summary: `已创建 ${recordIds.length} 条 pending 发布记录（待人工审批）`,
    data: {taskId, artifactId: input.artifactId, publishRecordIds: recordIds},
  });
}

/** 创建 publish_plan LangChain 工具。taskId 闭包注入。 */
function createPublishPlanTool(taskId: number): StructuredTool {
  return tool(
    async (input) => executePublishPlan(input, taskId),
    {
      name: 'publish_plan',
      description: `制定发布计划——为指定文章 artifact 创建 pending 发布记录（每渠道 1 条），等待人工审批（HITL）。
前置条件：artifactId 必须存在。approve 后由 publish_execute 执行真实发布。
返回 {"status":"success","data":{"taskId":...,"artifactId":...,"publishRecordIds":[...]}}。`,
      schema: publishPlanInputSchema,
    },
  );
}

// ── publish_execute tool ─────────────────────────────────────────────────────────

const publishExecuteInputSchema = z.object({
  publishRecordId: z.number().int().positive().describe('待执行的发布记录 ID（来自 publish_plan 返回）'),
  publishedUrl: z
    .string()
    .url()
    .optional()
    .describe('发布后的 URL（占位或真实回执）。chaojimeijie 渠道由 publisher 产 URL，可不传；legacy 渠道必填'),
  externalId: z.string().optional().describe('外部平台资源 ID（如有）'),
  actualPrice: z.number().nonnegative().optional().describe('实际成交价（如有）'),
});

/**
 * 执行体：执行发布（approve 之后）。调 service 层 executePublish（T7/#130 async +
 * channel_type 分流）：
 *   - chaojimeijie 渠道：委托 publisher（pending→publishing，订单创建后等轮询转 published）
 *   - legacy 渠道（publishedUrl 必填）：transitionPublish('published') 写 4 列 + kickVisibility
 *
 * 本工具与 publish:execute IPC handler 共用 service 层 entry，避免逻辑双写（#125 Q1/Q3 service seam）。
 *
 * @param taskId 闭包注入的 CEO 派发任务 id。
 * @param dbOverride 测试注入 mock db。
 */
export async function executePublish(
  input: z.output<typeof publishExecuteInputSchema>,
  taskId: number,
  dbOverride?: ReturnType<typeof getDb>,
): Promise<string> {
  const db = dbOverride ?? getDb();
  await executePublishService(
    {
      publishRecordId: input.publishRecordId,
      publishedUrl: input.publishedUrl,
      externalId: input.externalId,
      actualPrice: input.actualPrice,
    },
    db,
  );
  return JSON.stringify({
    status: 'success',
    summary: `发布记录 ${input.publishRecordId} 已转 published（URL=${input.publishedUrl}），可见性检测已异步触发`,
    data: {taskId, ...input},
  });
}

/** 创建 publish_execute LangChain 工具。taskId 闭包注入。 */
function createPublishExecuteTool(taskId: number): StructuredTool {
  return tool(
    async (input) => executePublish(input, taskId),
    {
      name: 'publish_execute',
      description: `执行发布——approve 之后的新一步。按 channel_type 分流：
- chaojimeijie 渠道：委托 publisher 全权编排（OSS 预览 + 建订单 + pending→publishing），订单异步推进，等轮询命中 status=4 才转 published。
- legacy 渠道（doubao/website 等）：将 publish_record 转 published（写 published_url/published_at/external_id/actual_price 4 列）并异步触发可见性检测。
legacy 渠道入参 publishedUrl 必填；chaojimeijie 渠道可不传。返回 {"status":"success","data":{...}}。`,
      schema: publishExecuteInputSchema,
    },
  );
}

// ── Factory ──────────────────────────────────────────────────────────────────────

/**
 * 创建 PublishAgent SubAgent spec。
 *
 * 返回 DeepAgents SubAgent 配置，供 createDeepAgent({subagents: [...]}) 使用。
 * CEO 通过内置 task(subagent_type="publish-agent", description="...") 工具派发。
 *
 * Feature flags:
 * - interruptOn: { publish_plan: true } — HITL：publish_plan 执行前需用户审批
 *   （参照 KnowledgeAgent interruptOn:{fact_extract:true} 同款机制）
 * - publish_execute 同步推进，不走 HITL（published 是 DB 真相，visibility 是观测）
 */
export function createPublishAgent(taskId: number): SubAgent {
  // #163/T3: systemPrompt / model 走 singleton 缓存。
  // publish_plan / publish_execute 两个工具闭包 taskId，每次工厂调用新建。
  return {
    name: 'publish-agent',
    description:
      '发布与可见性检测子 agent。负责制定发布计划（创建 pending publish_records，需人工审批后执行）、执行发布（转 published + 异步触发豆包可见性检测）。当用户要求"发布计划""准备发布""publish"时使用此 agent。',
    systemPrompt: getPublishSystemPrompt(),
    tools: [createPublishPlanTool(taskId), createPublishExecuteTool(taskId)],
    model: getPublishModel(),
    interruptOn: {
      publish_plan: true,
    },
  };
}
