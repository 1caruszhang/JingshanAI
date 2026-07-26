/**
 * 内容生产工作台壳组件。
 *
 * Phase 1A IA 收敛的核心：把原 5 个独立 view（contentDashboard + 4 个生产阶段）
 * 捏成一个 contentProduction view，内部用 viewParams.stage 切换子组件，顶部
 * GeoFlowStepper 提供 GEOFlow 工作流导航。
 *
 * GEOFlow 端到端 7 阶段（AGENTS.md Sprint0 闭环）：
 *   ① 企业资料（brandConfig）② 事实确认（facts）③ 问题池（questionPool）
 *   ④ 信源发现（sourceDiscovery）⑤ 文章生成（articleGeneration）
 *   ⑥ 审核稿件（drafts）⑦ 发布（publish，骨架）
 *
 * Stepper 通过 useGeoFlowStatus Hook 读真实 pipeline 状态（条件轮询），企业资料/
 * 事实确认/发布 作为工作台内独立 stage 纳入——前两者复用知识库组件，后者是骨架。
 *
 * 渲染策略：conditional render（非 keep-alive）。每个 stage 进入时重新拉数据，
 * 避免多个重型组件同时 mount + DraftsView 轮询空转。
 */
import {useView} from '@/context/ViewContext';
import {useAppState} from '@/context/AppStateContext';
import {useGeoFlowStatus} from '@/hooks/use-geoflow-status';
import GeoFlowStepper from './GeoFlowStepper';
import ContentOverviewStage from './ContentOverviewStage';
import {pickStage, type ProductionStage} from './types';
import QuestionPoolView from '@/components/article-generation/QuestionPoolView';
import SourceDiscoveryView from '@/components/article-generation/SourceDiscoveryView';
import ArticleGenerationView from '@/components/article-generation/ArticleGenerationView';
import DraftsView from '@/components/drafts/DraftsView';
import BrandConfigStage from './BrandConfigStage';
import FactsStage from './FactsStage';
import PublishStage from './PublishStage';

export default function ContentProductionWorkbench() {
  const {viewParams, navigateTo} = useView();
  const {currentProject} = useAppState();
  const stage = pickStage(viewParams.stage);
  const {statuses} = useGeoFlowStatus(currentProject?.id ?? null);

  // goToStage 保留上下文参数：navigateTo 会替换整个 viewParams，所以从 Stepper
  // 切换 stage 时必须显式透传 projectId（SourceDiscoveryView/ArticleGeneration 依赖）
  // 和 selectedQuestion（信源发现/文章生成依赖）。无 currentProject 时回退到
  // viewParams.projectId（其他入口可能已塞入）。
  const goToStage = (s: ProductionStage) =>
    navigateTo('contentProduction', {
      stage: s,
      projectId: currentProject?.id ?? (viewParams.projectId as number | undefined),
      selectedQuestion: viewParams.selectedQuestion as string | undefined,
    });

  return (
    <div className="space-y-6 pb-8">
      <GeoFlowStepper stage={stage} onStageChange={goToStage} statuses={statuses} />
      <div>
        {stage === 'overview' && <ContentOverviewStage onGoToStage={goToStage} />}
        {stage === 'brandConfig' && <BrandConfigStage />}
        {stage === 'facts' && <FactsStage />}
        {stage === 'questionPool' && <QuestionPoolView />}
        {stage === 'sourceDiscovery' && <SourceDiscoveryView />}
        {stage === 'articleGeneration' && <ArticleGenerationView />}
        {stage === 'drafts' && <DraftsView />}
        {stage === 'publish' && <PublishStage />}
      </div>
    </div>
  );
}
