import { useEffect, useState } from 'react';
import { useAppState } from '../../context/AppStateContext';
import { projectService } from '../../services/projectService';
import { knowledgeBaseService } from '../../services/knowledgeBaseService';
import { factService } from '../../services/factService';
import { agentTaskService } from '../../services/agentTaskService';
import { publishService } from '../../services/publishService';
import { visibilityService } from '../../services/visibilityService';
import { reflectionService } from '../../services/reflectionService';
import { draftService } from '../../services/draftService';
import type {
  KnowledgeEntry,
  EnterpriseFact,
  AgentTask,
  PublishRecord,
  VisibilityCheck,
  ReflectionHypothesis,
  AgentArtifact,
  Project,
} from '../../types/domain';
import type { VisibilityCheckItem } from './VisibilityPanel';
import type { HypothesisItem } from './HypothesisPanel';
import type { ActionItem, ActivityItem } from '../../types/domain';
import { detectFileType, extractFileName, type FileType } from '../../lib/fileType';
// #128: shared per-project KB aggregation — used to give the 项目数 sheet a
// per-project entries/facts count (the spec #117 gap). Same helper as
// useContentDashboardData; imported from a leaf module to avoid a circular
// import between the two hooks.
import { loadProjectKbStats, type ProjectKbStat } from './projectKbStats';

export interface KbAsset {
  name: string;
  status: 'indexed' | 'pending';
  words: number;
  /** #104: coarse file-type bucket for the colored badge (undefined when unknown). */
  fileType?: FileType;
  /** #104: 'text' for manually-pasted entries, 'file' for uploaded documents. */
  sourceType: 'text' | 'file';
}

export interface KbHealth {
  health: number;
  indexed: number;
  pending: number;
}

export interface StatCardItem {
  label: string;
  value: string;
  change?: string;
  trend?: 'up' | 'down';
  /** #115: optional click handler — present => card renders as a clickable button opening a StatListSheet. */
  onClick?: () => void;
  /**
   * #193/T5: optional右上角角标（待办徽标），用于"生成任务"卡片显示 waiting_user_input 计数。
   * count<=0 时卡片不渲染角标。tone 控制颜色语义（amber=待审批/告警）。
   */
  badge?: {count: number; tone?: 'amber' | 'primary'};
}

function countWords(text: string | null): number {
  if (!text) return 0;
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  const cnCount = (trimmed.match(/[一-龥]/g) ?? []).length;
  const enCount = (trimmed.match(/[a-zA-Z0-9_]+/g) ?? []).length;
  return cnCount + enCount;
}

export function buildKbHealth(entries: KnowledgeEntry[]): KbHealth {
  const indexed = entries.filter((e) => e.status === 'indexed').length;
  const pending = entries.filter((e) => e.status === 'pending').length;
  const total = entries.length;
  const health = total === 0 ? 0 : Math.round((indexed / total) * 100);
  return { health, indexed, pending };
}

export function buildKbAssets(entries: KnowledgeEntry[]): KbAsset[] {
  return entries.slice(0, 5).map((entry) => {
    // #104: prefer the actual uploaded file name over the user-supplied title.
    const fileName = extractFileName(entry.source_file_path);
    const isText = entry.source_type === 'text';
    return {
      name: fileName ?? entry.title,
      status: entry.status === 'indexed' ? 'indexed' : 'pending',
      words: countWords(entry.content),
      fileType: isText ? undefined : detectFileType(entry.source_file_path),
      sourceType: isText ? 'text' : 'file',
    };
  });
}

function formatDateLabel(iso: string): string {
  const d = new Date(iso);
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${month}-${day}`;
}

function buildTrend(tasks: AgentTask[]): { date: string; value: number }[] {
  if (tasks.length === 0) return [];
  const counts = new Map<string, number>();
  const sorted = [...tasks].sort((a, b) =>
    new Date(a.created_at).getTime() - new Date(b.created_at).getTime(),
  );
  const last = sorted.slice(-8);
  for (const t of last) {
    const label = formatDateLabel(t.created_at);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return Array.from(counts.entries()).map(([date, value]) => ({date, value}));
}

function buildActions(
  facts: EnterpriseFact[],
  drafts: AgentArtifact[],
): ActionItem[] {
  const items: ActionItem[] = [];
  const pendingFacts = facts.filter((f) => f.status === 'candidate');
  if (pendingFacts.length > 0) {
    items.push({
      id: 'pending-facts',
      title: `${pendingFacts.length} 条事实待确认`,
      description: '请审阅候选企业事实',
      priority: 'high',
      done: false,
    });
  }
  const draftArtifacts = drafts.filter((a) => a.status === 'draft');
  if (draftArtifacts.length > 0) {
    items.push({
      id: 'pending-drafts',
      title: `${draftArtifacts.length} 篇草稿待审阅`,
      description: 'Agent 生成的草稿等待人工确认',
      priority: 'medium',
      done: false,
    });
  }
  return items;
}

function buildActivities(
  tasks: AgentTask[],
  publishes: PublishRecord[],
): ActivityItem[] {
  const taskItems: ActivityItem[] = tasks.slice(0, 3).map((t) => ({
    id: `task-${t.id}`,
    title: `Agent 任务 ${t.title ?? t.user_goal.slice(0, 20)}`,
    time: formatDateLabel(t.created_at),
    type: 'run',
  }));
  const publishItems: ActivityItem[] = publishes.slice(0, 3).map((p) => ({
    id: `pub-${p.id}`,
    title: `发布到 ${p.platform}`,
    time: formatDateLabel(p.created_at),
    type: 'publish',
  }));
  return [...taskItems, ...publishItems].slice(0, 5);
}

function buildVisibilityChecks(checks: VisibilityCheck[]): VisibilityCheckItem[] {
  return checks.slice(0, 5).map((c) => {
    let status: VisibilityCheckItem['status'] = 'pending';
    if (c.mentioned || c.cited) status = 'hit';
    else if (c.checked_at) status = 'miss';
    return {
      id: String(c.id),
      query: c.query ?? '',
      platform: '豆包助手',
      rank: c.rank,
      status,
    };
  });
}

function buildHypotheses(hypotheses: ReflectionHypothesis[]): HypothesisItem[] {
  return hypotheses.slice(0, 5).map((h) => ({
    id: String(h.id),
    rule: h.content.slice(0, 60),
    scope: h.scope,
    status: h.status === 'active' ? 'active' : 'draft',
  }));
}

export function useDashboardData() {
  const { currentProject } = useAppState();
  const [loading, setLoading] = useState(true);
  const [stats, setStats] = useState<StatCardItem[]>([]);
  const [trend, setTrend] = useState<{date: string; value: number}[]>([]);
  const [actions, setActions] = useState<ActionItem[]>([]);
  const [activities, setActivities] = useState<ActivityItem[]>([]);
  const [visibilityChecks, setVisibilityChecks] = useState<VisibilityCheckItem[]>([]);
  const [hypothesisRules, setHypothesisRules] = useState<HypothesisItem[]>([]);
  // #115: expose raw loaded arrays for downstream stat-sheet tickets (#117/#118).
  const [projects, setProjects] = useState<Project[]>([]);
  // #128: per-project KB stats (entries + facts per project) for the 项目数
  // sheet — mirrors useContentDashboardData's projectStats shape.
  const [projectStats, setProjectStats] = useState<ProjectKbStat[]>([]);
  const [tasks, setTasks] = useState<AgentTask[]>([]);
  const [publishes, setPublishes] = useState<PublishRecord[]>([]);
  // review-fixup: `drafts` is consumed locally by buildActions but no caller
  // destructured the hook's `drafts` field, so it isn't lifted to state.
  const [visibilityChecksRaw, setVisibilityChecksRaw] = useState<VisibilityCheck[]>([]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);

    async function load() {
      try {
        // #137: every top-level IPC gets its own try/catch so a single
        // rejection degrades that branch to an empty/0 default instead of
        // aborting the whole load(). Without this, any one reject (e.g. an
        // Electron main-process IPC error) jumps straight to `finally`, the
        // `setStats(...)` below never runs, `stats` stays [], and StatCards
        // renders its non-clickable EmptyState placeholder — violating spec
        // #113's "value=0 仍可点不置灰" (cards should ALWAYS render). The
        // currentProject-scoped IPCs already had individual try/catch.
        let projects: Project[] = [];
        try {
          projects = await projectService.getAll();
        } catch {
          projects = [];
        }
        const projectCount = projects.length;

        // #128: kick off the per-project KB aggregate (entries + facts per
        // project) in parallel with the currentProject-scoped loads below.
        // Independent of currentProject — the 项目数 card is global. Same
        // shape as useContentDashboardData.projectStats. Each per-project IPC
        // is .catch-ed inside loadProjectKbStats, so a single failing project
        // can't break the aggregate.
        const projectKbStatsPromise = loadProjectKbStats(projects).catch(
          () => [] as ProjectKbStat[],
        );

        let facts: EnterpriseFact[] = [];
        let tasks: AgentTask[] = [];
        let publishes: PublishRecord[] = [];
        let checks: VisibilityCheck[] = [];
        let hypotheses: ReflectionHypothesis[] = [];
        let drafts: AgentArtifact[] = [];

        if (currentProject) {
          try {
            facts = await factService.getByProject(currentProject.id);
          } catch {
            facts = [];
          }
          try {
            tasks = await agentTaskService.getByProject(currentProject.id);
          } catch {
            tasks = [];
          }
          try {
            publishes = await publishService.getByProject(currentProject.id);
          } catch {
            publishes = [];
          }
          try {
            checks = await visibilityService.getByProject(currentProject.id);
          } catch {
            checks = [];
          }
          try {
            drafts = await draftService.getByProject(currentProject.id);
          } catch {
            drafts = [];
          }
        }

        // #128: collect the parallel per-project KB aggregate.
        const projectKbStats = await projectKbStatsPromise;

        try {
          hypotheses = await reflectionService.getAll();
        } catch {
          hypotheses = [];
        }

        if (cancelled) return;

        const publishedCount = publishes.filter((p) => p.status === 'published').length;
        const hitCount = checks.filter((c) => c.mentioned || c.cited).length;

        setStats([
          { label: '项目数', value: String(projectCount), change: projectCount > 0 ? 'live' : '0', trend: 'up' as const },
          { label: '生成任务', value: String(tasks.length), change: undefined, trend: 'up' as const },
          { label: '已发布', value: String(publishedCount), change: undefined, trend: publishedCount > 0 ? 'up' : 'down' },
          { label: '可见性命中', value: String(hitCount), change: undefined, trend: hitCount > 0 ? 'up' : 'down' },
        ]);

        setTrend(buildTrend(tasks));
        setActions(buildActions(facts, drafts));
        setActivities(buildActivities(tasks, publishes));
        setVisibilityChecks(buildVisibilityChecks(checks));
        setHypothesisRules(buildHypotheses(hypotheses));
        // #115: expose raw loaded arrays (no new IPC — reusing already-loaded data).
        setProjects(projects);
        // #128: per-project KB stats for the 项目数 sheet.
        setProjectStats(projectKbStats);
        setTasks(tasks);
        setPublishes(publishes);
        setVisibilityChecksRaw(checks);
      } finally {
        setTimeout(() => {
          if (!cancelled) setLoading(false);
        }, 300);
      }
    }

    load();
    return () => {
      cancelled = true;
    };
  }, [currentProject]);

  return {
    stats,
    trend,
    actions,
    activities,
    visibilityChecks,
    hypothesisRules,
    /** #115: raw arrays for downstream stat-sheet tickets (#117/#118). */
    projects,
    /** #128: per-project KB stats (entries + facts per project) for the 项目数 sheet. */
    projectStats,
    tasks,
    publishes,
    visibilityChecksRaw,
    loading,
  };
}
