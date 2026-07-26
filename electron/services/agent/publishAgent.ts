/**
 * publishAgent.ts
 *
 * #125/T5-impl: PublishAgent 子 agent 工厂——CEO 第 5 个子 agent。
 *
 * 发布链路三处断点之一：PublishAgent 不存在（runtime 注释「后续」）。
 * 本模块对齐 knowledgeAgent.ts:107 形态 + contentAgent.ts:693 的 taskId 闭包注入
 * 范式（task:publish = 1:N，与 task:artifact 同构）。
 *
 * 持有 2 工具：
 * - publish_plan：制定发布计划（INSERT pending publish_records + 关联 task），
 *   interruptOn:{publish_plan:true} 走 HITL——参照 KnowledgeAgent interruptOn:
 *   {fact_extract:true} 同款 GraphInterrupt 机制。
 * - publish_execute：执行发布（调 transitionPublish('published') 写 4 列 +
 *   fire-and-forget runVisibilityCheck）。同步推进，不走 HITL。
 *
 * 真实外部推送（豆包/超级媒介/远端 CMS）留 seam 归 T7，本票只写 DB 列。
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

function loadPublishSystemPrompt(): string {
  const soulAndRule = loadSoulAndRule();
  const agentPath = join(process.cwd(), 'agents', 'publish', 'AGENT.md');
  const raw = readFileSync(agentPath, 'utf8');
  const body = stripFrontmatter(raw);
  return `${soulAndRule}\n\n${body}`;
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
  publishedUrl: z.string().url().describe('发布后的 URL（占位或真实回执）'),
  externalId: z.string().optional().describe('外部平台资源 ID（如有）'),
  actualPrice: z.number().nonnegative().optional().describe('实际成交价（如有）'),
});

/**
 * 执行体：执行发布（approve 之后）。调 service 层 executePublish（状态机推进
 * 'published' 写 4 列 + fire-and-forget 触发 visibility）。
 *
 * 真实外部推送留 seam 归 T7。本工具与 publish:execute IPC handler 共用 service
 * 层 entry，避免逻辑双写（#125 Q1/Q3 service seam）。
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
  executePublishService(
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
      description: `执行发布——approve 之后的新一步。将 publish_record 转 published（写 published_url/published_at/external_id/actual_price 4 列）并异步触发可见性检测。
入参 publishedUrl 必填（占位或真实回执）。返回 {"status":"success","data":{...}}。`,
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
  return {
    name: 'publish-agent',
    description:
      '发布与可见性检测子 agent。负责制定发布计划（创建 pending publish_records，需人工审批后执行）、执行发布（转 published + 异步触发豆包可见性检测）。当用户要求"发布计划""准备发布""publish"时使用此 agent。',
    systemPrompt: loadPublishSystemPrompt(),
    tools: [createPublishPlanTool(taskId), createPublishExecuteTool(taskId)],
    model: createAgentModel(),
    interruptOn: {
      publish_plan: true,
    },
  };
}
