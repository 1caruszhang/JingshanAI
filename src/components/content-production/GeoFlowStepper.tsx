/**
 * GEOFlow Stepper — 内容生产工作台顶部端到端流程导航。
 *
 * 7 个节点对应 GEOFlow 哲学的「企业资料 → 事实确认 → 问题 → 信源 → 文章 → 审核 → 发布」
 * 端到端工作流（对齐 AGENTS.md Sprint0 闭环），让用户一眼看到自己在生产流程的哪一步，
 * 以及每一步的真实 pipeline 状态。
 *
 * 状态来源（优先级）：
 * 1. 真实 pipeline 状态（props.statuses，来自 useGeoFlowStatus → geoflow:stageStatus IPC）
 *    - done：已完成（有产物且无活跃任务）
 *    - active：有运行中任务（generating/publishing）或用户当前所在阶段
 *    - blocked：有失败/拒绝
 *    - upcoming：尚无产物
 * 2. 顺序推导 fallback（statuses 为空或无对应阶段数据时）：
 *    按当前 stage 在工作流里的序号推导 done/active/upcoming
 *
 * 每个节点带计数徽章（doneCount/totalCount），直观展示完成度。
 * 视觉沿用 useTheme().cls() 亮暗模式，主色 #0070F3。
 */
import {Building2, CheckCircle2, HelpCircle, Globe, Sparkles, ShieldCheck, Send} from 'lucide-react';
import {cn} from '@/lib/utils';
import {useTheme} from '@/hooks/use-theme';
import type {ProductionStage} from './types';
import type {GeoFlowStageKey, GeoFlowStageStatus} from '@/types/domain';

interface GeoFlowStepperProps {
  stage: ProductionStage;
  onStageChange: (s: ProductionStage) => void;
  /** GEOFlow 7 阶段真实状态（来自 useGeoFlowStatus）。空数组时退化为顺序推导。 */
  statuses: GeoFlowStageStatus[];
}

// stage 在工作流里的序号，用于无真实数据时的 fallback 顺序推导。
const STAGE_ORDER: Record<ProductionStage, number> = {
  overview: -1,
  brandConfig: 0,
  facts: 1,
  questionPool: 2,
  sourceDiscovery: 3,
  articleGeneration: 4,
  drafts: 5,
  publish: 6,
};

type NodeStatus = 'done' | 'active' | 'blocked' | 'upcoming';

interface StepperNode {
  key: GeoFlowStageKey;
  labelKey:
    | 'geoFlowStepBrand'
    | 'geoFlowStepFacts'
    | 'geoFlowStepQuestion'
    | 'geoFlowStepSource'
    | 'geoFlowStepArticle'
    | 'geoFlowStepReview'
    | 'geoFlowStepPublish';
  icon: React.ComponentType<{className?: string}>;
  stage: ProductionStage;
}

const NODES: StepperNode[] = [
  {key: 'brand', labelKey: 'geoFlowStepBrand', icon: Building2, stage: 'brandConfig'},
  {key: 'facts', labelKey: 'geoFlowStepFacts', icon: CheckCircle2, stage: 'facts'},
  {key: 'question', labelKey: 'geoFlowStepQuestion', icon: HelpCircle, stage: 'questionPool'},
  {key: 'source', labelKey: 'geoFlowStepSource', icon: Globe, stage: 'sourceDiscovery'},
  {key: 'article', labelKey: 'geoFlowStepArticle', icon: Sparkles, stage: 'articleGeneration'},
  {key: 'review', labelKey: 'geoFlowStepReview', icon: ShieldCheck, stage: 'drafts'},
  {key: 'publish', labelKey: 'geoFlowStepPublish', icon: Send, stage: 'publish'},
];

export default function GeoFlowStepper({stage, onStageChange, statuses}: GeoFlowStepperProps) {
  const {t, cls} = useTheme();
  const currentOrder = STAGE_ORDER[stage];

  // 真实状态 map：stage → status，便于 O(1) 查找
  const statusMap = new Map<GeoFlowStageKey, GeoFlowStageStatus>();
  for (const s of statuses) {
    statusMap.set(s.stage, s);
  }

  const statusOf = (node: StepperNode): NodeStatus => {
    // 优先读真实状态
    const real = statusMap.get(node.key);
    if (real) {
      // 用户当前所在阶段强制为 active（即便 pipeline 数据显示 done/upcoming）
      if (node.stage === stage && currentOrder >= 0) return 'active';
      if (real.hasRunning) return 'active';
      if (real.status === 'blocked') return 'blocked';
      if (real.status === 'done') return 'done';
      return 'upcoming';
    }
    // fallback：顺序推导
    if (currentOrder < 0) return 'upcoming';
    const order = STAGE_ORDER[node.stage];
    if (order === currentOrder) return 'active';
    if (order < currentOrder) return 'done';
    return 'upcoming';
  };

  return (
    <nav
      aria-label="GEOFlow workflow"
      className={cn(
        'flex items-center justify-between gap-1 p-3 rounded-2xl border overflow-x-auto',
        cls('bg-white border-gray-200/50', 'bg-[#1c1c1f] border-white/5'),
      )}
    >
      {NODES.map((node, idx) => {
        const status = statusOf(node);
        const Icon = node.icon;
        const real = statusMap.get(node.key);
        const isLast = idx === NODES.length - 1;
        // 计数徽章：doneCount/totalCount 都有值且 total > 0 时显示
        const showCount =
          real &&
          real.doneCount !== null &&
          real.totalCount !== null &&
          real.totalCount > 0;

        return (
          <div key={node.key} className="flex items-center flex-1 last:flex-none min-w-0">
            <button
              onClick={() => onStageChange(node.stage)}
              className={cn(
                'flex flex-col items-center gap-1 px-2 py-1.5 rounded-xl transition-colors group min-w-0',
              )}
              title={t[node.labelKey]}
            >
              <span
                className={cn(
                  'flex items-center justify-center w-8 h-8 rounded-full shrink-0 transition-colors',
                  status === 'active' &&
                    cls('bg-[#0070F3] text-white shadow-sm', 'bg-[#0070F3] text-white shadow-sm'),
                  status === 'done' &&
                    cls('bg-[#0070F3]/15 text-[#0070F3]', 'bg-[#0070F3]/20 text-[#3b9bff]'),
                  status === 'blocked' &&
                    cls('bg-red-100 text-red-600', 'bg-red-900/30 text-red-400'),
                  status === 'upcoming' &&
                    cls('bg-gray-100 text-gray-400 group-hover:bg-gray-200', 'bg-white/5 text-zinc-500 group-hover:bg-white/10'),
                )}
              >
                <Icon className="w-4 h-4" />
              </span>
              <span
                className={cn(
                  'text-[10px] font-bold whitespace-nowrap transition-colors hidden md:inline',
                  status === 'active' && cls('text-gray-900', 'text-white'),
                  status === 'done' && cls('text-gray-700', 'text-zinc-200'),
                  status === 'blocked' && cls('text-red-600', 'text-red-400'),
                  status === 'upcoming' && cls('text-gray-500', 'text-zinc-400'),
                )}
              >
                {t[node.labelKey]}
              </span>
              {showCount && (
                <span
                  className={cn(
                    'text-[9px] font-medium whitespace-nowrap hidden lg:inline',
                    status === 'active' && cls('text-[#0070F3]', 'text-[#3b9bff]'),
                    status === 'done' && cls('text-gray-500', 'text-zinc-400'),
                    status === 'blocked' && cls('text-red-500', 'text-red-400'),
                    status === 'upcoming' && cls('text-gray-400', 'text-zinc-500'),
                  )}
                >
                  {real!.doneCount}/{real!.totalCount}
                </span>
              )}
            </button>
            {!isLast && (
              <div
                className={cn(
                  'flex-1 h-0.5 mx-0.5 rounded-full transition-colors min-w-[8px]',
                  // 连接线：当前节点之前的连线主色，之后浅色
                  STAGE_ORDER[NODES[idx + 1].stage] <= currentOrder
                    ? cls('bg-[#0070F3]/40', 'bg-[#0070F3]/40')
                    : cls('bg-gray-200', 'bg-white/10'),
                )}
              />
            )}
          </div>
        );
      })}
    </nav>
  );
}
