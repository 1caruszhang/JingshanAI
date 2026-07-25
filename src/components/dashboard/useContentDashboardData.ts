import { useEffect, useState } from 'react';
import { projectService } from '../../services/projectService';
import { draftService } from '../../services/draftService';
import { publishService } from '../../services/publishService';
import type {
  KnowledgeEntry,
  EnterpriseFact,
  AgentArtifact,
  PublishRecord,
  Project,
} from '../../types/domain';
import type { KbAsset, KbHealth, StatCardItem } from './useDashboardData';
import { buildKbHealth, buildKbAssets } from './useDashboardData';
// #128: shared per-project KB aggregation (entries + facts per project).
// Extracted to break what would otherwise be a circular import between this
// hook and useDashboardData.
import { loadProjectKbStats, type ProjectKbStat } from './projectKbStats';

export interface ContentDashboardData {
  stats: StatCardItem[];
  kbHealth: KbHealth;
  kbAssets: KbAsset[];
  /** #103: Confirmed facts for coverage-based health panel. */
  confirmedFacts: EnterpriseFact[];
  projectStats: ProjectKbStat[];
  /** #115: raw arrays for downstream stat-sheet tickets (#117/#118). */
  drafts: AgentArtifact[];
  publishes: PublishRecord[];
  loading: boolean;
}

export function useContentDashboardData(): ContentDashboardData {
  const [loading, setLoading] = useState(true);
  const [stats, setStats] = useState<StatCardItem[]>([]);
  const [kbHealth, setKbHealth] = useState<KbHealth>({ health: 0, indexed: 0, pending: 0 });
  const [kbAssets, setKbAssets] = useState<KbAsset[]>([]);
  const [confirmedFacts, setConfirmedFacts] = useState<EnterpriseFact[]>([]);
  const [projectStats, setProjectStats] = useState<ProjectKbStat[]>([]);
  // #115: expose raw arrays for downstream stat-sheet tickets (#117/#118).
  const [drafts, setDrafts] = useState<AgentArtifact[]>([]);
  const [publishes, setPublishes] = useState<PublishRecord[]>([]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);

    async function load() {
      try {
        // #137: projectService.getAll() is the top-level IPC that gates
        // everything else — if it rejects (any Electron IPC error), the
        // downstream Promise.all never runs and setStats never executes,
        // leaving stats=[] so StatCards renders its non-clickable EmptyState
        // placeholder. Catch it so projects degrades to [] and setStats still
        // emits four value=0 clickable cards (spec #113 "value=0 仍可点不置灰").
        // draftService/publishService below already `.catch(() => [])`
        // individually, and loadProjectKbStats is internally defensive (#128).
        let projects: Project[] = [];
        try {
          projects = await projectService.getAll();
        } catch {
          projects = [];
        }

        // 跨项目聚合 KB + 内容生产资产
        const [projectKbStats, drafts, publishes] = await Promise.all([
          loadProjectKbStats(projects),
          draftService.getAll().catch(() => [] as AgentArtifact[]),
          publishService.getAll().catch(() => [] as PublishRecord[]),
        ]);

        if (cancelled) return;

        const allEntries: KnowledgeEntry[] = projectKbStats.flatMap((s) => s.entries);
        const allFacts: EnterpriseFact[] = projectKbStats.flatMap((s) => s.facts);
        const publishedCount = publishes.filter((p) => p.status === 'published').length;

        setStats([
          { label: '知识条目', value: String(allEntries.length), trend: 'up' as const },
          { label: '企业事实', value: String(allFacts.length), trend: 'up' as const },
          { label: '稿件', value: String(drafts.length), trend: 'up' as const },
          { label: '已发布', value: String(publishedCount), trend: publishedCount > 0 ? ('up' as const) : ('down' as const) },
        ]);

        setKbHealth(buildKbHealth(allEntries));
        setKbAssets(buildKbAssets(allEntries));
        setConfirmedFacts(allFacts.filter((f) => f.status === 'confirmed'));
        setProjectStats(projectKbStats);
        // #115: raw arrays already loaded above — surface them for stat-sheet tickets.
        setDrafts(drafts);
        setPublishes(publishes);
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
  }, []);

  return { stats, kbHealth, kbAssets, confirmedFacts, projectStats, drafts, publishes, loading };
}
