/**
 * ResourceCard — 超级媒介媒体卡片。
 *
 * T2（#155）：纯展示（名称 + 价格 + 频道类型 + 收录情况）。
 * T3（#156）：可选态——传入 `onToggleSelect` 后整卡可点击多选，`selected`
 *   切换视觉 ring + 右上角选中图标；`recommended` 给 T4 推荐区用。所有新
 *   prop 都是可选，对 T2 已有调用方（ChaojimeijieSection 直接渲染）零影响。
 *
 * 后续若复用到 T4 审核页推荐区，外部包一层选择状态即可。
 */
import {cn} from '@/lib/utils';
import {useTheme} from '@/hooks/use-theme';
import {Card} from '@/components/ui/card';
import {Badge} from '@/components/ui/badge';
import {CheckCircle2, Star} from 'lucide-react';
import {
  channelTypeLabel,
  recordSituationLabel,
  newsSourceLabel,
} from '@/lib/chaojimeijie-labels';
import type {ChaojimeijieResource} from '@/types/domain';

export interface ResourceCardProps {
  resource: ChaojimeijieResource;
  /** T3：当前是否被选中（视觉 ring + 选中图标）。默认 false。 */
  selected?: boolean;
  /** T3：传入后整卡变为可点击 toggle；不传则纯展示（T2 行为）。 */
  onToggleSelect?: () => void;
  /** T4：是否标记为「推荐」（右上角 Badge）。默认 false。 */
  recommended?: boolean;
}

export default function ResourceCard({
  resource,
  selected = false,
  onToggleSelect,
  recommended = false,
}: ResourceCardProps) {
  const {t, cls} = useTheme();
  const r = resource;
  const recordLabel = recordSituationLabel(r.recordSituation);
  const newsLabel = newsSourceLabel(r.newsSource);
  const selectable = typeof onToggleSelect === 'function';

  const handleClick = selectable
    ? (e: React.MouseEvent) => {
        e.preventDefault();
        onToggleSelect!();
      }
    : undefined;

  return (
    <Card
      // T3 选择器 seam：e2e 用 [data-testid="resource-card"] 定位媒体卡。
      data-testid="resource-card"
      data-selected={selected ? 'true' : undefined}
      onClick={handleClick}
      className={cn(
        'relative p-3 flex flex-col gap-1.5 transition-colors',
        cls('bg-white border-gray-200/50', 'bg-[#1c1c1f] border-white/5'),
        // T3 选中态：品牌色 ring + 浅蓝底
        selected &&
          cls(
            'ring-2 ring-[#0070F3] border-[#0070F3] bg-[#0070F3]/[0.03]',
            'ring-2 ring-[#0070F3] border-[#0070F3] bg-[#0070F3]/[0.08]',
          ),
        // 仅在可选时加 hover/cursor
        selectable && 'cursor-pointer hover:border-[#0070F3]/50',
      )}
    >
      {/* T3 选中图标：选中时右上角 CheckCircle2 */}
      {selectable && selected && (
        <CheckCircle2
          className={cn(
            'absolute top-2 right-2 w-4 h-4',
            cls('text-[#0070F3]', 'text-[#0070F3]'),
          )}
        />
      )}

      {/* T4 推荐 Badge：左上角（与右上角选中图标错开，不互相覆盖） */}
      {recommended && (
        <Badge className="absolute top-2 left-2 text-[9px] px-1 py-0 bg-amber-500/15 text-amber-600 border-amber-500/30">
          <Star className="w-2.5 h-2.5 mr-0.5" />
          {t.distributionPlazaRecommendedBadge ?? '推荐'}
        </Badge>
      )}

      <h3
        className={cn(
          'text-sm font-bold leading-tight line-clamp-2',
          cls('text-gray-900', 'text-white'),
          // 推荐 Badge 让位，避免标题压住
          recommended && 'mt-3',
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
