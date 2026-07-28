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
import type { TaskStatus } from '../../types/domain';
import { i18n } from '../../lib/i18n';

/** #115: sheet-key state machine for the 4 dashboard stat cards. */
type DashboardSheetKey = 'projects' | 'tasks' | 'published' | 'visibility';

/** #118: theme string table (zh shape is the canonical key set for both langs). */
type ThemeStrings = typeof i18n.zh;

/** #118: compact MM-DD formatter (mirrors useDashboardData's private formatDateLabel). */
function formatStatDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${month}-${day}`;
}

/**
 * #118: zh/en status label mapper via the theme's i18n lookup. Maps the raw
 * TaskStatus union values to user-facing labels so trailing badges and
 * secondary lines read naturally in both languages.
 * #158/T5: publishStatusLabel 已移除（已发布渲染整体迁到 DistributionResultsView）。
 */
function taskStatusLabel(status: TaskStatus, t: ThemeStrings): string {
  // #124/T4: planning / waiting_approval / waiting_external_result 已从 TaskStatus
  // 退役（从未被任何代码写过）。map 同步收窄。
  const map: Record<TaskStatus, string> = {
    created: t.statSheetStatusCreated,
    running: t.statSheetStatusRunning,
    waiting_user_input: t.statSheetStatusWaitingUserInput,
    paused: t.statSheetStatusPaused,
    retrying: t.statSheetStatusRetrying,
    completed: t.statSheetStatusCompleted,
    failed: t.statSheetStatusFailed,
    cancelled: t.statSheetStatusCancelled,
  };
  return map[status] ?? status;
}

export default function DashboardView() {
  const { t, cls, lang } = useTheme();
  const { navigateTo } = useView();
  const { currentUser, setCurrentProject, currentProject } = useAppState();
  const {
    stats,
    trend,
    actions,
    activities,
    visibilityChecks,
    hypothesisRules,
    projects,
    // #128: per-project KB stats (entries + facts per project) — fills the
    // spec #117 gap where 项目数 rows only showed "更新于 {date}".
    projectStats,
    tasks,
    publishes,
    visibilityChecksRaw,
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
  // #158/T5: 已发布卡片不再开扁平 sheet，而是导航到时间轴结果视图
  // （distributionResults），带 projectId 参数供历史回看该项目所有发布记录。
  // #193/T5: 待审批计数——waiting_user_input 任务数，注入 tasks stat 卡片角标。
  // 提前算（statsWithClick 在下方用到）；tasks 来自 useDashboardData（hook 返回，已可用）。
  const pendingCount = tasks.filter((tk) => tk.status === 'waiting_user_input').length;

  const statsWithClick = loading
    ? stats
    : stats.map((s, i) => {
        const key = (['projects', 'tasks', 'published', 'visibility'] as const)[i];
        if (!key) return s;
        if (key === 'published') {
          return {
            ...s,
            onClick: () =>
              navigateTo('distributionResults', {
                ...(currentProject ? {projectId: currentProject.id} : {}),
              }),
          };
        }
        // #193/T5: tasks 卡片注入待审批角标（waiting_user_input 计数）
        if (key === 'tasks' && pendingCount > 0) {
          return {
            ...s,
            onClick: () => setOpenSheet(key),
            badge: {count: pendingCount, tone: 'amber' as const},
          };
        }
        return {...s, onClick: () => setOpenSheet(key)};
      });

  const userName = currentUser?.userName?.trim();
  const greeting = userName
    ? (lang === 'zh' ? `你好，${userName}` : `Hello, ${userName}`)
    : t.greeting;

  // #128: build per-project rows for the 项目数 sheet, now with per-project
  // KB counts (entries + confirmed facts). Satisfies spec #117's "项目名 +
  // 该项目的数量 + chevron". Phrasing reuses the same i18n keys as the
  // content-dashboard sheets (statSheetFactsConfirmedSuffix /
  // statSheetEntriesCountSuffix) for cross-sheet consistency. The trailing
  // badge shows confirmed-facts count — same signal the 企业事实 sheet leads
  // with. Clicking still selects the project and deep-links into kbIngest.
  // Falls back to "更新于 {date}" only if per-project stats haven't loaded.
  const projectStatsById = new Map(projectStats.map((s) => [s.project.id, s]));
  const projectItems: StatListItem[] = projects.map((p) => {
    const stat = projectStatsById.get(p.id);
    const confirmedFacts = stat ? stat.facts.filter((f) => f.status === 'confirmed').length : 0;
    const entriesCount = stat?.entries.length ?? 0;
    const secondary = stat
      ? `${confirmedFacts} ${t.statSheetFactsConfirmedSuffix ?? '条已确认'} · ${entriesCount} ${t.statSheetEntriesCountSuffix ?? '条'}`
      : (t.statSheetUpdatedAt ?? '更新于 {date}').replace('{date}', formatStatDate(p.updated_at));
    return {
      id: p.id,
      primary: p.name,
      secondary,
      trailing: stat ? <Badge variant="secondary">{confirmedFacts}</Badge> : undefined,
      onClick: () => {
        setCurrentProject(p);
        navigateTo('kbIngest', { projectId: p.id });
      },
    };
  });

  // #193/T5: tasks sheet 行加 onClick → navigateTo('aiAgent',{taskId,sessionId})，
  // 复用 ChatInterface.tsx 已 watch viewParams.taskId 的 AgentTaskProgress。
  // waiting_user_input 任务行的 trailing badge 用 amber 色突出（其余 secondary）。
  // 单向只读：不在此审批，审批仍走 chat 的 InterruptApprovalCard（不翻 #187 单入口）。
  const taskItems: StatListItem[] = tasks.map((task) => {
    const label = taskStatusLabel(task.status, t);
    const isPending = task.status === 'waiting_user_input';
    return {
      id: task.id,
      primary: task.title ?? task.user_goal.slice(0, 30),
      secondary: `${formatStatDate(task.created_at)} · ${label}`,
      trailing: isPending ? (
        <Badge className="bg-amber-500 text-white hover:bg-amber-500">{label}</Badge>
      ) : (
        <Badge variant="secondary">{label}</Badge>
      ),
      onClick: () => {
        closeSheet();
        navigateTo('aiAgent', {
          taskId: task.id,
          ...(task.session_id ? {sessionId: task.session_id} : {}),
        });
      },
    };
  });

  // #158/T5: 已发布卡片不再开扁平 sheet——已发布记录的渲染整体迁到
  // DistributionResultsView（时间轴）。publishedItems / publishStatusLabel 不再
  // 需要在此处构造，保持本视图精简。

  const visibilityItems: StatListItem[] = visibilityChecksRaw.map((c) => {
    const hit = !!(c.mentioned || c.cited);
    return {
      id: c.id,
      primary: c.query ?? (t.statSheetUntitledQuery ?? '未命名查询'),
      secondary: `${c.target_engine ?? (t.statSheetDefaultEngine ?? '豆包')} · ${hit ? (t.statSheetVisibilityHit ?? '命中') : (t.statSheetVisibilityMiss ?? '未命中')}`,
      trailing: <Badge variant="secondary">{c.rank ?? '-'}</Badge>,
    };
  });

  // #118: shared empty state when currentProject is null — "选择项目" CTA
  // reuses the 'projects' sheet (closes this sheet, opens projects list).
  const selectProjectEmpty = {
    message: t.statSheetSelectProjectFirst ?? '请先选择项目',
    cta: (
      <Button size="sm" onClick={() => setOpenSheet('projects')}>
        {t.statSheetSelectProject ?? '选择项目'}
      </Button>
    ),
  };

  // #118: per-card zero-state. 生成任务=0 → 去 Agent CTA; others → plain message.
  const tasksEmpty = currentProject
    ? {
        message: t.statSheetNoTasks ?? '暂无生成任务',
        cta: (
          <Button
            size="sm"
            onClick={() => {
              closeSheet();
              navigateTo('aiAgent');
            }}
          >
            {t.statSheetGoAgent ?? '去 Agent 发起任务'}
          </Button>
        ),
      }
    : selectProjectEmpty;
  // #158/T5: publishedEmpty 已随已发布 sheet 一并退役（导航到 distributionResults）。
  const visibilityEmpty = currentProject
    ? { message: t.statSheetNoVisibility ?? '暂无可见性命中' }
    : selectProjectEmpty;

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
      {/* #118: 3 read-only sheets for current-project cards (items have no
          onClick → StatListSheet renders plain <div> rows, no chevron). */}
      <StatListSheet
        open={openSheet === 'tasks'}
        onOpenChange={(o) => !o && setOpenSheet(null)}
        title={t.statSheetTasksTitle ?? '生成任务'}
        subtitle={currentProject ? t.statSheetCurrentProject.replace('{name}', currentProject.name) : undefined}
        items={taskItems}
        empty={tasksEmpty}
      />
      <StatListSheet
        open={openSheet === 'visibility'}
        onOpenChange={(o) => !o && setOpenSheet(null)}
        title={t.statSheetVisibilityTitle ?? '可见性检查'}
        subtitle={currentProject ? t.statSheetCurrentProject.replace('{name}', currentProject.name) : undefined}
        items={visibilityItems}
        empty={visibilityEmpty}
      />
    </div>
  );
}
