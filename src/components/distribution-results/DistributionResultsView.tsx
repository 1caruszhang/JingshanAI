/**
 * DistributionResultsView — 分发结果时间轴视图（#158/T5）。
 *
 * 仪表盘「已发布」卡片点击后导航到此视图（升级原 StatListSheet 扁平列表）。
 * 数据源：publishService.getByProject(projectId) 拉该项目所有 publish_records，
 * 按 created_at 排序。复用 T3 抽出的 DistributionTimeline 组件。
 *
 * 行为（spec #158 AC）：
 *  1. 时间轴按 created_at 倒序显示该项目所有发布记录
 *  2. 每节点：渠道名 + 状态 badge + 时间戳（复用 DistributionTimeline）
 *  3. publishing/pending 节点 5s 轮询 publish:status，命中终态停止
 *  4. failed/rejected 节点可展开显示 reason（T3 已实现；历史记录 reason 不持久化，
 *     仅本次会话新建的失败节点携带）
 *  5. 顶部「按文章筛选」下拉（可选）：选某文章只看它的发布记录
 *
 * 内部细节隔离（spec #153）：order_sn / resource_id / preview_url 永不渲染。
 */
import {useEffect, useMemo, useRef, useState} from 'react';
import {cn} from '@/lib/utils';
import {useTheme} from '@/hooks/use-theme';
import {useView} from '@/context/ViewContext';
import {useAppState} from '@/context/AppStateContext';
import {Button} from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {Skeleton} from '@/components/ui/skeleton';
import {EmptyState} from '@/components/ui/empty-state';
import {
  ArrowLeft,
  FolderOpen,
  Loader2,
  Send,
} from 'lucide-react';
import {articleApi, publishApi} from '@/lib/electron-api';
import {publishService} from '@/services/publishService';
import DistributionTimeline, {type TimelineNode} from '@/components/distribution-plaza/DistributionTimeline';
import type {
  AgentArtifact,
  ArticleArtifactMeta,
  PublishRecord,
} from '@/types/domain';

/** 轮询间隔：spec #158 AC「5s 轮询」（与 DistributionPlazaView 同步）。 */
const POLL_INTERVAL_MS = 5_000;

/** 文章下拉 value：'' 表示「全部文章」。 */
const ALL_ARTICLES_VALUE = '__all__';

/** approved 文章（articleApi.list 返回的 artifact + meta 元组）。 */
interface ArticleOption {
  artifact: AgentArtifact;
  meta: ArticleArtifactMeta | undefined;
}

/** PublishRecord → TimelineNode 映射（复用 DistributionTimeline 的契约）。 */
function toTimelineNode(rec: PublishRecord): TimelineNode {
  return {
    recordId: rec.id,
    channelName: rec.channel_name ?? rec.publish_title ?? `#${rec.id}`,
    status: rec.status,
    // 历史记录无 reason 持久化（publish:run 的 reason 仅在响应中返回，不落库）；
    // 仅当本次会话新建节点时携带。这里从 DB 读出的节点 reason 留空。
    reason: undefined,
    publishedAt: rec.published_at ?? null,
    createdAt: rec.created_at ?? null,
  };
}

/** 对齐 DashboardView 的 active-status 判定：非终态都视为活跃。 */
function isActive(status: PublishRecord['status']): boolean {
  return status === 'publishing' || status === 'pending';
}

export default function DistributionResultsView() {
  const {t, cls} = useTheme();
  const {navigateTo} = useView();
  const {currentProject} = useAppState();

  // ── 数据状态 ────────────────────────────────────────────────────────────
  const [loading, setLoading] = useState(true);
  const [records, setRecords] = useState<PublishRecord[]>([]);
  const [articles, setArticles] = useState<ArticleOption[]>([]);
  const [loadingArticles, setLoadingArticles] = useState(false);
  const [selectedArticleId, setSelectedArticleId] = useState<string>(ALL_ARTICLES_VALUE);

  // 轮询 timer 句柄（对齐 DistributionPlazaView 的 pollingRef 模式）
  const pollingRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const nodesRef = useRef<TimelineNode[]>([]);
  nodesRef.current = useMemo(
    () => records.map(toTimelineNode),
    [records],
  );

  // ── 拉取发布记录（projectId 变化时重拉） ───────────────────────────────
  useEffect(() => {
    if (!currentProject) {
      setRecords([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const data = await publishService.getByProject(currentProject.id);
        if (!cancelled) setRecords(data);
      } catch {
        if (!cancelled) setRecords([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [currentProject?.id]);

  // ── 拉取项目内所有文章（用于筛选下拉） ─────────────────────────────────
  useEffect(() => {
    if (!currentProject) {
      setArticles([]);
      return;
    }
    let cancelled = false;
    (async () => {
      setLoadingArticles(true);
      try {
        const list = await articleApi.list(currentProject.id);
        if (!cancelled) setArticles(list as ArticleOption[]);
      } catch {
        if (!cancelled) setArticles([]);
      } finally {
        if (!cancelled) setLoadingArticles(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [currentProject?.id]);

  // ── 按文章筛选（可选） ──────────────────────────────────────────────────
  const filteredRecords = useMemo(() => {
    if (selectedArticleId === ALL_ARTICLES_VALUE) return records;
    const id = Number(selectedArticleId);
    return records.filter((r) => r.artifact_id === id);
  }, [records, selectedArticleId]);

  // ── 5s 轮询 publishing/pending 节点（命中终态停） ───────────────────────
  // 模式对齐 DistributionPlazaView：依赖 records，任一活跃节点启 interval，
  // 全部终态自清。每 tick 通过 ref 读最新活跃 id 集合。
  useEffect(() => {
    const hasActive = records.some((r) => isActive(r.status));
    if (!hasActive) {
      if (pollingRef.current) {
        clearInterval(pollingRef.current);
        pollingRef.current = null;
      }
      return;
    }

    pollingRef.current = setInterval(async () => {
      const activeIds = nodesRef.current
        .filter((n) => isActive(n.status))
        .map((n) => n.recordId);
      if (activeIds.length === 0) return;
      try {
        const results = await Promise.all(
          activeIds.map((id) => publishApi.status(id).catch(() => null)),
        );
        const map = new Map<number, PublishRecord | null>();
        results.forEach((r, i) => map.set(activeIds[i], r));
        setRecords((curr) =>
          curr.map((rec) => {
            const updated = map.get(rec.id);
            if (!updated) return rec;
            // 仅终态覆盖（避免中间态查询覆盖本地乐观态）；非终态保留本地状态。
            if (
              updated.status === 'published' ||
              updated.status === 'failed' ||
              updated.status === 'rejected'
            ) {
              return updated;
            }
            return rec;
          }),
        );
      } catch {
        // 轮询失败静默——下次 tick 重试（对齐 DistributionPlazaView 注释）
      }
    }, POLL_INTERVAL_MS);

    return () => {
      if (pollingRef.current) {
        clearInterval(pollingRef.current);
        pollingRef.current = null;
      }
    };
  }, [records]);

  // ── 时间轴节点（filteredRecords 顺序） ──────────────────────────────────
  const timelineNodes = useMemo(
    () => filteredRecords.map(toTimelineNode),
    [filteredRecords],
  );

  const filteredArticleCount = useMemo(() => {
    // 仅展示有发布记录的文章（避免下拉里出现一篇都没有的候选）
    const articleIds = new Set(records.map((r) => r.artifact_id));
    return articles.filter((a) => articleIds.has(a.artifact.id));
  }, [articles, records]);

  return (
    <div className="space-y-6 pb-8">
      {/* 标题 + 返回 */}
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div className="flex items-start gap-3">
          <Button
            variant="ghost"
            size="sm"
            className="mt-1 gap-1 px-2"
            onClick={() => navigateTo('dashboard')}
          >
            <ArrowLeft className="w-4 h-4" />
            {t.distributionResultsBack ?? '返回'}
          </Button>
          <div>
            <h1 className={cn('text-3xl font-bold tracking-tight', cls('text-gray-900', 'text-white'))}>
              {t.distributionResultsTitle ?? '分发结果'}
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {t.distributionResultsSubtitle ?? '查看本项目所有发布记录，按时间倒序排列。'}
            </p>
          </div>
        </div>
      </div>

      {!currentProject ? (
        <section
          className={cn(
            'p-6 rounded-xl border text-center',
            cls('bg-white border-gray-200/50', 'bg-[#1c1c1f] border-white/5'),
          )}
        >
          <FolderOpen className={cn('w-8 h-8 mx-auto mb-2', cls('text-gray-400', 'text-zinc-500'))} />
          <p className={cn('text-sm', cls('text-gray-500', 'text-zinc-400'))}>
            {t.distributionPlazaSelectProjectHint ?? '请先在侧栏选择项目'}
          </p>
        </section>
      ) : (
        <>
          {/* 按文章筛选（可选） */}
          <section
            className={cn(
              'p-4 rounded-xl border',
              cls('bg-white border-gray-200/50', 'bg-[#1c1c1f] border-white/5'),
            )}
          >
            <label
              className={cn(
                'block text-xs font-medium mb-2',
                cls('text-gray-600', 'text-zinc-300'),
              )}
            >
              {t.distributionResultsArticleFilter ?? '按文章筛选'}
            </label>
            {loadingArticles ? (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="w-3 h-3 animate-spin" />
                {t.agentPlazaChannelsLoading ?? '加载中…'}
              </div>
            ) : filteredArticleCount.length === 0 ? (
              <p className={cn('text-xs', cls('text-gray-500', 'text-zinc-400'))}>
                {t.distributionResultsArticleFilterEmpty ?? '暂无可筛选的文章'}
              </p>
            ) : (
              <Select value={selectedArticleId} onValueChange={setSelectedArticleId}>
                <SelectTrigger className="w-full">
                  <SelectValue
                    placeholder={t.distributionResultsArticleFilterAll ?? '全部文章'}
                  />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL_ARTICLES_VALUE}>
                    {t.distributionResultsArticleFilterAll ?? '全部文章'}
                  </SelectItem>
                  {filteredArticleCount.map((a) => (
                    <SelectItem key={a.artifact.id} value={String(a.artifact.id)}>
                      {a.artifact.title ?? `#${a.artifact.id}`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </section>

          {/* 时间轴 */}
          <section
            className={cn(
              'p-4 rounded-xl border min-h-[200px]',
              cls('bg-white border-gray-200/50', 'bg-[#1c1c1f] border-white/5'),
            )}
          >
            {loading ? (
              <div className="space-y-2">
                {Array.from({length: 4}).map((_, i) => (
                  <Skeleton key={i} className="h-14 rounded-xl" />
                ))}
              </div>
            ) : timelineNodes.length === 0 ? (
              <div className="py-8 flex justify-center">
                <EmptyState
                  icon={<Send className="w-8 h-8" />}
                  title={
                    selectedArticleId === ALL_ARTICLES_VALUE
                      ? (t.distributionResultsEmpty ?? '暂无发布记录')
                      : (t.distributionResultsEmptyForArticle ?? '该文章暂无发布记录')
                  }
                />
              </div>
            ) : (
              <DistributionTimeline nodes={timelineNodes} />
            )}
          </section>
        </>
      )}
    </div>
  );
}
