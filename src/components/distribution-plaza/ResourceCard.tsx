/**
 * ResourceCard — 超级媒介媒体卡片（#155/T2，从 ChaojimeijieSection 抽出）。
 *
 * 复用 ChaojimeijieSection 的卡片结构（名称 + 价格 + 频道类型 + 收录情况），
 * 抽成独立组件便于分发广场与广场分区共享渲染。
 *
 * T3（选择 / 分发动作）会在本组件上加 selected/onToggle 入参；本票只做展示。
 */
import {cn} from '@/lib/utils';
import {useTheme} from '@/hooks/use-theme';
import {Card} from '@/components/ui/card';
import {Badge} from '@/components/ui/badge';
import {CheckCircle2} from 'lucide-react';
import {
  channelTypeLabel,
  recordSituationLabel,
  newsSourceLabel,
} from '@/lib/chaojimeijie-labels';
import type {ChaojimeijieResource} from '@/types/domain';

export default function ResourceCard({resource}: {resource: ChaojimeijieResource}) {
  const {t, cls} = useTheme();
  const r = resource;
  const recordLabel = recordSituationLabel(r.recordSituation);
  const newsLabel = newsSourceLabel(r.newsSource);
  return (
    <Card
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
}
