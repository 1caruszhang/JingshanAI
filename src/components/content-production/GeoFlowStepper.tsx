/**
 * GEOFlow Stepper — 内容生产工作台顶部流程导航。
 *
 * 5 个节点对应 GEOFlow 哲学的"知识 → 问题 → 信源 → 文章 → 审核"工作流，
 * 让用户一眼看到自己在生产流程的哪一步。
 *
 * - 「知识」节点特殊：点击 navigateTo('kbIngest')，因为知识管理属于项目维度，
 *   不在工作台内部阶段里。它始终是"入口节点"，不参与 done/active 推导（恒为 done
 *   风格的可点击态）。
 * - 其余 4 个节点对应 ProductionStage（问题/信源/文章/审核），按 stage 在工作流里
 *   的顺序推导 done/active/upcoming 状态。
 *
 * 视觉沿用 useTheme().cls() 亮暗模式，主色 #0070F3。
 */
import {BookOpen, HelpCircle, Globe, Sparkles, ShieldCheck} from 'lucide-react';
import {cn} from '@/lib/utils';
import {useTheme} from '@/hooks/use-theme';
import {useView} from '@/context/ViewContext';
import type {ProductionStage} from './types';

interface GeoFlowStepperProps {
  stage: ProductionStage;
  onStageChange: (s: ProductionStage) => void;
}

// stage 在工作流里的序号，用于推导 done/active/upcoming。
// 注意：'overview' 是总览入口，不算工作流节点；映射到一个"还在流程外"的虚拟位。
const STAGE_ORDER: Record<ProductionStage, number> = {
  overview: -1,
  questionPool: 1,
  sourceDiscovery: 2,
  articleGeneration: 3,
  drafts: 4,
};

type NodeStatus = 'done' | 'active' | 'upcoming' | 'entry';

interface StepperNode {
  key: string;
  labelKey: 'geoFlowStepKnowledge' | 'geoFlowStepQuestion' | 'geoFlowStepSource' | 'geoFlowStepArticle' | 'geoFlowStepReview';
  icon: React.ComponentType<{className?: string}>;
  /** 该节点对应的 stage（'knowledge' 用特殊标记，不映射到真实 ProductionStage）。 */
  stage: ProductionStage | 'knowledge';
}

const NODES: StepperNode[] = [
  {key: 'knowledge', labelKey: 'geoFlowStepKnowledge', icon: BookOpen, stage: 'knowledge'},
  {key: 'question', labelKey: 'geoFlowStepQuestion', icon: HelpCircle, stage: 'questionPool'},
  {key: 'source', labelKey: 'geoFlowStepSource', icon: Globe, stage: 'sourceDiscovery'},
  {key: 'article', labelKey: 'geoFlowStepArticle', icon: Sparkles, stage: 'articleGeneration'},
  {key: 'review', labelKey: 'geoFlowStepReview', icon: ShieldCheck, stage: 'drafts'},
];

export default function GeoFlowStepper({stage, onStageChange}: GeoFlowStepperProps) {
  const {t, cls} = useTheme();
  const {navigateTo} = useView();
  const currentOrder = STAGE_ORDER[stage];

  const handleClick = (node: StepperNode) => {
    if (node.stage === 'knowledge') {
      // 知识节点：跳出工作台去知识库（项目维度）。当前无项目时也允许跳，
      // kbIngestWrapper 会处理无 projectId 的情况。
      navigateTo('kbIngest');
      return;
    }
    onStageChange(node.stage);
  };

  const statusOf = (node: StepperNode): NodeStatus => {
    if (node.stage === 'knowledge') return 'entry'; // 知识节点恒为入口态
    const order = STAGE_ORDER[node.stage];
    // overview 时所有节点都是 upcoming（用户还没进入流程）
    if (currentOrder < 0) return 'upcoming';
    if (order === currentOrder) return 'active';
    if (order < currentOrder) return 'done';
    return 'upcoming';
  };

  return (
    <nav
      aria-label="GEOFlow workflow"
      className={cn(
        'flex items-center justify-between gap-1 p-4 rounded-2xl border',
        cls('bg-white border-gray-200/50', 'bg-[#1c1c1f] border-white/5'),
      )}
    >
      {NODES.map((node, idx) => {
        const status = statusOf(node);
        const Icon = node.icon;
        const isLast = idx === NODES.length - 1;
        return (
          <div key={node.key} className="flex items-center flex-1 last:flex-none">
            <button
              onClick={() => handleClick(node)}
              className={cn(
                'flex items-center gap-2 px-2 py-1.5 rounded-xl transition-colors group',
              )}
              title={node.stage === 'knowledge' ? (t.geoFlowStepKnowledgeHint ?? '管理企业知识库') : t[node.labelKey]}
            >
              <span
                className={cn(
                  'flex items-center justify-center w-8 h-8 rounded-full shrink-0 transition-colors',
                  status === 'active' &&
                    cls('bg-[#0070F3] text-white shadow-sm', 'bg-[#0070F3] text-white shadow-sm'),
                  status === 'done' &&
                    cls('bg-[#0070F3]/15 text-[#0070F3]', 'bg-[#0070F3]/20 text-[#3b9bff]'),
                  status === 'entry' &&
                    cls('bg-gray-100 text-gray-600 group-hover:bg-gray-200', 'bg-white/5 text-zinc-300 group-hover:bg-white/10'),
                  status === 'upcoming' &&
                    cls('bg-gray-100 text-gray-400 group-hover:bg-gray-200', 'bg-white/5 text-zinc-500 group-hover:bg-white/10'),
                )}
              >
                <Icon className="w-4 h-4" />
              </span>
              <span
                className={cn(
                  'text-xs font-bold whitespace-nowrap transition-colors hidden sm:inline',
                  status === 'active' && cls('text-gray-900', 'text-white'),
                  status === 'done' && cls('text-gray-700', 'text-zinc-200'),
                  (status === 'entry' || status === 'upcoming') && cls('text-gray-500', 'text-zinc-400'),
                )}
              >
                {t[node.labelKey]}
              </span>
            </button>
            {!isLast && (
              <div
                className={cn(
                  'flex-1 h-0.5 mx-1 rounded-full transition-colors min-w-[12px]',
                  // 连接线：当前节点之后的连线是浅色，之前是主色
                  STAGE_ORDER[NODES[idx + 1].stage as ProductionStage] <= currentOrder ||
                  (NODES[idx].stage !== 'knowledge' && currentOrder >= STAGE_ORDER[NODES[idx + 1].stage as ProductionStage])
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
