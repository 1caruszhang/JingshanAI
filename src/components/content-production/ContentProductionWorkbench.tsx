/**
 * 内容生产工作台壳组件。
 *
 * Phase 1A IA 收敛的核心：把原 5 个独立 view（contentDashboard + 4 个生产阶段）
 * 捏成一个 contentProduction view，内部用 viewParams.stage 切换子组件，顶部
 * GeoFlowStepper 提供 GEOFlow 工作流导航。
 *
 * 子组件复用现有的 QuestionPoolView / SourceDiscoveryView / ArticleGenerationView /
 * DraftsView，零重写——它们内部所有 navigateTo('questionPool' | ...) 已改为
 * navigateTo('contentProduction', { stage: ... })。
 *
 * 渲染策略：conditional render（非 keep-alive）。每个 stage 进入时重新拉数据，
 * 避免多个重型组件同时 mount + DraftsView 轮询空转。
 */
import {useView} from '@/context/ViewContext';
import GeoFlowStepper from './GeoFlowStepper';
import ContentOverviewStage from './ContentOverviewStage';
import {pickStage, type ProductionStage} from './types';
import QuestionPoolView from '@/components/article-generation/QuestionPoolView';
import SourceDiscoveryView from '@/components/article-generation/SourceDiscoveryView';
import ArticleGenerationView from '@/components/article-generation/ArticleGenerationView';
import DraftsView from '@/components/drafts/DraftsView';

export default function ContentProductionWorkbench() {
  const {viewParams, navigateTo} = useView();
  const stage = pickStage(viewParams.stage);

  const goToStage = (s: ProductionStage) => navigateTo('contentProduction', {stage: s});

  return (
    <div className="space-y-6 pb-8">
      <GeoFlowStepper stage={stage} onStageChange={goToStage} />
      <div>
        {stage === 'overview' && <ContentOverviewStage onGoToStage={goToStage} />}
        {stage === 'questionPool' && <QuestionPoolView />}
        {stage === 'sourceDiscovery' && <SourceDiscoveryView />}
        {stage === 'articleGeneration' && <ArticleGenerationView />}
        {stage === 'drafts' && <DraftsView />}
      </div>
    </div>
  );
}
