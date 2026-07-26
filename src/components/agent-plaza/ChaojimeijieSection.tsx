/**
 * 广场·超级媒介分发渠道分区。
 *
 * 双栏布局：
 *   - 上半区「已用渠道」：从 publish_records 聚合，每个历史渠道一张卡
 *     （渠道名 + 类型徽标 + 发布次数 + 最近发布时间）。
 *   - 下半区「可选媒体资源」：从超级媒介 API 实时拉取，每个资源一张卡
 *     （媒体名 + 价格 + 频道类型中文 + 收录情况）。
 *
 * 数据源：publishService.getChannelStats() + chaojimeijieApi.listResources()。
 * 任一为空展示对应空态文案；API 未配置时下半区提示「未配置超级媒介」。
 */
import {useEffect, useState} from 'react';
import {cn} from '@/lib/utils';
import {useTheme} from '@/hooks/use-theme';
import {Card} from '@/components/ui/card';
import {Badge} from '@/components/ui/badge';
import {Skeleton} from '@/components/ui/skeleton';
import {Newspaper, Megaphone, CheckCircle2, AlertCircle} from 'lucide-react';
import {publishService} from '@/services/publishService';
import {chaojimeijieApi} from '@/lib/electron-api';
import {
  channelTypeLabel,
  recordSituationLabel,
  newsSourceLabel,
} from '@/lib/chaojimeijie-labels';
import type {ChannelStat, ChaojimeijieResource} from '@/types/domain';

/** ISO 日期 → MM-DD（与 DashboardView.formatStatDate 对齐，本分区局部使用）。 */
function formatStatDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${month}-${day}`;
}

export default function ChaojimeijieSection() {
  const {t, cls} = useTheme();
  const [loading, setLoading] = useState(true);
  const [channels, setChannels] = useState<ChannelStat[]>([]);
  const [resources, setResources] = useState<ChaojimeijieResource[]>([]);
  const [resourcesTotal, setResourcesTotal] = useState(0);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      // 两个数据源独立拉取，互不阻塞——历史渠道失败不应影响资源展示，反之亦然。
      const [statsResult, resourcesResult] = await Promise.allSettled([
        publishService.getChannelStats(),
        chaojimeijieApi.listResources({page: 1, size: 12}),
      ]);
      if (cancelled) return;
      if (statsResult.status === 'fulfilled') setChannels(statsResult.value);
      if (resourcesResult.status === 'fulfilled') {
        setResources(resourcesResult.value.items);
        setResourcesTotal(resourcesResult.value.total);
        // total=0 视为「未配置/不可用」，展示配置提示空态而非"暂无数据"。
        setUnavailable(resourcesResult.value.total === 0);
      } else {
        setUnavailable(true);
      }
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const channelTypeBadge = (channelType: string | null | undefined) => {
    if (!channelType) return null;
    // channel_type 在 publish_records 里是字符串（'chaojimeijie' | legacy 渠道名），
    // 不是超级媒介的数字 code——直接展示原值。
    return (
      <Badge variant="outline" className="text-[10px] px-1.5 py-0 font-normal">
        {channelType}
      </Badge>
    );
  };

  return (
    <section>
      <h2
        className={cn(
          'text-sm font-bold mb-3 flex items-center gap-2',
          cls('text-gray-700', 'text-zinc-200'),
        )}
      >
        <span className="inline-block w-1 h-4 rounded-full bg-[#0070F3]" />
        {t.agentPlazaChannelsSection ?? '超级媒介'}
      </h2>

      {/* 上半区：已用渠道 */}
      <div className="mb-5">
        <p
          className={cn(
            'text-xs font-medium mb-2 flex items-center gap-1',
            cls('text-gray-500', 'text-zinc-400'),
          )}
        >
          <Megaphone className="w-3 h-3" />
          {t.agentPlazaChannelsHistorySub ?? '已用渠道'}
        </p>
        {loading ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
            {Array.from({length: 4}).map((_, i) => (
              <Skeleton key={i} className="h-20 rounded-lg" />
            ))}
          </div>
        ) : channels.length === 0 ? (
          <p className={cn('text-xs px-1', cls('text-gray-400', 'text-zinc-500'))}>
            {t.agentPlazaChannelsEmpty ?? '暂无发布记录'}
          </p>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
            {channels.map((ch) => (
              <Card
                key={`${ch.channel_name}|${ch.channel_type ?? ''}`}
                className={cn(
                  'p-3 flex flex-col gap-1.5',
                  cls('bg-white border-gray-200/50', 'bg-[#1c1c1f] border-white/5'),
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <h3
                    className={cn(
                      'text-sm font-bold truncate',
                      cls('text-gray-900', 'text-white'),
                    )}
                    title={ch.channel_name}
                  >
                    {ch.channel_name}
                  </h3>
                  {channelTypeBadge(ch.channel_type)}
                </div>
                <div
                  className={cn(
                    'flex items-center justify-between text-xs',
                    cls('text-gray-500', 'text-zinc-400'),
                  )}
                >
                  <span>
                    <span className="font-bold">{ch.publish_count}</span>{' '}
                    {t.agentPlazaChannelsHistoryCountSuffix ?? '篇'}
                  </span>
                  {ch.last_published_at && (
                    <span>
                      {t.agentPlazaChannelsLastPublishedPrefix ?? '最近：'}
                      {formatStatDate(ch.last_published_at)}
                    </span>
                  )}
                </div>
              </Card>
            ))}
          </div>
        )}
      </div>

      {/* 下半区：可选媒体资源 */}
      <div>
        <p
          className={cn(
            'text-xs font-medium mb-2 flex items-center gap-1',
            cls('text-gray-500', 'text-zinc-400'),
          )}
        >
          <Newspaper className="w-3 h-3" />
          {t.agentPlazaChannelsResourcesSub ?? '可选媒体资源'}
          {resourcesTotal > 0 && (
            <span className={cn('text-[10px]', cls('text-gray-400', 'text-zinc-500'))}>
              （{resources.length}/{resourcesTotal}）
            </span>
          )}
        </p>
        {loading ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
            {Array.from({length: 4}).map((_, i) => (
              <Skeleton key={i} className="h-24 rounded-lg" />
            ))}
          </div>
        ) : unavailable ? (
          <p
            className={cn(
              'text-xs px-1 flex items-center gap-1.5',
              cls('text-amber-600', 'text-amber-400'),
            )}
          >
            <AlertCircle className="w-3 h-3 shrink-0" />
            {t.agentPlazaChannelsUnavailable ??
              '未配置超级媒介（见 .env 的 CHAOJIMEIJIE_APPID）'}
          </p>
        ) : resources.length === 0 ? (
          <p className={cn('text-xs px-1', cls('text-gray-400', 'text-zinc-500'))}>
            {t.agentPlazaChannelsEmpty ?? '暂无发布记录'}
          </p>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
            {resources.map((r) => {
              const recordLabel = recordSituationLabel(r.recordSituation);
              const newsLabel = newsSourceLabel(r.newsSource);
              return (
                <Card
                  key={r.id}
                  className={cn(
                    'p-3 flex flex-col gap-1.5',
                    cls('bg-white border-gray-200/50', 'bg-[#1c1c1f] border-white/5'),
                  )}
                >
                  <h3
                    className={cn(
                      'text-sm font-bold leading-tight line-clamp-2',
                      cls('text-gray-900', 'text-white'),
                    )}
                    title={r.name}
                  >
                    {r.name}
                  </h3>
                  <div className="flex flex-wrap items-center gap-1">
                    <Badge className="text-[10px] px-1.5 py-0 bg-[#0070F3]/10 text-[#0070F3] border-[#0070F3]/20">
                      ¥{r.price} {t.agentPlazaChannelsResourcePriceSuffix ?? '元'}
                    </Badge>
                    <Badge variant="outline" className="text-[10px] px-1.5 py-0 font-normal">
                      {channelTypeLabel(r.channelType)}
                    </Badge>
                  </div>
                  <div
                    className={cn(
                      'flex items-center gap-2 text-[10px]',
                      cls('text-gray-500', 'text-zinc-400'),
                    )}
                  >
                    {recordLabel !== '—' && (
                      <span className="flex items-center gap-0.5">
                        <CheckCircle2 className="w-2.5 h-2.5" />
                        {recordLabel}
                      </span>
                    )}
                    {newsLabel !== '—' && <span>{newsLabel}</span>}
                  </div>
                </Card>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
