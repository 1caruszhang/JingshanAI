/**
 * 内容生产工作台·总览阶段。
 *
 * 改造自原 ContentDashboardView.tsx（Phase 1A IA 收敛）：
 * - 定位从"跨项目资产看板"调整为"内容生产总览"——仍然是跨项目资产汇总（统计卡 +
 *   KB 健康度 + 项目知识库列表），但新增"开始生产"CTA 引导用户进入 GEOFlow 流程。
 * - 修正跳转目标：「稿件」stat 卡 + sheet 从原误跳 kbIngest 改为 onGoToStage('drafts')。
 * - 「知识条目」「企业事实」保留跳 kbIngest（这些资产本就在知识库里）。
 * - 「已发布」保留跳 kbIngest（已发布内容在项目维度查看）。
 *
 * 数据 hook useContentDashboardData() 保留不变（复用原 dashboard 目录下的实现）。
 */
import {useState} from 'react';
import {cn} from '@/lib/utils';
import {useTheme} from '@/hooks/use-theme';
import {useView} from '@/context/ViewContext';
import {useAppState} from '@/context/AppStateContext';
import StatCards from '@/components/dashboard/StatCards';
import KbHealthPanel from '@/components/dashboard/KbHealthPanel';
import {useContentDashboardData} from '@/components/dashboard/useContentDashboardData';
import StatListSheet from '@/components/dashboard/StatListSheet';
import type {StatListItem} from '@/components/dashboard/StatListSheet';
import {Card} from '@/components/ui/card';
import {Badge} from '@/components/ui/badge';
import {Button} from '@/components/ui/button';
import {BookOpen, ChevronRight, Sparkles} from 'lucide-react';
import {buildKbCoverageHealth, getCoverageColor} from '@/types/domain';
import type {ProductionStage} from './types';

type ContentDashboardSheetKey = 'entries' | 'facts' | 'drafts' | 'published';

function groupByProjectId<T extends {project_id: number}>(arr: T[]): Map<number, T[]> {
  return arr.reduce((acc, item) => {
    const list = acc.get(item.project_id) ?? [];
    list.push(item);
    acc.set(item.project_id, list);
    return acc;
  }, new Map<number, T[]>());
}

interface ContentOverviewStageProps {
  onGoToStage: (s: ProductionStage) => void;
}

export default function ContentOverviewStage({onGoToStage}: ContentOverviewStageProps) {
  const {t, cls} = useTheme();
  const {navigateTo} = useView();
  const {setCurrentProject} = useAppState();
  const {stats, kbHealth, kbAssets, confirmedFacts, projectStats, drafts, publishes, loading} =
    useContentDashboardData();

  const projects = projectStats.map((s) => s.project);
  const [openSheet, setOpenSheet] = useState<ContentDashboardSheetKey | null>(null);
  const closeSheet = () => setOpenSheet(null);

  // #115: stat 卡点击——drafts 卡跳工作台 drafts 阶段（修正原误跳 kbIngest），
  // 其余仍打开 StatListSheet。
  const statsWithClick = loading
    ? stats
    : stats.map((s, i) => {
        const key = (['entries', 'facts', 'drafts', 'published'] as const)[i];
        if (key === 'drafts') {
          // 稿件卡直接跳 drafts 阶段（不再开 sheet，sheet 里也是跳 drafts 阶段）
          return {...s, onClick: () => onGoToStage('drafts')};
        }
        return key ? {...s, onClick: () => setOpenSheet(key)} : s;
      });

  const handleOpenProject = (projectId: number) => {
    const project = projectStats.find((s) => s.project.id === projectId)?.project;
    if (project) setCurrentProject(project);
    navigateTo('kbIngest', {projectId});
  };

  const noProjectsCta = (
    <Button
      size="sm"
      onClick={() => {
        closeSheet();
        navigateTo('kbCreate', {reset: true});
      }}
    >
      {t.statSheetCreateProject ?? '新建项目'}
    </Button>
  );
  const buildEmpty = (itemsLen: number) => {
    if (itemsLen > 0) return undefined;
    if (projects.length === 0) {
      return {message: t.statSheetNoProjects ?? '暂无项目', cta: noProjectsCta};
    }
    return {message: `${t.statSheetNoContent ?? '暂无内容'}，${t.statSheetSelectProjectHint ?? '选择项目查看'}`};
  };

  const draftsByProject = groupByProjectId(drafts);
  const publishesByProject = groupByProjectId(publishes);

  const entryItems: StatListItem[] = projectStats.map(({project, entries}) => ({
    id: `entry-${project.id}`,
    primary: project.name,
    secondary: `${entries.length} ${t.statSheetEntriesCountSuffix ?? '条'}`,
    trailing: <Badge variant="secondary">{entries.length}</Badge>,
    onClick: () => {
      setCurrentProject(project);
      navigateTo('kbIngest', {projectId: project.id, initialTab: 'entries'});
    },
  }));

  const factItems: StatListItem[] = projectStats.map(({project, facts}) => {
    const confirmed = facts.filter((f) => f.status === 'confirmed').length;
    return {
      id: `fact-${project.id}`,
      primary: project.name,
      secondary: `${confirmed} ${t.statSheetFactsConfirmedSuffix ?? '条已确认'}`,
      trailing: <Badge variant="secondary">{confirmed}</Badge>,
      onClick: () => {
        setCurrentProject(project);
        navigateTo('kbIngest', {projectId: project.id, initialTab: 'facts', initialFactStatus: 'confirmed'});
      },
    };
  });

  const projectNameById = new Map(projects.map((p) => [p.id, p]));

  // #117: drafts sheet 行——点击跳工作台 drafts 阶段（修正原误跳 kbIngest）。
  const draftItems: StatListItem[] = Array.from(draftsByProject.entries()).flatMap(
    ([projectId, group]) => {
      const project = projectNameById.get(projectId);
      if (!project) return [];
      return [{
        id: `draft-${project.id}`,
        primary: project.name,
        secondary: `${group.length} ${t.statSheetDraftsCountSuffix ?? '篇'}`,
        trailing: <Badge variant="secondary">{group.length}</Badge>,
        onClick: () => {
          setCurrentProject(project);
          onGoToStage('drafts');
        },
      }];
    },
  );

  const publishedItems: StatListItem[] = Array.from(publishesByProject.entries()).flatMap(
    ([projectId, group]) => {
      const project = projectNameById.get(projectId);
      if (!project) return [];
      const count = group.filter((p) => p.status === 'published').length;
      if (count === 0) return [];
      return [{
        id: `published-${project.id}`,
        primary: project.name,
        secondary: `${count} ${t.statSheetPublishedCountSuffix ?? '条已发布'}`,
        trailing: <Badge variant="secondary">{count}</Badge>,
        onClick: () => {
          setCurrentProject(project);
          navigateTo('kbIngest', {projectId: project.id});
        },
      }];
    },
  );

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className={cn('text-3xl font-bold tracking-tight', cls('text-gray-900', 'text-white'))}>
            {t.contentProductionTitle ?? '内容生产总览'}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {t.contentProductionSubtitle ?? '跨项目聚合知识库与内容生产资产，按 GEOFlow 流程推进生产。'}
          </p>
        </div>
        <Button onClick={() => onGoToStage('questionPool')} className="gap-2 shrink-0">
          <Sparkles className="w-4 h-4" />
          {t.contentProductionStartCta ?? '开始生产'}
        </Button>
      </div>

      <StatCards stats={statsWithClick} loading={loading} />

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        <KbHealthPanel health={kbHealth} assets={kbAssets} loading={loading} confirmedFacts={confirmedFacts} />

        <Card className={cn('p-5', cls('bg-white', 'bg-[#1c1c1f]'))}>
          <h3 className="text-sm font-bold mb-4 flex items-center gap-2">
            <BookOpen className="w-4 h-4 text-primary" />
            {t.contentDashboardProjectList ?? '项目知识库'}
          </h3>
          {loading ? (
            <div className="space-y-2">
              {Array.from({length: 3}).map((_, i) => (
                <div key={i} className="h-12 rounded-xl bg-gray-100 dark:bg-zinc-800 animate-pulse" />
              ))}
            </div>
          ) : projectStats.length === 0 ? (
            <p className={cn('text-sm py-8 text-center', cls('text-gray-500', 'text-zinc-400'))}>{t.noProjectsDesc}</p>
          ) : (
            <div className="space-y-2">
              {projectStats.map(({project, entries, facts}) => {
                const confirmed = facts.filter((f) => f.status === 'confirmed');
                const ch = buildKbCoverageHealth(confirmed, entries.length);
                const isNA = ch.coverage < 0;
                const health = ch.coverage;
                const colors = getCoverageColor(health);
                return (
                  <button
                    key={project.id}
                    onClick={() => handleOpenProject(project.id)}
                    className={cn(
                      'w-full flex items-center gap-3 p-3 rounded-xl border transition-colors text-left',
                      cls(
                        'bg-gray-50 border-gray-100 hover:border-gray-200 hover:shadow-sm',
                        'bg-[#27272a] border-white/5 hover:border-white/10 hover:bg-[#2e2e32]',
                      ),
                    )}
                  >
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-bold truncate">{project.name}</p>
                      <div className="flex items-center gap-2 mt-1">
                        <Badge variant="secondary" className="text-[10px]">
                          {entries.length} {t.contentDashboardEntry ?? '条目'}
                        </Badge>
                        <Badge variant="secondary" className="text-[10px]">
                          {facts.length} {t.contentDashboardFact ?? '事实'}
                        </Badge>
                        <Badge variant="secondary" className="text-[10px]">
                          {ch.confirmedFields.size}/14 {t.contentDashboardPending ?? '已覆盖'}
                        </Badge>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className={cn('text-sm font-extrabold', isNA ? 'text-gray-400' : colors.text)}>
                        {isNA ? (t.kbCoverageNa ?? 'N/A') : health}
                      </span>
                      <ChevronRight className={cn('w-4 h-4', cls('text-gray-400', 'text-zinc-500'))} />
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </Card>
      </div>

      <StatListSheet
        open={openSheet === 'entries'}
        onOpenChange={(o) => !o && setOpenSheet(null)}
        title={t.statSheetEntriesTitle ?? '知识条目'}
        subtitle={entryItems.length > 0 ? t.statSheetAcrossProjects.replace('{n}', String(entryItems.length)) : undefined}
        items={entryItems}
        empty={buildEmpty(entryItems.length)}
      />
      <StatListSheet
        open={openSheet === 'facts'}
        onOpenChange={(o) => !o && setOpenSheet(null)}
        title={t.statSheetFactsTitle ?? '企业事实'}
        subtitle={factItems.length > 0 ? t.statSheetAcrossProjects.replace('{n}', String(factItems.length)) : undefined}
        items={factItems}
        empty={buildEmpty(factItems.length)}
      />
      <StatListSheet
        open={openSheet === 'published'}
        onOpenChange={(o) => !o && setOpenSheet(null)}
        title={t.statSheetContentPublishedTitle ?? '已发布内容'}
        subtitle={publishedItems.length > 0 ? t.statSheetAcrossProjects.replace('{n}', String(publishedItems.length)) : undefined}
        items={publishedItems}
        empty={buildEmpty(publishedItems.length)}
      />
    </div>
  );
}
