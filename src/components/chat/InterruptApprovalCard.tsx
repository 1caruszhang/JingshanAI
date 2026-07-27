'use client';

/**
 * InterruptApprovalCard.tsx
 *
 * #79/#182: HITL bridge — 渲染中断审批卡片，用户 approve/reject 后回传 IPC。
 *
 * 当 CEO 工具因 interruptOn 触发 LangGraph interrupt 时，主进程推送
 * agentTask:event (type='interrupted')，此组件渲染工具名、参数预览和
 * Approve/Reject 按钮。
 *
 * #182/T3 §1.4 bug 2 修复：parseInterruptValue 改读 `value.actionRequests[]`
 * （langchain 中间件产出的数组结构），每条 `{name, args, description?}`。
 * 旧实现读 `v.toolName ?? v.tool_name` 是错的——langchain 不 emit 这些字段。
 *
 * #182/T3 §1.4 bug 3 修复：emit `{type, note?, editedArgs?}` (InterruptDecisionV2)
 * 而非旧的 `{toolName, decision}`。
 *
 * #182/T3 §1.4 bug 4 修复：decisions 按 actionRequests 数组顺序收集，每条
 * actionRequest 对应一条 decision（不跳过）——langchain 按 `decisions[i]` ↔
 * `actionRequests[i]` 顺序匹配。
 *
 * UX 取舍（T3 §1.6）：本实现保留「全局 approve all / reject all」按钮——一次操作
 * 对所有 actionRequests 应用同一决策。多 actionRequest 场景下用户若想分别决策
 * （如第 1 条 approve、第 2 条 reject），需要 Phase B 扩展为 per-item 按钮组。
 * 当前选择「全局按钮」是因为：① 骨架期 commit_article 等场景恒为单 actionRequest；
 * ② 多 actionRequest 批量审批（如批量 review_fact）用户通常整体决策。per-item
 * 粒度留 Phase B。
 *
 * `edit` 决策的类型支持已就绪（InterruptDecisionV2.type 含 'edit'），但 UI 未接
 * 编辑表单（Phase B 按 argsSchema 自动生成）——见组件底部 note。
 */

import {useState} from 'react';
import {agentTaskApi} from '@/lib/electron-api';
import type {InterruptDecisionV2} from '@/types/domain';
import {useTheme} from '@/hooks/use-theme';
import {ShieldAlert, CheckCircle2, XCircle, Loader2} from 'lucide-react';

type DecisionStatus = 'pending' | 'approved' | 'rejected' | 'submitting';

export interface InterruptApprovalCardProps {
  taskId: number;
  interruptData: unknown[];
  onResolved?: () => void;
}

/**
 * 单条 actionRequest 的可读信息（用于渲染一张子卡片）。
 */
interface ParsedActionRequest {
  /** 工具名（langchain actionRequest.name），如 "commit_article"。 */
  name: string;
  /** 工具参数预览（JSON 字符串）。 */
  argsPreview: string;
  /**
   * 卡片 header 描述。优先用 reviewConfigs[i].description（langchain HITL_MAP
   * 配置的 description 函数产出，如「为项目 3 创建 ranking 文章」）；缺失时
   * 回退生成串。
   */
  description: string;
}

/**
 * 从 interrupt value 中提取可读的工具信息列表。
 *
 * langchain HITLResponse 结构（T3 §1.3）：
 *   {
 *     actionRequests: [{id, name, args, description?}, ...],
 *     reviewConfigs:  [{description?, allowedDecisions?, ...}, ...]
 *   }
 *
 * decisions[i] ↔ actionRequests[i] 顺序匹配，所以返回数组顺序不能乱。
 */
function parseInterruptValue(value: unknown): {
  actionRequests: ParsedActionRequest[];
} {
  if (typeof value === 'object' && value !== null) {
    const v = value as Record<string, unknown>;
    const rawActionRequests = v.actionRequests;
    const rawReviewConfigs = v.reviewConfigs;

    // langchain 原生路径：actionRequests 数组。
    if (Array.isArray(rawActionRequests)) {
      const reviewConfigs = Array.isArray(rawReviewConfigs) ? rawReviewConfigs : [];
      const actionRequests: ParsedActionRequest[] = rawActionRequests.map((req, i) => {
        const r = (req ?? {}) as Record<string, unknown>;
        const name = String(r.name ?? 'unknown');
        const args = r.args ?? {};
        const argsPreview =
          typeof args === 'string' ? args : JSON.stringify(args, null, 2);
        // reviewConfigs[i].description 是 langchain HITL_MAP 配置的 description
        // 函数产出（更准的人类可读描述）。
        const reviewDesc = reviewConfigs[i]?.description;
        const description =
          (typeof reviewDesc === 'string' && reviewDesc) ||
          (typeof r.description === 'string' && r.description) ||
          `${name} 需要你的审批才能继续执行`;
        return {name, argsPreview, description};
      });
      return {actionRequests};
    }

    // 兜底：旧 shape 或非 langchain 结构——尝试单工具字段，包成 1 元素数组。
    // 这分支主要为兼容 v1 runtime 若仍 emit 旧 shape 的情况（T4 Phase B 切换后移除）。
    const toolName = String(v.toolName ?? v.tool_name ?? v.name ?? 'unknown');
    const args = v.args ?? v.input ?? v.parameters ?? {};
    const argsPreview =
      typeof args === 'string' ? args : JSON.stringify(args, null, 2);
    const description =
      (typeof v.description === 'string' && v.description) ||
      (typeof v.reason === 'string' && v.reason) ||
      `${toolName} 需要你的审批才能继续执行`;
    return {actionRequests: [{name: toolName, argsPreview, description}]};
  }

  // 完全无法解析——展示原始值。
  return {
    actionRequests: [
      {
        name: 'unknown',
        argsPreview: JSON.stringify(value),
        description: '工具执行需要你的审批',
      },
    ],
  };
}

export default function InterruptApprovalCard({
  taskId,
  interruptData,
  onResolved,
}: InterruptApprovalCardProps) {
  const {t} = useTheme();
  const [status, setStatus] = useState<DecisionStatus>('pending');
  const [error, setError] = useState<string | null>(null);

  // 解析所有中断项——每个 interrupt value 可含多个 actionRequests。
  // 展平时保持顺序：langchain 按 decisions[i] ↔ actionRequests[i] 匹配。
  const allItems = interruptData.flatMap((value) => parseInterruptValue(value).actionRequests);

  /**
   * 全局 approve/reject——对所有 actionRequests 应用同一决策类型。
   *
   * 发射 decisions 数组长度 === allItems.length（每个 actionRequest 一条 decision），
   * 顺序与 actionRequests 严格对齐（T3 §1.4 bug 4）。
   */
  const handleRespond = async (type: 'approve' | 'reject') => {
    setStatus('submitting');
    setError(null);

    try {
      const decisions: InterruptDecisionV2[] = allItems.map(() => ({type}));
      // edit 决策 UI 未接入（Phase B）——此处仅 approve/reject。

      await agentTaskApi.respondInterrupt(taskId, decisions);
      setStatus(type === 'approve' ? 'approved' : 'rejected');
      onResolved?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败，请重试');
      setStatus('pending');
    }
  };

  if (status === 'approved') {
    return (
      <div className="flex items-center gap-2 p-3 rounded-lg border border-emerald-200 bg-emerald-50 dark:border-emerald-800 dark:bg-emerald-950/50">
        <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
        <span className="text-sm text-emerald-700 dark:text-emerald-300">
          已批准 — 任务继续执行中...
        </span>
      </div>
    );
  }

  if (status === 'rejected') {
    return (
      <div className="flex items-center gap-2 p-3 rounded-lg border border-red-200 bg-red-50 dark:border-red-800 dark:bg-red-950/50">
        <XCircle className="w-4 h-4 text-red-500 shrink-0" />
        <span className="text-sm text-red-700 dark:text-red-300">
          已拒绝 — 工具执行被跳过
        </span>
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/50 p-4 space-y-3">
      {/* Header */}
      <div className="flex items-center gap-2">
        <ShieldAlert className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0" />
        <span className="font-medium text-sm text-amber-800 dark:text-amber-200">
          需要你的审批
        </span>
      </div>

      {/* Tool items — 按 actionRequests 顺序渲染 */}
      <div className="space-y-2">
        {allItems.map((item, idx) => (
          <div
            key={idx}
            className="p-3 rounded-md border border-amber-200/50 bg-white/50 dark:bg-black/20 space-y-2"
          >
            <div className="flex items-center gap-2">
              <code className="text-xs font-mono bg-amber-100 dark:bg-amber-900/50 px-2 py-0.5 rounded">
                {item.name}
              </code>
            </div>
            <p className="text-xs text-muted-foreground">{item.description}</p>
            {item.argsPreview && item.argsPreview !== '{}' && (
              <pre className="text-xs text-muted-foreground bg-black/5 dark:bg-white/5 p-2 rounded overflow-auto max-h-24">
                {item.argsPreview.length > 300
                  ? item.argsPreview.slice(0, 300) + '...'
                  : item.argsPreview}
              </pre>
            )}
          </div>
        ))}
      </div>

      {/* Error */}
      {error && (
        <p className="text-xs text-red-500">{error}</p>
      )}

      {/* Actions — 全局 approve all / reject all（per-item 粒度留 Phase B） */}
      {status === 'pending' && (
        <div className="flex gap-2">
          <button
            onClick={() => handleRespond('approve')}
            className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-md text-sm font-medium bg-emerald-600 text-white hover:bg-emerald-700 transition-colors"
          >
            <CheckCircle2 className="w-4 h-4" />
            批准
          </button>
          <button
            onClick={() => handleRespond('reject')}
            className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-md text-sm font-medium bg-red-600 text-white hover:bg-red-700 transition-colors"
          >
            <XCircle className="w-4 h-4" />
            拒绝
          </button>
        </div>
      )}

      {status === 'submitting' && (
        <div className="flex items-center justify-center gap-2 py-2 text-sm text-muted-foreground">
          <Loader2 className="w-4 h-4 animate-spin" />
          提交中...
        </div>
      )}

      {/* edit 决策未接入提示（Phase B 按 argsSchema 自动生成编辑表单） */}
      {allItems.length > 0 && (
        <p className="text-[10px] text-muted-foreground/70">
          注：编辑参数（edit）决策暂未接入 UI，当前仅支持整体批准/拒绝。
        </p>
      )}
    </div>
  );
}
