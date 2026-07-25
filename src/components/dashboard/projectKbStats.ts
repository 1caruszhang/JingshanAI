/**
 * Shared per-project KB aggregation helper (#128).
 *
 * Both `useDashboardData` (项目数 sheet) and `useContentDashboardData`
 * (企业事实 / 知识条目 sheets) need the same per-project `{project, entries,
 * facts}` rollup. Extracted here to avoid copy-paste and to break what would
 * otherwise be a circular import (useContentDashboardData already imports
 * buildKbHealth/buildKbAssets from useDashboardData; importing
 * loadProjectKbStats back from useContentDashboardData into useDashboardData
 * would close that loop).
 *
 * Shape is identical to the inline `ProjectKbStat` previously declared in
 * useContentDashboardData.ts — kept stable so ContentDashboardView's
 * consumption is unchanged.
 */
import { knowledgeBaseService } from '../../services/knowledgeBaseService';
import { factService } from '../../services/factService';
import type {
  KnowledgeEntry,
  EnterpriseFact,
  Project,
} from '../../types/domain';

export interface ProjectKbStat {
  project: Project;
  entries: KnowledgeEntry[];
  facts: EnterpriseFact[];
}

/**
 * Per-project `Promise.all` of entries + facts. Each IPC is individually
 * `.catch`-ed so one failing project doesn't fail the whole aggregate
 * (mirrors the defensive pattern used elsewhere in the dashboard hooks).
 *
 * Concurrency: fan-out is bounded by the number of projects (typically single
 * digits). When callers already need `entries.length`/`facts` for every
 * project, this is the cheapest correct shape — no streaming, no batching.
 */
export async function loadProjectKbStats(
  projects: Project[],
): Promise<ProjectKbStat[]> {
  const results = await Promise.all(
    projects.map(async (project) => {
      const [entries, facts] = await Promise.all([
        knowledgeBaseService
          .getEntriesByProject(project.id)
          .catch(() => [] as KnowledgeEntry[]),
        factService
          .getByProject(project.id)
          .catch(() => [] as EnterpriseFact[]),
      ]);
      return { project, entries, facts };
    }),
  );
  return results;
}
