/**
 * RecommendedDistribution — 审核后推荐分发区（T4 / #157）。
 *
 * 在 HumanReviewView 底部，当 review_status === 'approved' 时渲染。复用 T3 抽出的
 * ResourcePicker（多选）+ DistributionTimeline（结果），与分发广场走同一套渲染层，
 * 差异只在：
 *   - 文章固定为当前审核的 artifact（无文章下拉）
 *   - 推荐资源由服务端 chaojimeijie:recommendResources 预选前 5 个（硬筛 + 预排，
 *     不调 LLM），传入 ResourcePicker.recommendedIds 标记「推荐」Badge
 *   - 默认折叠（Collapsible），点「查看全部」展开剩余资源；推荐 5 个始终在顶部
 *
 * 数据流：
 *   - chaojimeijieApi.listResources（全量资源）
 *   - chaojimeijieApi.recommendResources（推荐 id 列表，服务端硬筛 + 预排）
 *   - publishApi.run（分发）+ publishApi.status（5s 轮询 publishing 节点）
 *
 * 内部细节隔离（spec #153）：order_sn / resource_id / preview_url 永不渲染。
 *
 * TODO（#157 spec E2E AC）：项目当前 e2e 仅覆盖 publish-mock；审核后推荐区的
 * 端到端（seed approved 文章 → 推荐区出现 → 选 2 个 → 分发 → 时间轴）待补 spec。
 */
import {useEffect, useMemo, useRef, useState} from 'react';
import {cn} from '@/lib/utils';
import {useTheme} from '@/hooks/use-theme';
import {Button} from '@/components/ui/button';
import {
  Collapsible,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import {Send, Loader2, Megaphone, ChevronDown} from 'lucide-react';
import {chaojimeijieApi, publishApi} from '@/lib/electron-api';
import type {ChaojimeijieAnyResource, PublishRecord} from '@/types/domain';
import ResourcePicker from '@/components/distribution-plaza/ResourcePicker';
import DistributionTimeline, {type TimelineNode} from '@/components/distribution-plaza/DistributionTimeline';

/** 轮询间隔：spec #156 AC「5s 轮询」，与 DistributionPlazaView 对齐。 */
const POLL_INTERVAL_MS = 5_000;

/** 默认推荐数：spec #157 AC「预选前 5 个」。 */
const DEFAULT_RECOMMEND_LIMIT = 5;

export interface RecommendedDistributionProps {
  /** 当前审核的 artifact id（分发的文章，固定）。 */
  artifactId: number;
  /** artifact 所属 project id（publishApi.run 入参）。 */
  projectId: number;
}

export default function RecommendedDistribution({
  artifactId,
  projectId,
}: RecommendedDistributionProps) {
  const {t, cls} = useTheme();

  // ── 资源数据 ────────────────────────────────────────────────────────────
  const [loading, setLoading] = useState(true);
  const [resources, setResources] = useState<ChaojimeijieAnyResource[]>([]);
  const [recommendedIds, setRecommendedIds] = useState<Set<number>>(new Set());
  const [unavailable, setUnavailable] = useState(false);

  // ── 选择 / 分发状态 ──────────────────────────────────────────────────────
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [expanded, setExpanded] = useState(false);
  const [distributing, setDistributing] = useState(false);
  const [distributeError, setDistributeError] = useState<string | null>(null);
  const [timelineNodes, setTimelineNodes] = useState<TimelineNode[]>([]);

  const pollingRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // ── 拉资源 + 推荐 id（并行；recommend 失败不阻塞，仅无推荐 Badge） ───────
  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const [listData, recIds] = await Promise.all([
          chaojimeijieApi.listResources({page: 1, size: 200}),
          chaojimeijieApi
            .recommendResources({artifactId, projectId, limit: DEFAULT_RECOMMEND_LIMIT})
            .catch(() => [] as number[]),
        ]);
        if (cancelled) return;
        setResources(listData.items);
        setUnavailable(listData.total === 0);
        setRecommendedIds(new Set(recIds));
      } catch {
        if (cancelled) return;
        setUnavailable(true);
        setResources([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [artifactId, projectId]);

  const toggleSelect = (id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // 展示集：折叠时只看推荐（spec #157「预选 5 个 + 查看全部展开剩余」）。
  // 推荐集为空（服务端无可投或凭据缺失）时，折叠态退化为全量——避免空折叠误导。
  const visibleResources = useMemo(() => {
    if (expanded || recommendedIds.size === 0) return resources;
    return resources.filter((r) => recommendedIds.has(r.id));
  }, [resources, recommendedIds, expanded]);

  // 选中的资源对象（构造 publishApi.run 入参 + 时间轴 channelName 映射）
  const selectedResources = useMemo(
    () => resources.filter((r) => selectedIds.has(r.id)),
    [resources, selectedIds],
  );

  const canDistribute = !distributing && selectedIds.size > 0;

  // ── 确认分发 ────────────────────────────────────────────────────────────
  const handleDistribute = async () => {
    setDistributeError(null);
    if (selectedIds.size === 0) {
      setDistributeError(t.humanReviewRecommendedNoSelection ?? '请选择至少一个媒体资源');
      return;
    }
    setDistributing(true);
    try {
      const result = await publishApi.run({
        artifactId,
        projectId,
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
      // results 顺序与 input.resources 对齐（runPublishBatch 按入参顺序逐条建 record）
      const nodes: TimelineNode[] = result.results.map((r, i) => ({
        recordId: r.recordId,
        channelName: selectedResources[i]?.name ?? `#${r.recordId}`,
        status: r.status,
        reason: r.reason,
        publishedAt: null,
        createdAt: new Date().toISOString(),
      }));
      setTimelineNodes(nodes);
      setSelectedIds(new Set());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setDistributeError(msg || (t.humanReviewRecommendedDistributeFailed ?? '分发失败，请重试'));
    } finally {
      setDistributing(false);
    }
  };

  // ── 轮询 publishing/pending 节点（5s tick，全部终态停） ──────────────────
  // 模式对齐 DistributionPlazaView：依赖 timelineNodes，任一活跃节点启 interval。
  const nodesRef = useRef<TimelineNode[]>([]);
  nodesRef.current = timelineNodes;

  useEffect(() => {
    const hasActive = timelineNodes.some(
      (n) => n.status === 'publishing' || n.status === 'pending',
    );
    if (!hasActive) {
      if (pollingRef.current) {
        clearInterval(pollingRef.current);
        pollingRef.current = null;
      }
      return;
    }
    pollingRef.current = setInterval(async () => {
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
        // 轮询失败静默——下次 tick 重试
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
  const distributeLabel = (t.humanReviewRecommendedDistributeButton ?? '确认分发（{n}）').replace(
    '{n}',
    String(selectedCount),
  );

  // unavailable 且非 loading：隐藏整个区（spec #153「审核未通过时不显示」+ 凭据缺失也藏）
  if (!loading && unavailable) {
    return (
      <div
        className={cn(
          'mt-6 rounded-xl border p-4 flex items-center gap-2 text-xs',
          cls('bg-white border-gray-200/50 text-gray-500', 'bg-[#1c1c1f] border-white/5 text-zinc-400'),
        )}
      >
        <Megaphone className="w-4 h-4" />
        {t.humanReviewRecommendedEmpty ?? '暂无推荐媒体（未配置超级媒介或无匹配资源）'}
      </div>
    );
  }

  return (
    <section
      data-testid="recommended-distribution"
      className={cn(
        'mt-6 rounded-xl border overflow-hidden',
        cls('bg-white border-gray-200/50', 'bg-[#1c1c1f] border-white/5'),
      )}
    >
      {/* 标题区 */}
      <div className="px-5 py-4 border-b flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h2 className={cn('text-base font-bold flex items-center gap-2', cls('text-gray-900', 'text-white'))}>
            <span className="inline-block w-1 h-4 rounded-full bg-[#0070F3]" />
            {t.humanReviewRecommendedTitle ?? '推荐媒体'}
          </h2>
          <p className={cn('mt-1 text-xs', cls('text-gray-500', 'text-zinc-400'))}>
            {t.humanReviewRecommendedSubtitle ??
              '按行业匹配、价格、权重预选的媒体，可直接分发或多选后批量发布。'}
          </p>
        </div>
        {selectedCount > 0 && (
          <span className={cn('text-xs', cls('text-gray-600', 'text-zinc-300'))}>
            {t.distributionPlazaSelectedCount ?? '已选'} {selectedCount}
          </span>
        )}
      </div>

      {/* 推荐区主体：Collapsible 控制展开/收起（默认折叠只看推荐 5 个） */}
      <Collapsible
        open={expanded}
        onOpenChange={setExpanded}
        className="px-5 py-4 space-y-4"
      >
        {/* 资源选择区（复用 ResourcePicker；recommendedIds 标记推荐 Badge） */}
        <ResourcePicker
          resources={visibleResources}
          loading={loading}
          unavailable={unavailable}
          selectedIds={selectedIds}
          onToggleSelect={toggleSelect}
          recommendedIds={recommendedIds}
        />

        {/* 「查看全部 / 收起」切换：仅当存在非推荐资源可展开时显示入口 */}
        {recommendedIds.size > 0 && resources.length > recommendedIds.size && (
          <div className="flex justify-center">
            <CollapsibleTrigger asChild>
              <Button variant="ghost" size="sm" className="gap-1 text-xs">
                <ChevronDown
                  className={cn('w-3.5 h-3.5 transition-transform', expanded && 'rotate-180')}
                />
                {expanded
                  ? (t.humanReviewRecommendedCollapse ?? '收起')
                  : (t.humanReviewRecommendedViewAll ?? '查看全部')}
              </Button>
            </CollapsibleTrigger>
          </div>
        )}

        {/* 动作条：分发按钮 + 错误提示 */}
        <div className="flex items-center justify-between gap-3 flex-wrap pt-2 border-t">
          {distributeError && (
            <span className={cn('text-xs', cls('text-red-600', 'text-red-400'))}>{distributeError}</span>
          )}
          <Button disabled={!canDistribute} onClick={handleDistribute} className="gap-2 ml-auto">
            {distributing ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                {t.humanReviewRecommendedDistributing ?? '分发中…'}
              </>
            ) : (
              <>
                <Send className="w-4 h-4" />
                {distributeLabel}
              </>
            )}
          </Button>
        </div>

        {/* 时间轴（分发后展开；复用 DistributionTimeline，标题用「本次分发结果」区分广场） */}
        {timelineNodes.length > 0 && (
          <div className="pt-3 border-t">
            <h3
              className={cn(
                'text-sm font-bold mb-3 flex items-center gap-2',
                cls('text-gray-700', 'text-zinc-200'),
              )}
            >
              <span className="inline-block w-1 h-4 rounded-full bg-[#0070F3]" />
              {t.humanReviewRecommendedTimelineTitle ?? '本次分发结果'}
              <span className={cn('text-xs font-normal', cls('text-gray-400', 'text-zinc-500'))}>
                {timelineNodes.length}
              </span>
            </h3>
            <DistributionTimeline nodes={timelineNodes} />
          </div>
        )}
      </Collapsible>
    </section>
  );
}
