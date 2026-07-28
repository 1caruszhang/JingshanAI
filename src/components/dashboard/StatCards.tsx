import { cn } from '@/lib/utils';
import { Skeleton } from '../ui/skeleton';
import { EmptyState } from '../ui/empty-state';
import { useTheme } from '../../hooks/use-theme';
import { BarChart3, ChevronRight } from 'lucide-react';
// #115: StatCardItem is defined in a single place (useDashboardData) and
// imported by both StatCards and useContentDashboardData — no more duplicate.
import type { StatCardItem } from './useDashboardData';

interface StatCardsProps {
  stats: StatCardItem[];
  loading?: boolean;
}

export default function StatCards({ stats, loading }: StatCardsProps) {
  const { cls, t } = useTheme();

  if (loading) {
    return (
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-24 rounded-2xl" />
        ))}
      </div>
    );
  }

  if (stats.length === 0) {
    return (
      <div className={cn('rounded-2xl p-5 border transition-colors flex items-center justify-center min-h-[200px]', cls('bg-white border-gray-100', 'bg-[#1c1c1f] border-white/5'))}>
        <EmptyState icon={<BarChart3 className="w-8 h-8" />} title={t.statCardsEmptyTitle ?? '暂无统计数据'} description={t.statCardsEmptyDesc ?? '数据将在后续阶段提供。'} />
      </div>
    );
  }

  return (
    <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
      {stats.map((s) => {
        // #115: onClick present => clickable button card (prototype #108 contract);
        // onClick absent => plain div card (unchanged). value=0 stays clickable.
        const clickable = !!s.onClick;
        const Tag = clickable ? 'button' : 'div';
        return (
          <Tag
            key={s.label}
            {...(clickable ? { onClick: s.onClick, type: 'button' as const } : {})}
            className={cn(
              'relative rounded-2xl p-4 border transition-colors text-left',
              // shared surface
              cls('bg-white border-gray-100', 'bg-[#1c1c1f] border-white/5'),
              clickable &&
                cls(
                  'cursor-pointer hover:border-gray-200 hover:shadow-sm',
                  'hover:border-white/10 hover:bg-[#2e2e32]'
                )
            )}
          >
            <p className="text-xs font-semibold text-muted-foreground">{s.label}</p>
            <p className="mt-2 text-2xl font-extrabold">{s.value}</p>
            {s.change && (
              <p
                className={cn(
                  'mt-1 text-xs font-bold',
                  s.trend === 'down' ? 'text-rose-500' : 'text-emerald-500'
                )}
              >
                {s.trend === 'down' ? '↓' : '↑'} {s.change}
              </p>
            )}
            {clickable && (
              <ChevronRight
                className={cn(
                  'absolute top-3 right-3 w-4 h-4 shrink-0',
                  cls('text-gray-400', 'text-zinc-500')
                )}
              />
            )}
            {/* #193/T5: 待审批角标——waiting_user_input 计数，放右上 ChevronRight 左侧避开 */}
            {s.badge && s.badge.count > 0 && (
              <span
                className={cn(
                  'absolute top-3 right-9 inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 text-[10px] font-bold text-white rounded-full',
                  s.badge.tone === 'primary' ? 'bg-primary' : 'bg-amber-500',
                )}
              >
                {s.badge.count}
              </span>
            )}
          </Tag>
        );
      })}
    </div>
  );
}
