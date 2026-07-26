import { useView } from './context/ViewContext';
import { Toaster } from '@/components/ui/toaster';
import { cn } from '@/lib/utils';
import LayoutShell from './components/layout/LayoutShell';
import DashboardView from './components/dashboard/DashboardView';
import ContentProductionWorkbench from './components/content-production/ContentProductionWorkbench';
import ChatInterface from './components/chat/ChatInterface';
import HumanReviewView from './components/drafts/HumanReviewView';
import AgentPlazaView from './components/agent-plaza/AgentPlazaView';
import DistributionPlazaView from './components/distribution-plaza/DistributionPlazaView';
import DistributionResultsView from './components/distribution-results/DistributionResultsView';
import ComingSoonView from './components/coming-soon/ComingSoonView';
import ErrorBoundary from './components/ErrorBoundary';
import KbIngestPanel from './components/knowledge-base/KbIngestPanel';
import KbCreateView from './components/knowledge-base/KbCreateView';
import type { View } from './types/domain';

// review-fixup: typed boundary for kbIngest deep-link params. viewParams is
// Record<string, unknown>; these guards validate the union members instead of
// trusting unchecked `as` casts. Invalid values fall through to undefined,
// which KbIngestPanel treats as the default (profile / candidate) tab.
const VALID_TABS = ['profile', 'entries', 'facts'] as const;
const VALID_FACT_STATUSES = ['candidate', 'confirmed', 'rejected', 'deprecated', 'all'] as const;

function pick<T extends string>(v: unknown, allowed: readonly T[]): T | undefined {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : undefined;
}

function KbIngestWrapper() {
  const { viewParams } = useView();
  const projectId = viewParams.projectId as number | undefined;
  // 无 projectId 时（旧 fallback 曾用 AiWebBuilderView，IA 收敛后改为 ComingSoonView）。
  if (!projectId) return <ComingSoonView />;
  // #116: 透传 deep-link 参数到 KbIngestPanel。调用侧契约(由 #117 在 dashboard 卡片接):
  //   企业事实卡  → navigateTo('kbIngest', { projectId, initialTab: 'facts', initialFactStatus: 'confirmed' });
  //   知识条目卡  → navigateTo('kbIngest', { projectId, initialTab: 'entries' });
  //   项目数卡等  → navigateTo('kbIngest', { projectId });   // 默认 profile tab
  // kbIngest 不在 KEEP_ALIVE_VIEWS,切换项目时 panel remount,useState 初值直接生效。
  return (
    <KbIngestPanel
      projectId={projectId}
      initialTab={pick(viewParams.initialTab, VALID_TABS)}
      initialFactStatus={pick(viewParams.initialFactStatus, VALID_FACT_STATUSES)}
    />
  );
}

const viewComponents: Record<View, React.ComponentType> = {
  dashboard: DashboardView,
  contentProduction: ContentProductionWorkbench,
  agentPlaza: AgentPlazaView,
  distributionPlaza: DistributionPlazaView,
  distributionResults: DistributionResultsView,
  comingSoon: ComingSoonView,
  aiAgent: ChatInterface,
  kbIngest: KbIngestWrapper,
  kbCreate: KbCreateView,
  humanReview: HumanReviewView,
};

// 切换视图时保持 mount，避免本地状态丢失（思考动画、创建进度等）
const KEEP_ALIVE_VIEWS: View[] = ['aiAgent', 'kbCreate'];

export default function App() {
  const { activeView } = useView();

  return (
    <LayoutShell>
      <div className="relative flex-1 min-h-0">
        {(
          Object.entries(viewComponents) as [View, React.ComponentType][]
        ).map(([view, Component]) => {
          const isActive = view === activeView;
          const keepAlive = KEEP_ALIVE_VIEWS.includes(view);
          if (!isActive && !keepAlive) return null;

          return (
            <div
              key={view}
              className={cn(
                'absolute inset-0',
                isActive
                  ? 'opacity-100 pointer-events-auto z-10 transition-opacity duration-300'
                  : 'opacity-0 pointer-events-none z-0',
              )}
            >
              <ErrorBoundary>
                <Component />
              </ErrorBoundary>
            </div>
          );
        })}
      </div>
      <Toaster />
    </LayoutShell>
  );
}
