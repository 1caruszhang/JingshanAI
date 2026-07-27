/**
 * ResourceCard — 超级媒介媒体卡片（新闻媒体 / 自媒体统一）。
 *
 * 按 resource.kind 渲染不同字段集：
 *   - news（新闻媒体，默认）：价格 + 频道类型 + 状态 + 发稿速度 + 所属地区 + 入口/案例链接 …
 *   - we-media（自媒体）：价格 + 所属平台 + 粉丝/阅读/点赞 + 是否认证/官方 …
 *
 * 共享交互：selected（多选 ring）/ recommended（推荐 Badge）/ onToggleSelect（点击切换）。
 * 与 ResourcePicker 配套——Picker 按 kind 选分组键（news: channelType / we-media: platform）。
 *
 * 内部细节隔离（order_sn/resource_id/preview_url）永不渲染（handler 已裁掉）。
 */
import {cn} from '@/lib/utils';
import {useTheme} from '@/hooks/use-theme';
import {Card} from '@/components/ui/card';
import {Badge} from '@/components/ui/badge';
import {CheckCircle2, Star, ExternalLink, MapPin, Clock, Gauge, ShieldCheck, BadgeCheck, Video, TrendingUp, Users, Eye, Heart, CalendarDays} from 'lucide-react';
import {
  channelTypeLabel,
  recordSituationLabel,
  newsSourceLabel,
  resourceStatusLabel,
  publishSpeedLabel,
  areaLabel,
  entranceLevelLabel,
  comprehensivePortalLabel,
  platformLabel,
  industryCategoryLabel,
  fansNumberLabel,
  readNumberLabel,
  likeNumberLabel,
  publishDailyLabel,
} from '@/lib/chaojimeijie-labels';
import type {ChaojimeijieAnyResource} from '@/types/domain';

export interface ResourceCardProps {
  resource: ChaojimeijieAnyResource;
  /** 当前是否被选中（视觉 ring + 选中图标）。默认 false。 */
  selected?: boolean;
  /** 传入后整卡变为可点击 toggle；不传则纯展示。 */
  onToggleSelect?: () => void;
  /** 是否标记为「推荐」（右上角 Badge）。默认 false。 */
  recommended?: boolean;
}

/** 状态 → Badge 配色（已通过=绿，审核中=黄，未通过/暂停/取消=灰红）。 */
function statusBadgeClass(status: number): string {
  if (status === 2) return 'bg-emerald-500/15 text-emerald-600 border-emerald-500/30'; // 已通过
  if (status === 1) return 'bg-amber-500/15 text-amber-600 border-amber-500/30'; // 审核中
  return 'bg-gray-500/15 text-gray-500 border-gray-500/30'; // 未通过/暂停/取消
}

/** 安全外链：http(s) 才渲染可点击链接（防 javascript: 等）。 */
function safeHref(url: string | null | undefined): string | null {
  if (!url) return null;
  return /^https?:\/\//i.test(url) ? url : null;
}

/** 小图标属性行（icon + label）。null/— 不渲染。 */
function AttrRow({
  icon,
  children,
}: {
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <span className="flex items-center gap-1 whitespace-nowrap">
      {icon}
      {children}
    </span>
  );
}

export default function ResourceCard({
  resource,
  selected = false,
  onToggleSelect,
  recommended = false,
}: ResourceCardProps) {
  const {t, cls} = useTheme();
  const r = resource;
  const selectable = typeof onToggleSelect === 'function';
  const isWeMedia = r.kind === 'we-media';

  const handleClick = selectable
    ? (e: React.MouseEvent) => {
        e.preventDefault();
        onToggleSelect!();
      }
    : undefined;

  const entranceHref = safeHref(r.entranceLink);
  const caseHref = safeHref(r.caseLink);

  return (
    <Card
      data-testid="resource-card"
      data-selected={selected ? 'true' : undefined}
      data-kind={r.kind ?? 'news'}
      onClick={handleClick}
      className={cn(
        'relative p-3 flex flex-col gap-1.5 transition-colors',
        cls('bg-white border-gray-200/50', 'bg-[#1c1c1f] border-white/5'),
        selected &&
          cls(
            'ring-2 ring-[#0070F3] border-[#0070F3] bg-[#0070F3]/[0.03]',
            'ring-2 ring-[#0070F3] border-[#0070F3] bg-[#0070F3]/[0.08]',
          ),
        selectable && 'cursor-pointer hover:border-[#0070F3]/50',
      )}
    >
      {selectable && selected && (
        <CheckCircle2
          className={cn(
            'absolute top-2 right-2 w-4 h-4',
            cls('text-[#0070F3]', 'text-[#0070F3]'),
          )}
        />
      )}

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
          recommended && 'mt-3',
        )}
        title={r.name}
      >
        {r.name}
      </h3>

      {/* 价格 + 主分类 + 状态 */}
      <div className="flex flex-wrap items-center gap-1">
        <Badge className="text-[10px] px-1.5 py-0 bg-[#0070F3]/10 text-[#0070F3] border-[#0070F3]/20">
          ¥{r.price} {t.agentPlazaChannelsResourcePriceSuffix ?? '元'}
        </Badge>
        {isWeMedia ? (
          <Badge variant="outline" className="text-[10px] px-1.5 py-0 font-normal">
            {platformLabel(r.platform)}
          </Badge>
        ) : (
          <Badge variant="outline" className="text-[10px] px-1.5 py-0 font-normal">
            {channelTypeLabel(r.channelType)}
          </Badge>
        )}
        <Badge
          variant="outline"
          className={cn('text-[10px] px-1.5 py-0 font-normal', statusBadgeClass(r.status))}
        >
          {resourceStatusLabel(r.status)}
        </Badge>
      </div>

      {/* 入口 / 案例链接 */}
      {(entranceHref || caseHref) && (
        <div className="flex flex-wrap items-center gap-2 text-[10px]">
          {entranceHref && (
            <a
              href={entranceHref}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
              className={cn(
                'flex items-center gap-0.5 hover:underline',
                cls('text-[#0070F3]', 'text-[#5aa9ff]'),
              )}
            >
              <ExternalLink className="w-2.5 h-2.5" />
              {t.distributionPlazaEntranceLink ?? '入口'}
            </a>
          )}
          {caseHref && (
            <a
              href={caseHref}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
              className={cn(
                'flex items-center gap-0.5 hover:underline',
                cls('text-gray-500', 'text-zinc-400'),
              )}
            >
              <ExternalLink className="w-2.5 h-2.5" />
              {t.distributionPlazaCaseLink ?? '案例'}
            </a>
          )}
        </div>
      )}

      {/* 属性行（按 kind 区分） */}
      <div
        className={cn(
          'flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px]',
          cls('text-gray-500', 'text-zinc-400'),
        )}
      >
        {!isWeMedia && (
          <>
            {r.publishSpeed != null && (
              <AttrRow icon={<Clock className="w-2.5 h-2.5" />}>
                {publishSpeedLabel(r.publishSpeed)}
              </AttrRow>
            )}
            {r.area != null && (
              <AttrRow icon={<MapPin className="w-2.5 h-2.5" />}>{areaLabel(r.area)}</AttrRow>
            )}
            {r.entranceLevel != null && (
              <AttrRow icon={<Gauge className="w-2.5 h-2.5" />}>
                {entranceLevelLabel(r.entranceLevel)}
              </AttrRow>
            )}
            {r.comprehensivePortal != null && (
              <AttrRow icon={<ShieldCheck className="w-2.5 h-2.5" />}>
                {comprehensivePortalLabel(r.comprehensivePortal)}
              </AttrRow>
            )}
            {r.publishedRate != null && <span>发稿率 {r.publishedRate}%</span>}
            {recordSituationLabel(r.recordSituation) !== '—' && (
              <AttrRow icon={<CheckCircle2 className="w-2.5 h-2.5" />}>
                {recordSituationLabel(r.recordSituation)}
              </AttrRow>
            )}
            {newsSourceLabel(r.newsSource) !== '—' && <span>{newsSourceLabel(r.newsSource)}</span>}
            {(r.pcWeight != null || r.mobileWeight != null) && (
              <span>
                权重 PC{r.pcWeight ?? '-'}/M{r.mobileWeight ?? '-'}
              </span>
            )}
            {r.canWeekend === true && <span>周末可发</span>}
          </>
        )}
        {isWeMedia && (
          <>
            {r.area != null && (
              <AttrRow icon={<MapPin className="w-2.5 h-2.5" />}>{areaLabel(r.area)}</AttrRow>
            )}
            {r.industryCategory != null && <span>{industryCategoryLabel(r.industryCategory)}</span>}
            {r.fansNumber != null && (
              <AttrRow icon={<Users className="w-2.5 h-2.5" />}>
                粉丝 {fansNumberLabel(r.fansNumber)}
              </AttrRow>
            )}
            {r.readNumber != null && (
              <AttrRow icon={<Eye className="w-2.5 h-2.5" />}>阅读 {readNumberLabel(r.readNumber)}</AttrRow>
            )}
            {r.likeNumber != null && (
              <AttrRow icon={<Heart className="w-2.5 h-2.5" />}>点赞 {likeNumberLabel(r.likeNumber)}</AttrRow>
            )}
            {r.publishDaily != null && (
              <AttrRow icon={<CalendarDays className="w-2.5 h-2.5" />}>
                {publishDailyLabel(r.publishDaily)}/日
              </AttrRow>
            )}
            {r.publishedRate != null && <span>发稿率 {r.publishedRate}%</span>}
            {r.isAuthenticated === true && (
              <AttrRow icon={<BadgeCheck className="w-2.5 h-2.5" />}>已认证</AttrRow>
            )}
            {r.isOfficial === true && (
              <AttrRow icon={<ShieldCheck className="w-2.5 h-2.5" />}>官方</AttrRow>
            )}
            {r.canVideo === true && (
              <AttrRow icon={<Video className="w-2.5 h-2.5" />}>
                视频{r.videoPrice != null ? ` ¥${r.videoPrice}` : ''}
              </AttrRow>
            )}
            {r.canTrend === true && (
              <AttrRow icon={<TrendingUp className="w-2.5 h-2.5" />}>
                动态{r.trendPrice != null ? ` ¥${r.trendPrice}` : ''}
              </AttrRow>
            )}
            {r.canWeekend === true && <span>周末可发</span>}
          </>
        )}
      </div>
    </Card>
  );
}
