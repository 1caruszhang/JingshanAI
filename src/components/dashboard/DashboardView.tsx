import { useState } from 'react';
import { cn } from '@/lib/utils';
import { useTheme } from '../../hooks/use-theme';
import { useView } from '../../context/ViewContext';
import { useAppState } from '../../context/AppStateContext';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import StatCards from './StatCards';
import ActivityChart from './ActivityChart';
import ActionItemsPanel from './ActionItemsPanel';
import RecentActivityFeed from './RecentActivityFeed';
import VisibilityPanel from './VisibilityPanel';
import HypothesisPanel from './HypothesisPanel';
import { useDashboardData } from './useDashboardData';
import type { StatListItem } from './StatListSheet';
// #115: StatListSheet wiring (placeholder items — real content in #117/#118).
import StatListSheet from './StatListSheet';

/** #115: sheet-key state machine for the 4 dashboard stat cards. */
type DashboardSheetKey = 'projects' | 'tasks' | 'published' | 'visibility';

export default function DashboardView() {
  const { t, cls, lang } = useTheme();
  const { navigateTo } = useView();
  const { currentUser, setCurrentProject } = useAppState();
  const {
    stats,
    trend,
    actions,
    activities,
    visibilityChecks,
    hypothesisRules,
    projects,
    loading,
  } = useDashboardData();

  // #115: view-layer sheet state (local useState, no new hook).
  const [openSheet, setOpenSheet] = useState<DashboardSheetKey | null>(null);

  // #117: close the current sheet (used by empty-state CTAs before navigating).
  const closeSheet = () => setOpenSheet(null);

  // #115: the hook returns plain stats; the view attaches onClick handlers by
  // index (the hook always emits stats in a stable order: projects, tasks,
  // published, visibility). value=0 cards stay clickable (empty state handled
  // inside the sheet — real content arrives in #117/#118).
  const statsWithClick = loading
    ? stats
    : stats.map((s, i) => {
        const key = (['projects', 'tasks', 'published', 'visibility'] as const)[i];
        return key ? { ...s, onClick: () => setOpenSheet(key) } : s;
      });

  const userName = currentUser?.userName?.trim();
  const greeting = userName
    ? (lang === 'zh' ? `你好，${userName}` : `Hello, ${userName}`)
    : t.greeting;

  // #117: build per-project rows for the 项目数 sheet. useDashboardData only
  // exposes the Project[] list (no per-project fact/entry counts), so the
  // secondary line shows the project's updated_at. Clicking selects the project
  // and deep-links into kbIngest's default profile tab.
  const projectItems: StatListItem[] = projects.map((p) => ({
    id: p.id,
    primary: p.name,
    secondary: p.updated_at,
    trailing: <Badge variant="secondary">{p.updated_at}</Badge>,
    onClick: () => {
      setCurrentProject(p);
      navigateTo('kbIngest', { projectId: p.id });
    },
  }));

  return (
    <div className="space-y-6 pb-8">
      <div>
        <h1 className={cn('text-3xl font-bold tracking-tight', cls('text-gray-900', 'text-white'))}>
          {greeting}
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {t.dashboardSubtitle}
        </p>
      </div>

      <StatCards stats={statsWithClick} loading={loading} />

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
        <div className="xl:col-span-2">
          <ActivityChart data={trend} loading={loading} />
        </div>
        <ActionItemsPanel items={actions} loading={loading} />
      </div>

      <RecentActivityFeed items={activities} loading={loading} />

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        <VisibilityPanel checks={visibilityChecks} loading={loading} />
        <HypothesisPanel rules={hypothesisRules} loading={loading} />
      </div>

      {/* #117: projects sheet — per-project rows, click → setCurrentProject + kbIngest. */}
      <StatListSheet
        open={openSheet === 'projects'}
        onOpenChange={(o) => !o && setOpenSheet(null)}
        title={t.statSheetProjectsTitle ?? '项目列表'}
        subtitle={projects.length > 0 ? t.statSheetAcrossProjects.replace('{n}', String(projects.length)) : undefined}
        items={projectItems}
        empty={{
          message: t.statSheetNoProjects ?? '暂无项目',
          cta: (
            <Button
              size="sm"
              onClick={() => {
                closeSheet();
                navigateTo('kbCreate', { reset: true });
              }}
            >
              {t.statSheetCreateProject ?? '新建项目'}
            </Button>
          ),
        }}
      />
      {/* #118 fills content for the 3 read-only cards below. */}
      <StatListSheet
        open={openSheet === 'tasks'}
        onOpenChange={(o) => !o && setOpenSheet(null)}
        title={t.statSheetTasksTitle ?? '生成任务'}
        items={[]}
      />
      <StatListSheet
        open={openSheet === 'published'}
        onOpenChange={(o) => !o && setOpenSheet(null)}
        title={t.statSheetPublishedTitle ?? '已发布内容'}
        items={[]}
      />
      <StatListSheet
        open={openSheet === 'visibility'}
        onOpenChange={(o) => !o && setOpenSheet(null)}
        title={t.statSheetVisibilityTitle ?? '可见性检查'}
        items={[]}
      />
    </div>
  );
}
