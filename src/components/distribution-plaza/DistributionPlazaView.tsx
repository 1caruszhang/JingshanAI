/**
 * 分发广场视图。
 *
 * T2（#155）：纯浏览（折叠面板 + 资源卡片）。
 * T3（#156）：广场内分发闭环——
 *   1. 选文章（已审核通过文章下拉）
 *   2. 多选资源（ResourcePicker，已选 N 个）
 *   3. 「分发所选」按钮调 publishApi.run（T1 IPC）→ 拿 results
 *   4. 内嵌 DistributionTimeline 渲染每个渠道节点
 *   5. publishing 节点 5s 轮询 publishApi.status，终态停止
 *
 * 数据源：
 *   - chaojimeijieApi.listResources（资源列表）
 *   - articleApi.list(currentProject.id) → filter review_status='approved'（文章下拉）
 *   - publishApi.run / publishApi.status（分发 + 轮询）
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
import {Tabs, TabsList, TabsTrigger} from '@/components/ui/tabs';
import {PenLine, ClipboardCheck, Send, Loader2, FolderOpen, ChevronRight} from 'lucide-react';
import {chaojimeijieApi, articleApi, publishApi} from '@/lib/electron-api';
import type {
  ChaojimeijieAnyResource,
  AgentArtifact,
  ArticleArtifactMeta,
  PublishRecord,
} from '@/types/domain';
import ResourcePicker from './ResourcePicker';
import DistributionTimeline, {type TimelineNode} from './DistributionTimeline';

/** 轮询间隔：spec #156 AC「5s 轮询」。 */
const POLL_INTERVAL_MS = 5_000;

/** approved 文章（articleApi.list 返回的 artifact + meta 元组）。 */
interface ArticleOption {
  artifact: AgentArtifact;
  meta: ArticleArtifactMeta | undefined;
}

export default function DistributionPlazaView() {
  const {t, cls} = useTheme();
  const {navigateTo} = useView();
  const {currentProject} = useAppState();

  // ── 资源数据 ────────────────────────────────────────────────────────────
  /** 当前 Tab（新闻媒体 / 自媒体）。切换时重新拉对应资源 + 清空选择。 */
  const [kind, setKind] = useState<'news' | 'we-media'>('news');
  const [loadingResources, setLoadingResources] = useState(true);
  const [resources, setResources] = useState<ChaojimeijieAnyResource[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  /** 当前展开的分组标签（面包屑用，由 ResourcePicker 上报）。 */
  const [activeGroupLabels, setActiveGroupLabels] = useState<string[]>([]);

  // ── 文章数据 ────────────────────────────────────────────────────────────
  const [articles, setArticles] = useState<ArticleOption[]>([]);
  const [loadingArticles, setLoadingArticles] = useState(false);
  const [selectedArticleId, setSelectedArticleId] = useState<string>('');

  // ── 资源选择 ────────────────────────────────────────────────────────────
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());

  // ── 分发状态 ────────────────────────────────────────────────────────────
  const [distributing, setDistributing] = useState(false);
  const [distributeError, setDistributeError] = useState<string | null>(null);
  const [timelineNodes, setTimelineNodes] = useState<TimelineNode[]>([]);

  // 轮询 timer 句柄（对齐 use-geoflow-status.ts 的 pollingRef 模式）
  const pollingRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // ── 拉取资源（按 kind 切换端点） ────────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoadingResources(true);
      setActiveGroupLabels([]);
      try {
        const data = await chaojimeijieApi.listResources({kind, page: 1, size: 200});
        if (cancelled) return;
        setResources(data.items);
        // total=0 视为「未配置/不可用」（对齐 T2 判定）
        setUnavailable(data.total === 0);
      } catch {
        if (cancelled) return;
        setUnavailable(true);
        setResources([]);
      } finally {
        if (!cancelled) setLoadingResources(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [kind]);

  // ── 拉取已审核通过的文章 ────────────────────────────────────────────────
  useEffect(() => {
    if (!currentProject) {
      setArticles([]);
      setSelectedArticleId('');
      return;
    }
    let cancelled = false;
    (async () => {
      setLoadingArticles(true);
      try {
        const list = await articleApi.list(currentProject.id);
        if (cancelled) return;
        // 只展示审核通过的文章（review_status='approved'）；其余态不可分发。
        const approved = (list as ArticleOption[]).filter(
          (a) => a.artifact?.review_status === 'approved',
        );
        setArticles(approved);
        // 切换项目时清空选择，避免跨项目错配
        setSelectedArticleId('');
      } catch {
        if (cancelled) return;
        setArticles([]);
        setSelectedArticleId('');
      } finally {
        if (!cancelled) setLoadingArticles(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [currentProject?.id]);

  // ── 切换资源选择 ────────────────────────────────────────────────────────
  const toggleSelect = (id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // ── 选中的文章对象 ──────────────────────────────────────────────────────
  const selectedArticle = useMemo(() => {
    if (!selectedArticleId) return null;
    return articles.find((a) => String(a.artifact.id) === selectedArticleId) ?? null;
  }, [articles, selectedArticleId]);

  // ── 选中的资源对象（用于构造 publishApi.run 入参 + 时间轴 channelName 映射） ──
  const selectedResources = useMemo(() => {
    return resources.filter((r) => selectedIds.has(r.id));
  }, [resources, selectedIds]);

  // ── 分发按钮可用性 ──────────────────────────────────────────────────────
  const canDistribute =
    !distributing &&
    Boolean(selectedArticle) &&
    Boolean(currentProject) &&
    selectedIds.size > 0;

  // ── 确认分发 ────────────────────────────────────────────────────────────
  const handleDistribute = async () => {
    setDistributeError(null);
    if (!selectedArticle || !currentProject) {
      setDistributeError(t.distributionPlazaNoArticleSelected ?? '请先选择要分发的文章');
      return;
    }
    if (selectedIds.size === 0) {
      setDistributeError(t.distributionPlazaNoSelection ?? '请选择至少一个媒体资源');
      return;
    }
    setDistributing(true);
    try {
      const result = await publishApi.run({
        artifactId: selectedArticle.artifact.id,
        projectId: currentProject.id,
        resources: selectedResources.map((r) => ({
          resourceId: r.id,
          name: r.name,
          // channelType 传数字 code 的 string 形式；handler 按 kind 重写为
          // 'chaojimeijie'（news）或 'chaojimeijie-we-media'（we-media）落库。
          channelType: String(r.kind === 'we-media' ? r.platform ?? '' : r.channelType ?? ''),
          price: r.price,
          kind: r.kind ?? 'news',
        })),
      });
      // 把 results map 成 timeline 节点。channelName 靠"分发时选中资源顺序 →
      // result 顺序"对齐：runPublishBatch 按 input.resources 顺序逐条建 record +
      // execute，results 顺序与 input.resources 一致。recordId 是 publish_records.id，
      // 不是 resource.id——所以不能直接用 idToName 反查，必须按下标对齐。
      const nodes: TimelineNode[] = result.results.map((r, i) => ({
        recordId: r.recordId,
        channelName: selectedResources[i]?.name ?? `#${r.recordId}`,
        status: r.status,
        reason: r.reason,
        publishedAt: null,
        createdAt: new Date().toISOString(),
      }));
      setTimelineNodes(nodes);
      // 清空选择（已分发，视觉上回到未选态；时间轴承载结果）
      setSelectedIds(new Set());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setDistributeError(msg || (t.distributionPlazaDistributeFailed ?? '分发失败，请重试'));
    } finally {
      setDistributing(false);
    }
  };

  // ── 轮询 publishing/pending 节点（5s tick，全部终态停） ──────────────────
  // 模式对齐 use-geoflow-status.ts：依赖 timelineNodes，任一活跃节点启 interval，
  // 全部终态自清。每 tick 通过 ref 读最新 nodes（避免闭包陈旧），只对活跃节点
  // 查 publishApi.status，命中终态更新对应节点；非终态保留本地乐观态。
  const nodesRef = useRef<TimelineNode[]>([]);
  nodesRef.current = timelineNodes;

  useEffect(() => {
    const hasActive = timelineNodes.some(
      (n) => n.status === 'publishing' || n.status === 'pending',
    );
    if (!hasActive) {
      // 无活跃节点：确保 timer 清掉（effect 重跑时 cleanup 已清，这里幂等兜底）
      if (pollingRef.current) {
        clearInterval(pollingRef.current);
        pollingRef.current = null;
      }
      return;
    }

    pollingRef.current = setInterval(async () => {
      // 从 ref 拿当前活跃节点 id（闭包不陈旧）
      const activeIds = nodesRef.current
        .filter((n) => n.status === 'publishing' || n.status === 'pending')
        .map((n) => n.recordId);
      if (activeIds.length === 0) return;
      try {
        const records = await Promise.all(
          activeIds.map((id) => publishApi.status(id).catch(() => null)),
        );
        const map = new Map<number, PublishRecord | null>();
        records.forEach((r, i) => map.set(activeIds[i], r));
        setTimelineNodes((curr) =>
          curr.map((node) => {
            const rec = map.get(node.recordId);
            if (!rec) return node;
            // 终态才更新（避免中间态查询覆盖本地乐观状态）
            if (
              rec.status === 'published' ||
              rec.status === 'failed' ||
              rec.status === 'rejected'
            ) {
              return {
                ...node,
                status: rec.status,
                publishedAt: rec.published_at ?? node.publishedAt,
                createdAt: rec.created_at ?? node.createdAt,
              };
            }
            return node;
          }),
        );
      } catch {
        // 轮询失败静默——下次 tick 重试（对齐 use-geoflow-status.ts 注释）
      }
    }, POLL_INTERVAL_MS);

    return () => {
      if (pollingRef.current) {
        clearInterval(pollingRef.current);
        pollingRef.current = null;
      }
    };
  }, [timelineNodes]);

  const selectedCount = selectedIds.size;
  const distributeLabel = (t.distributionPlazaDistributeButton ?? '分发所选（{n}）').replace(
    '{n}',
    String(selectedCount),
  );

  return (
    <div className="space-y-6 pb-8">
      {/* 标题 + 快捷入口 */}
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className={cn('text-3xl font-bold tracking-tight', cls('text-gray-900', 'text-white'))}>
            {t.distributionPlazaTitle ?? '分发广场'}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {t.distributionPlazaSubtitle ?? '浏览超级媒介资源，按领域分组浏览可用的发布渠道。'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            className="gap-2"
            onClick={() => navigateTo('contentProduction', {stage: 'articleGeneration'})}
          >
            <PenLine className="w-4 h-4" />
            {t.distributionPlazaEntryToContent ?? '去生成文章'}
          </Button>
          <Button
            variant="outline"
            className="gap-2"
            onClick={() => navigateTo('contentProduction', {stage: 'drafts'})}
          >
            <ClipboardCheck className="w-4 h-4" />
            {t.distributionPlazaEntryToReview ?? '去审核文章'}
          </Button>
        </div>
      </div>

      {/* Tab 切换大类 + 面包屑显示当前路径 */}
      <div className="space-y-2">
        <Tabs value={kind} onValueChange={(v) => {
          setKind(v as 'news' | 'we-media');
          // 切 Tab 清空选择：跨类资源不能混选分发（channel_type 不同）
          setSelectedIds(new Set());
        }}>
          <TabsList>
            <TabsTrigger value="news">
              {t.distributionPlazaTabNews ?? '新闻媒体'}
            </TabsTrigger>
            <TabsTrigger value="we-media">
              {t.distributionPlazaTabWeMedia ?? '自媒体'}
            </TabsTrigger>
          </TabsList>
        </Tabs>
        {/* 面包屑：分发广场 › {当前 Tab} › {展开的分组} */}
        <div className={cn('flex items-center gap-1 text-xs flex-wrap', cls('text-gray-500', 'text-zinc-400'))}>
          <span>{t.distributionPlazaBreadcrumbRoot ?? '分发广场'}</span>
          <ChevronRight className="w-3 h-3" />
          <span className={cls('text-gray-700', 'text-zinc-200')}>
            {kind === 'news'
              ? (t.distributionPlazaTabNews ?? '新闻媒体')
              : (t.distributionPlazaTabWeMedia ?? '自媒体')}
          </span>
          {activeGroupLabels.length > 0 && (
            <>
              <ChevronRight className="w-3 h-3" />
              <span className={cls('text-gray-700', 'text-zinc-200')}>
                {activeGroupLabels.join('、')}
              </span>
            </>
          )}
        </div>
      </div>

      {/* 选文章区（需 currentProject；无项目时提示） */}
      {currentProject ? (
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
            {t.distributionPlazaArticleLabel ?? '选择要分发的文章'}
          </label>
          {loadingArticles ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="w-3 h-3 animate-spin" />
              {t.agentPlazaChannelsLoading ?? '加载中…'}
            </div>
          ) : articles.length === 0 ? (
            <div className="flex items-center gap-2 text-xs">
              <span className={cn(cls('text-amber-600', 'text-amber-400'))}>
                {t.distributionPlazaArticleEmpty ??
                  '暂无已审核通过的文章，先去生成并审核'}
              </span>
              <Button
                variant="link"
                size="sm"
                className="h-auto p-0 text-xs"
                onClick={() => navigateTo('contentProduction', {stage: 'articleGeneration'})}
              >
                {t.distributionPlazaEntryToContent ?? '去生成文章'}
              </Button>
            </div>
          ) : (
            <Select value={selectedArticleId} onValueChange={setSelectedArticleId}>
              <SelectTrigger className="w-full">
                <SelectValue placeholder={t.distributionPlazaArticlePlaceholder ?? '请选择已审核通过的文章'} />
              </SelectTrigger>
              <SelectContent>
                {articles.map((a) => (
                  <SelectItem key={a.artifact.id} value={String(a.artifact.id)}>
                    {a.artifact.title ?? `#${a.artifact.id}`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </section>
      ) : (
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
      )}

      {/* 资源选择区（复用 ResourcePicker；无项目也展示，纯浏览） */}
      <ResourcePicker
        resources={resources}
        loading={loadingResources}
        unavailable={unavailable}
        selectedIds={selectedIds}
        onToggleSelect={toggleSelect}
        onActiveGroupsChange={setActiveGroupLabels}
      />

      {/* 动作条：分发按钮 + 错误提示（仅当有项目时显示） */}
      {currentProject && (
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-3">
            {selectedCount > 0 && (
              <span className={cn('text-xs', cls('text-gray-600', 'text-zinc-300'))}>
                {t.distributionPlazaSelectedCount ?? '已选'} {selectedCount}
              </span>
            )}
            {distributeError && (
              <span className={cn('text-xs', cls('text-red-600', 'text-red-400'))}>
                {distributeError}
              </span>
            )}
          </div>
          <Button
            disabled={!canDistribute}
            onClick={handleDistribute}
            className="gap-2"
          >
            {distributing ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                {t.distributionPlazaDistributing ?? '分发中…'}
              </>
            ) : (
              <>
                <Send className="w-4 h-4" />
                {distributeLabel}
              </>
            )}
          </Button>
        </div>
      )}

      {/* 时间轴（分发后展开） */}
      {timelineNodes.length > 0 && (
        <section
          className={cn(
            'p-4 rounded-xl border',
            cls('bg-white border-gray-200/50', 'bg-[#1c1c1f] border-white/5'),
          )}
        >
          <DistributionTimeline nodes={timelineNodes} />
        </section>
      )}
    </div>
  );
}
