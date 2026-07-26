/**
 * @deprecated Phase 1A IA 收敛：本视图已被内容生产工作台的总览阶段替代。
 * 新位置：src/components/content-production/ContentOverviewStage.tsx
 * （通过 contentProduction view + viewParams.stage='overview' 渲染）。
 *
 * 本文件保留仅供回溯参考，不再注册到 viewComponents，不会被渲染。
 * 如需恢复独立「内容资产」视图，先在 domain.ts 恢复 'contentDashboard' View 字面量，
 * 再在 App.tsx viewComponents 重新挂载。
 */
import { useState } from 'react';
import { cn } from '@/lib/utils';
import { useTheme } from '../../hooks/use-theme';
import { useView } from '../../context/ViewContext';
import { useAppState } from '../../context/AppStateContext';
import StatCards from './StatCards';
import KbHealthPanel from './KbHealthPanel';
import { useContentDashboardData } from './useContentDashboardData';
// #115: StatListSheet wiring (placeholder items — real content in #117/#118).
import StatListSheet from './StatListSheet';
import type { StatListItem } from './StatListSheet';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { BookOpen, ChevronRight } from 'lucide-react';
import { buildKbCoverageHealth, getCoverageColor } from '@/types/domain';

/** #115: sheet-key state machine for the 4 content-dashboard stat cards. */
type ContentDashboardSheetKey = 'entries' | 'facts' | 'drafts' | 'published';

/**
 * #117: group a flat array of records (carrying `project_id`) by project_id.
 * Returns a Map keyed by project_id. Inline util — small enough not to need a lib.
 */
function groupByProjectId<T extends { project_id: number }>(arr: T[]): Map<number, T[]> {
  return arr.reduce((acc, item) => {
    const list = acc.get(item.project_id) ?? [];
    list.push(item);
    acc.set(item.project_id, list);
    return acc;
  }, new Map<number, T[]>());
}

export default function ContentDashboardView() {
  const { t, cls } = useTheme();
  const { navigateTo } = useView();
  const { setCurrentProject } = useAppState();
  const { stats, kbHealth, kbAssets, confirmedFacts, projectStats, drafts, publishes, loading } = useContentDashboardData();

  // #117: project list (projectStats already carries per-project Project).
  const projects = projectStats.map((s) => s.project);

  // #115: view-layer sheet state (local useState, no new hook).
  const [openSheet, setOpenSheet] = useState<ContentDashboardSheetKey | null>(null);

  // #117: close the current sheet (used by empty-state CTAs before navigating).
  const closeSheet = () => setOpenSheet(null);

  // #115: attach onClick by index (hook emits a stable order: entries, facts,
  // drafts, published). value=0 cards stay clickable (empty state handled in
  // the sheet — real content arrives in #117/#118).
  const statsWithClick = loading
    ? stats
    : stats.map((s, i) => {
        const key = (['entries', 'facts', 'drafts', 'published'] as const)[i];
        return key ? { ...s, onClick: () => setOpenSheet(key) } : s;
      });

  const handleOpenProject = (projectId: number) => {
    const project = projectStats.find((s) => s.project.id === projectId)?.project;
    if (project) setCurrentProject(project);
    navigateTo('kbIngest', { projectId });
  };

  // #117: shared empty states for the 4 content sheets.
  // - projects.length === 0 → reuse the 项目数 CTA (新建项目 → kbCreate).
  // - projects.length > 0 but this card has no rows → 「暂无内容,选择项目查看」 no CTA.
  const noProjectsCta = (
    <Button
      size="sm"
      onClick={() => {
        closeSheet();
        navigateTo('kbCreate', { reset: true });
      }}
    >
      {t.statSheetCreateProject ?? '新建项目'}
    </Button>
  );
  const buildEmpty = (itemsLen: number) => {
    if (itemsLen > 0) return undefined;
    if (projects.length === 0) {
      return { message: t.statSheetNoProjects ?? '暂无项目', cta: noProjectsCta };
    }
    return { message: `${t.statSheetNoContent ?? '暂无内容'}，${t.statSheetSelectProjectHint ?? '选择项目查看'}` };
  };

  // #117: drafts/publishes grouped by project_id, keyed on the projects list.
  const draftsByProject = groupByProjectId(drafts);
  const publishesByProject = groupByProjectId(publishes);

  // #117: per-project rows for each cross-project card.
  const entryItems: StatListItem[] = projectStats.map(({ project, entries }) => ({
    id: `entry-${project.id}`,
    primary: project.name,
    secondary: `${entries.length} ${t.statSheetEntriesCountSuffix ?? '条'}`,
    trailing: <Badge variant="secondary">{entries.length}</Badge>,
    onClick: () => {
      setCurrentProject(project);
      navigateTo('kbIngest', { projectId: project.id, initialTab: 'entries' });
    },
  }));

  const factItems: StatListItem[] = projectStats.map(({ project, facts }) => {
    const confirmed = facts.filter((f) => f.status === 'confirmed').length;
    return {
      id: `fact-${project.id}`,
      primary: project.name,
      secondary: `${confirmed} ${t.statSheetFactsConfirmedSuffix ?? '条已确认'}`,
      trailing: <Badge variant="secondary">{confirmed}</Badge>,
      onClick: () => {
        setCurrentProject(project);
        navigateTo('kbIngest', { projectId: project.id, initialTab: 'facts', initialFactStatus: 'confirmed' });
      },
    };
  });

  // #117: drafts/publishes only emit rows for projects that actually own one —
  // a "0 篇" row would be misleading. project_id → project name lookup via
  // projectStats; unknown project_ids (deleted project) are skipped.
  const projectNameById = new Map(projects.map((p) => [p.id, p]));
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
          navigateTo('kbIngest', { projectId: project.id });
        },
      }];
    },
  );

  const publishedItems: StatListItem[] = Array.from(publishesByProject.entries()).flatMap(
    ([projectId, group]) => {
      const project = projectNameById.get(projectId);
      if (!project) return [];
      const count = group.filter((p) => p.status === 'published').length;
      if (count === 0) return []; // 已发布卡只统计 status=published 的记录
      return [{
        id: `published-${project.id}`,
        primary: project.name,
        secondary: `${count} ${t.statSheetPublishedCountSuffix ?? '条已发布'}`,
        trailing: <Badge variant="secondary">{count}</Badge>,
        onClick: () => {
          setCurrentProject(project);
          navigateTo('kbIngest', { projectId: project.id });
        },
      }];
    },
  );

  return (
    <div className="space-y-6 pb-8">
      <div>
        <h1 className={cn('text-3xl font-bold tracking-tight', cls('text-gray-900', 'text-white'))}>
          {t.contentDashboardTitle ?? '内容资产看板'}
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {t.contentDashboardSubtitle ?? '跨项目聚合知识库与内容生产资产，掌握全局健康度。'}
        </p>
      </div>

      <StatCards stats={statsWithClick} loading={loading} />

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        {/* #103: Pass confirmedFacts for coverage-based health */}
        <KbHealthPanel health={kbHealth} assets={kbAssets} loading={loading} confirmedFacts={confirmedFacts} />

        {/* Per-project KB breakdown — #103: coverage-based */}
        <Card className={cn('p-5', cls('bg-white', 'bg-[#1c1c1f]'))}>
          <h3 className="text-sm font-bold mb-4 flex items-center gap-2">
            <BookOpen className="w-4 h-4 text-primary" />
            {t.contentDashboardProjectList ?? '项目知识库'}
          </h3>
          {loading ? (
            <div className="space-y-2">
              {Array.from({ length: 3 }).map((_, i) => (
                <div key={i} className="h-12 rounded-xl bg-gray-100 dark:bg-zinc-800 animate-pulse" />
              ))}
            </div>
          ) : projectStats.length === 0 ? (
            <p className={cn('text-sm py-8 text-center', cls('text-gray-500', 'text-zinc-400'))}>
              {t.noProjectsDesc}
            </p>
          ) : (
            <div className="space-y-2">
              {projectStats.map(({ project, entries, facts }) => {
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
                        'bg-[#27272a] border-white/5 hover:border-white/10 hover:bg-[#2e2e32]'
                      )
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

      {/* #117: 4 cross-project cards — per-project grouped rows, deep-link into kbIngest. */}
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
        open={openSheet === 'drafts'}
        onOpenChange={(o) => !o && setOpenSheet(null)}
        title={t.statSheetDraftsTitle ?? '稿件列表'}
        subtitle={draftItems.length > 0 ? t.statSheetAcrossProjects.replace('{n}', String(draftItems.length)) : undefined}
        items={draftItems}
        empty={buildEmpty(draftItems.length)}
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
