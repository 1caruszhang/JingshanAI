/**
 * DistributionTimeline — 分发结果时间轴（#156/T3 抽出，T5 仪表盘入口复用）。
 *
 * 每条 publish_record 一个节点，纵向排列。节点显示：
 *   - 状态图标圆点：pending(灰) / publishing(蓝 + Loader2 旋转) /
 *     published(绿 + CheckCircle2) / failed(红 + AlertCircle) /
 *     rejected(琥珀 + RotateCcw，对应超级媒介拒稿)
 *   - 渠道名（来自用户选择的 resource.name）
 *   - 状态 Badge（复用 statSheet 系列 i18n）
 *   - 时间戳（MM-DD HH:mm，published 用 published_at，其余用 created_at）
 *   - failed/rejected 可折叠展开显示 reason（ChevronDown）
 *
 * 内部细节隔离（spec #153）：永不渲染 order_sn / resource_id / preview_url。
 *
 * TODO（#156 spec 单测 AC）：状态 badge 映射 / 轮询逻辑 / 失败原因展示由
 * DistributionPlazaView 的 e2e spec 覆盖；待引入前端组件单测框架后补单测。
 */
import {useState} from 'react';
import {cn} from '@/lib/utils';
import {useTheme} from '@/hooks/use-theme';
import {Badge} from '@/components/ui/badge';
import {Button} from '@/components/ui/button';
import {
  CheckCircle2,
  AlertCircle,
  RotateCcw,
  Loader2,
  Clock,
  ChevronDown,
} from 'lucide-react';
import type {PublishStatus} from '@/types/domain';
import {i18n} from '@/lib/i18n';

/** i18n 字符串表类型（对齐 DashboardView 的 ThemeStrings 别名模式）。 */
type ThemeStrings = typeof i18n.zh;

export interface TimelineNode {
  recordId: number;
  /** 渠道名（用户选择的 resource.name；非 publish_records.channel_name 直接读法）。 */
  channelName: string;
  status: PublishStatus;
  /** 失败原因（runPublishBatch results.reason 或轮询时回填）。 */
  reason?: string;
  /** published 边时间戳（ISO）；非 published 态为 null。 */
  publishedAt?: string | null;
  /** record 创建时间（ISO），用作非 published 节点的时间戳。 */
  createdAt?: string | null;
}

interface DistributionTimelineProps {
  nodes: TimelineNode[];
}

/** 状态 → i18n key 映射（rejected 用「已退回」更贴合超级媒介拒稿语义）。 */
function statusLabel(status: PublishStatus, t: ThemeStrings): string {
  switch (status) {
    case 'pending':
      return t.statSheetStatusPending;
    case 'publishing':
      return t.statSheetStatusPublishing;
    case 'published':
      return t.statSheetStatusPublished;
    case 'failed':
      return t.statSheetStatusFailed;
    case 'rejected':
      // spec #153 点名补的「已退回」语义（超级媒介拒稿 ≠ 人工拒绝）
      return t.statusReturned ?? t.statSheetStatusRejected;
    default:
      return status;
  }
}

/** 状态 → Badge 视觉变体。 */
function statusBadgeClass(status: PublishStatus): string {
  switch (status) {
    case 'published':
      return 'bg-emerald-500/15 text-emerald-600 border-emerald-500/30';
    case 'publishing':
      return 'bg-[#0070F3]/10 text-[#0070F3] border-[#0070F3]/20';
    case 'pending':
      return 'bg-gray-500/10 text-gray-500 border-gray-400/30';
    case 'failed':
      return 'bg-red-500/15 text-red-600 border-red-500/30';
    case 'rejected':
      return 'bg-amber-500/15 text-amber-600 border-amber-500/30';
    default:
      return 'bg-gray-500/10 text-gray-500 border-gray-400/30';
  }
}

/** ISO → MM-DD HH:mm 紧凑格式（不依赖 dayjs；与 DashboardView formatStatDate 同源）。 */
function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

interface NodeViewProps {
  node: TimelineNode;
  isLast: boolean;
}

function NodeView({node, isLast}: NodeViewProps) {
  const {t, cls} = useTheme();
  const [expanded, setExpanded] = useState(false);
  const hasReason = Boolean(node.reason);
  const showReason = hasReason && (node.status === 'failed' || node.status === 'rejected');

  // 时间戳：published 优先 published_at，否则 createdAt
  const ts = node.status === 'published' ? node.publishedAt : node.createdAt;
  const tsLabel = formatTimestamp(ts);

  const Icon =
    node.status === 'published'
      ? CheckCircle2
      : node.status === 'failed'
        ? AlertCircle
        : node.status === 'rejected'
          ? RotateCcw
          : node.status === 'publishing'
            ? Loader2
            : Clock;

  const iconColor =
    node.status === 'published'
      ? cls('text-emerald-500', 'text-emerald-400')
      : node.status === 'failed'
        ? cls('text-red-500', 'text-red-400')
        : node.status === 'rejected'
          ? cls('text-amber-500', 'text-amber-400')
          : cls('text-[#0070F3]', 'text-[#0070F3]');

  return (
    <li className="relative pl-8 pb-4">
      {/* 纵向连接线（最后一个节点不画） */}
      {!isLast && (
        <span
          className={cn(
            'absolute left-[11px] top-6 bottom-0 w-px',
            cls('bg-gray-200', 'bg-white/10'),
          )}
        />
      )}
      {/* 状态图标圆点 */}
      <Icon
        className={cn(
          'absolute left-0 top-1 w-[22px] h-[22px]',
          iconColor,
          // publishing 时旋转动画
          node.status === 'publishing' && 'animate-spin',
        )}
      />
      <div
        className={cn(
          'flex items-start justify-between gap-2 flex-wrap',
          'rounded-lg p-2.5',
          cls('bg-white border border-gray-200/50', 'bg-[#1c1c1f] border-white/5'),
        )}
      >
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span
              className={cn(
                'text-sm font-semibold truncate',
                cls('text-gray-900', 'text-white'),
              )}
              title={node.channelName}
            >
              {node.channelName}
            </span>
            <Badge className={cn('text-[10px] px-1.5 py-0 font-normal border', statusBadgeClass(node.status))}>
              {statusLabel(node.status, t)}
            </Badge>
          </div>
          {tsLabel && (
            <p className={cn('text-[10px] mt-1', cls('text-gray-500', 'text-zinc-400'))}>
              {tsLabel}
            </p>
          )}
          {showReason && (
            <div className="mt-1.5">
              <Button
                variant="ghost"
                size="sm"
                className="h-5 px-1.5 text-[10px] gap-0.5"
                onClick={() => setExpanded((v) => !v)}
              >
                <ChevronDown
                  className={cn('w-3 h-3 transition-transform', expanded && 'rotate-180')}
                />
                {t.distributionPlazaTimelineReasonLabel ?? '原因'}
              </Button>
              {expanded && (
                <p
                  className={cn(
                    'mt-1 text-xs leading-relaxed p-2 rounded',
                    // failed 用红、rejected 用琥珀，与 statusBadgeClass 的配色一致
                    node.status === 'rejected'
                      ? cls('bg-amber-50 text-amber-700', 'bg-amber-950/30 text-amber-300')
                      : cls('bg-red-50 text-red-700', 'bg-red-950/30 text-red-300'),
                  )}
                >
                  {node.reason}
                </p>
              )}
            </div>
          )}
        </div>
      </div>
    </li>
  );
}

export default function DistributionTimeline({nodes}: DistributionTimelineProps) {
  const {t, cls} = useTheme();

  if (nodes.length === 0) {
    return null;
  }

  return (
    <section>
      <h3
        className={cn(
          'text-sm font-bold mb-3 flex items-center gap-2',
          cls('text-gray-700', 'text-zinc-200'),
        )}
      >
        <span className="inline-block w-1 h-4 rounded-full bg-[#0070F3]" />
        {t.distributionPlazaTimelineTitle ?? '分发结果'}
        <span className={cn('text-xs font-normal', cls('text-gray-400', 'text-zinc-500'))}>
          {nodes.length}
        </span>
      </h3>
      <ol className="space-y-0">
        {nodes.map((node, i) => (
          <NodeView key={node.recordId} node={node} isLast={i === nodes.length - 1} />
        ))}
      </ol>
    </section>
  );
}
