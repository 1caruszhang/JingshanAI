/**
 * hitlResume.ts
 *
 * #182/T3 §1.3: HITL resume 适配层——把项目本地 `{type, note?, editedArgs?}`
 * 翻译为 langchain 原生 `{type, message?, editedAction:{name, args}}`。
 *
 * 抽成独立模块（而非 inline 在 handlers.ts）是为了：
 *   1. 纯函数、无 Electron/DB 副作用，可直接单测（见 hitlResume.test.ts）
 *   2. v1/v2 runtime 共享同一适配逻辑（GEO_AGENT_V2 flag 切换时不需要重复实现）
 *   3. 解析 interrupt_data_json 的容错逻辑集中一处（parse 失败兜底 approve）
 *
 * 见 docs/wayfinder/175/T3-resolution.md §1.3 + §1.4。
 */

import type {InterruptDecisionV2} from '@/types/domain';

/**
 * decisions 入参的结构类型——同时兼容 `InterruptDecisionV2`（接口）与
 * `z.infer<typeof AgentTaskInterruptRespondSchema>['decisions']`（Zod 推断）。
 *
 * Zod v3 已知行为：`z.object` 内含 optional 兄弟属性时，会把所有属性（包括
 * `z.enum` required 的 `type`）推断为 optional。`type` 在运行时由 Zod 校验
 * 保证存在，但 TS 静态类型层面变 optional。此处 `type` 标 optional 以兼容
 * Zod inferred type；helper 内部缺省兜底 'approve'（防御性，理论上不会触发）。
 */
type DecisionInput = {
  type?: 'approve' | 'reject' | 'edit';
  note?: string;
  editedArgs?: Record<string, unknown>;
};

/**
 * langchain 中间件产出的 interrupt value 结构（HITLResponse）。
 * 每个 interrupt 的 value 含 actionRequests（要审批的工具调用）+ reviewConfigs
 * （UI 渲染用元数据，如 description）。
 */
export interface LangchainInterruptValue {
  actionRequests?: Array<{
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  }>;
  reviewConfigs?: Array<{
    description?: string;
    allowedDecisions?: Array<'approve' | 'reject' | 'edit'>;
  }>;
}

/**
 * langchain 原生 HITLResponse 的单条 Decision shape。
 * - approve: 直接放行
 * - reject: 拒绝（message 传给 agent 作为反馈）
 * - edit: 改参数后放行（editedAction 带 name + 替换的 args）
 */
export interface LangchainDecision {
  type: 'approve' | 'reject' | 'edit';
  message?: string;
  editedAction?: {name: string; args: Record<string, unknown>};
}

export interface LangchainResumeValue {
  decisions: LangchainDecision[];
}

/**
 * 安全解析 `agent_tasks.interrupt_data_json` 列的值，提取首个 interrupt 的
 * actionRequests + reviewConfigs。
 *
 * interrupt_data_json 的存储格式（由 runtime 写入）：
 *   `JSON.stringify(interrupts.map(i => i.value))`
 * 即一个数组，每个元素是一个 interrupt 的 value（{actionRequests, reviewConfigs}）。
 *
 * 多个 interrupt 串行的场景下，resume 只针对「最近一个未处理的 interrupt」——
 * 取数组最后一个元素（最新 push 的）。若数组只有一个元素（常见情况），就是它。
 *
 * 容错策略（T3 §1.3 + 任务 brief）：parse 失败 / 结构异常时返回 null，调用方
 * 据此兜底为「全部 approve」决策，避免阻塞用户。
 */
export function parseLastInterrupt(
  interruptDataJson: string | null | undefined,
): LangchainInterruptValue | null {
  if (!interruptDataJson) return null;
  try {
    const parsed = JSON.parse(interruptDataJson);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    // 取最后一个 interrupt（最近一次未处理的中断）。
    const last = parsed[parsed.length - 1];
    if (typeof last !== 'object' || last === null) return null;
    return last as LangchainInterruptValue;
  } catch {
    return null;
  }
}

/**
 * 把项目本地 decisions（`{type, note?, editedArgs?}`）翻译为 langchain 原生
 * resumeValue（`{decisions: [{type, message?, editedAction?}]}`）。
 *
 * 匹配语义：langchain 按 `decisions[i]` 顺序匹配 `actionRequests[i]`，所以
 * decisions 必须与 actionRequests 等长且顺序对齐（T3 §1.4 bug 4）。
 *
 * 对 edit 决策：editedAction.name 来自 actionRequests[i].name（用户不提供 name，
 * 只提供替换的 args）；editedAction.args 用 decision.editedArgs，缺省则回退原 args。
 *
 * 对 reject 决策：note → message（langchain 字段名）。
 *
 * @param decisions 项目本地 decisions（来自 UI / IPC）
 * @param lastInterrupt 从 interrupt_data_json 解析出的最近 interrupt（含 actionRequests）。
 *   null 时无法做 edit 翻译——兜底全部 approve。
 */
export function buildLangchainResumeValue(
  decisions: ReadonlyArray<DecisionInput>,
  lastInterrupt: LangchainInterruptValue | null,
): LangchainResumeValue {
  const actionRequests = lastInterrupt?.actionRequests ?? [];

  return {
    decisions: decisions.map((d, i) => {
      const dtype = d.type ?? 'approve'; // Zod v3 type widen 兜底（运行时必存在）
      if (dtype === 'edit') {
        const req = actionRequests[i] ?? {};
        const name = req.name ?? 'unknown';
        const args = d.editedArgs ?? req.args ?? {};
        return {type: 'edit' as const, editedAction: {name, args}};
      }
      if (dtype === 'reject') {
        return {type: 'reject' as const, message: d.note};
      }
      return {type: 'approve' as const};
    }),
  };
}

/**
 * 从 interrupt value 提取 `(tool_call_id, tool_name)` 对，用于更新 tool_approvals
 * 审计表（T3 §1.4 bug 1 修复——用真实 actionRequest.id 而非 taskId）。
 *
 * @returns 数组，每项 `{toolCallId, toolName}`。tool_call_id 缺失时回退
 *   `${taskId}-${i}`（对齐 ceoAgentV2.ts:340 的兜底模式）。
 */
export function extractActionRequestIds(
  interrupt: LangchainInterruptValue | null,
  taskId: number,
): Array<{toolCallId: string; toolName: string}> {
  const actionRequests = interrupt?.actionRequests ?? [];
  return actionRequests.map((req, i) => ({
    toolCallId: req.id ?? `task-${taskId}-${i}`,
    toolName: req.name ?? 'unknown',
  }));
}
