/**
 * 分发广场视图（#155/T2）。
 *
 * 独立顶级视图，渲染超级媒介资源，按领域（channel_type）折叠面板分组。
 * 本票只做纯浏览（不含选择/分发动作，那是 T3）。
 *
 * 三种状态：
 *   1. loading：骨架折叠面板占位
 *   2. unavailable：凭据未配置 / API 失败 → 友好空状态（复用 agentPlazaChannelsUnavailable 文案）
 *   3. ready：Accordion 按 channelType 分组，每面板内是 ResourceCard 网格
 *
 * 顶部提供「去生成文章」/「去审核文章」快捷入口（跳转 contentProduction，
 * 对齐 DraftsView 的 navigateTo 模式），引导没文章的用户先准备内容。
 *
 * 数据源：chaojimeijieApi.listResources({page:1, size:200})（复用现有 IPC，
 * 凭据缺失/网络失败时兜底返回 {total:0, items:[]}）。
 */
import {useEffect, useMemo, useState} from 'react';
import {cn} from '@/lib/utils';
import {useTheme} from '@/hooks/use-theme';
import {useView} from '@/context/ViewContext';
import {Button} from '@/components/ui/button';
import {Skeleton} from '@/components/ui/skeleton';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@/components/ui/accordion';
import {AlertCircle, PenLine, ClipboardCheck, Megaphone} from 'lucide-react';
import {chaojimeijieApi} from '@/lib/electron-api';
import {channelTypeLabel} from '@/lib/chaojimeijie-labels';
import type {ChaojimeijieResource} from '@/types/domain';
import ResourceCard from './ResourceCard';

export default function DistributionPlazaView() {
  const {t, cls} = useTheme();
  const {navigateTo} = useView();
  const [loading, setLoading] = useState(true);
  const [resources, setResources] = useState<ChaojimeijieResource[]>([]);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const data = await chaojimeijieApi.listResources({page: 1, size: 200});
        if (cancelled) return;
        setResources(data.items);
        // total=0 视为「未配置/不可用」，展示配置提示空态而非"暂无数据"。
        // 对齐 ChaojimeijieSection 的判定逻辑。
        setUnavailable(data.total === 0);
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
  }, []);

  // 按 channel_type 分组。null/unknown 归入「其他频道」（code 100）。
  // 用 Map 保留首次出现顺序，让面板呈现稳定的领域排列。
  const grouped = useMemo(() => {
    const map = new Map<string, {code: number | null; items: ChaojimeijieResource[]}>();
    for (const r of resources) {
      const key = String(r.channelType ?? '100');
      const entry = map.get(key);
      if (entry) {
        entry.items.push(r);
      } else {
        map.set(key, {code: r.channelType, items: [r]});
      }
    }
    return Array.from(map.entries()).map(([key, val]) => ({key, ...val}));
  }, [resources]);

  return (
    <div className="space-y-8 pb-8">
      {/* 标题 */}
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className={cn('text-3xl font-bold tracking-tight', cls('text-gray-900', 'text-white'))}>
            {t.distributionPlazaTitle ?? '分发广场'}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {t.distributionPlazaSubtitle ?? '浏览超级媒介资源，按领域分组浏览可用的发布渠道。'}
          </p>
        </div>
        {/* 快捷入口：引导没文章的用户去准备内容 */}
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

      {/* 主体：折叠面板分组 */}
      {loading ? (
        <div className="space-y-2">
          {Array.from({length: 4}).map((_, i) => (
            <Skeleton key={i} className="h-12 rounded-lg" />
          ))}
        </div>
      ) : unavailable ? (
        <div
          className={cn(
            'flex flex-col items-center justify-center py-16 px-4 text-center',
            cls('bg-white border border-gray-200/50 rounded-xl', 'bg-[#1c1c1f] border-white/5'),
          )}
        >
          <AlertCircle
            className={cn('w-10 h-10 mb-3', cls('text-amber-500', 'text-amber-400'))}
          />
          <p className={cn('text-sm', cls('text-amber-600', 'text-amber-400'))}>
            {t.agentPlazaChannelsUnavailable ??
              '未配置超级媒介（见 .env 的 CHAOJIMEIJIE_APPID）'}
          </p>
        </div>
      ) : grouped.length === 0 ? (
        <div
          className={cn(
            'flex flex-col items-center justify-center py-16 px-4 text-center',
            cls('bg-white border border-gray-200/50 rounded-xl', 'bg-[#1c1c1f] border-white/5'),
          )}
        >
          <Megaphone className={cn('w-10 h-10 mb-3', cls('text-gray-400', 'text-zinc-500'))} />
          <p className={cn('text-sm', cls('text-gray-500', 'text-zinc-400'))}>
            {t.agentPlazaChannelsEmpty ?? '暂无发布记录'}
          </p>
        </div>
      ) : (
        <Accordion type="multiple" className={cn('space-y-2', cls('', ''))} defaultValue={grouped.map((g) => g.key)}>
          {grouped.map((group) => {
            const label = channelTypeLabel(group.code);
            return (
              <AccordionItem
                key={group.key}
                value={group.key}
                className={cn(
                  'px-3 rounded-xl border',
                  cls('bg-white border-gray-200/50', 'bg-[#1c1c1f] border-white/5'),
                )}
              >
                <AccordionTrigger className="px-1">
                  <span className="flex items-center gap-2">
                    <span className="inline-block w-1 h-4 rounded-full bg-[#0070F3]" />
                    <span className={cn('text-sm font-bold', cls('text-gray-900', 'text-white'))}>
                      {label}
                    </span>
                    <span
                      className={cn(
                        'text-xs font-normal',
                        cls('text-gray-400', 'text-zinc-500'),
                      )}
                    >
                      {group.items.length} {t.distributionPlazaGroupCountSuffix ?? '家媒体'}
                    </span>
                  </span>
                </AccordionTrigger>
                <AccordionContent className="pt-2">
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
                    {group.items.map((r) => (
                      <ResourceCard key={r.id} resource={r} />
                    ))}
                  </div>
                </AccordionContent>
              </AccordionItem>
            );
          })}
        </Accordion>
      )}
    </div>
  );
}
