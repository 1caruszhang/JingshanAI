/**
 * StatListSheet — reusable sheet for dashboard stat-card drill-down.
 *
 * Contract (T1 #108, locked here, consumed by T2/T4/T5):
 *   <StatListSheet
 *     open={boolean}
 *     onOpenChange={(o:boolean)=>void}
 *     title={string}                 // i18n key result, e.g. "企业事实"
 *     subtitle?: string              // e.g. "共 8 条，跨 3 个项目"
 *     items: StatListItem[]          // rows; onClick absence => read-only row
 *     loading?: boolean              // skeleton rows
 *     empty?: { message: string; cta?: ReactNode }   // empty state (+ optional CTA)
 *     side?: 'right' | 'left'        // default 'right' (matches ChatHistoryDrawer / ArticleDetailSheet)
 *     width?: 'sm' | 'md' | 'lg'     // default 'md' => sm:max-w-md
 *   />
 *
 * Row contract — StatListItem:
 *   { id: React.Key; primary: string; secondary?: string; trailing?: ReactNode; onClick?: ()=>void }
 *   - onClick present  => clickable row (button) + ChevronRight affordance, hover bg, cursor-pointer
 *   - onClick absent   => read-only row (div), no chevron, no hover affordance
 *
 * Visual decisions (locked, see #108 resolution):
 *   - right side; ESC + overlay-click close are native to radix Sheet (no extra work)
 *   - header pinned (SheetHeader), body scrolls (overflow-y-auto on content)
 *   - row affordance mirrors ContentDashboardView's per-project button (lines 67-98)
 *   - loading = 4 Skeleton rows; empty = EmptyState with optional action CTA
 */
import * as React from 'react';
import { cn } from '@/lib/utils';
import { useTheme } from '../../hooks/use-theme';
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from '@/components/ui/sheet';
import { Skeleton } from '../ui/skeleton';
import { EmptyState } from '../ui/empty-state';
import { ChevronRight, ListIcon } from 'lucide-react';

export interface StatListItem {
  id: React.Key;
  /** main label, e.g. project name or task title */
  primary: string;
  /** optional secondary line, e.g. "5 条已确认" or a timestamp */
  secondary?: string;
  /** optional trailing node, e.g. a count badge — rendered before the chevron for clickable rows */
  trailing?: React.ReactNode;
  /** if present, the row is clickable and navigates on click */
  onClick?: () => void;
}

export interface StatListSheetEmpty {
  message: string;
  /** optional CTA, e.g. a <Button> that navigates to project creation */
  cta?: React.ReactNode;
}

export interface StatListSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  subtitle?: string;
  items: StatListItem[];
  loading?: boolean;
  empty?: StatListSheetEmpty;
  side?: 'right' | 'left';
  width?: 'sm' | 'md' | 'lg';
}

const WIDTH_CLASS: Record<NonNullable<StatListSheetProps['width']>, string> = {
  sm: 'w-full sm:max-w-sm',
  md: 'w-full sm:max-w-md',
  lg: 'w-full sm:max-w-3xl',
};

export default function StatListSheet({
  open,
  onOpenChange,
  title,
  subtitle,
  items,
  loading = false,
  empty,
  side = 'right',
  width = 'md',
}: StatListSheetProps) {
  const { cls, t } = useTheme();

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side={side}
        className={cn(
          WIDTH_CLASS[width],
          'p-0 overflow-y-auto',
          cls('bg-white', 'bg-[#1c1c1f]')
        )}
      >
        <SheetHeader className="p-4 pb-3 border-b sticky top-0 z-10 bg-inherit">
          <SheetTitle className="text-base font-bold">{title}</SheetTitle>
          {subtitle && <SheetDescription>{subtitle}</SheetDescription>}
        </SheetHeader>

        <div className="p-3">
          {loading ? (
            <div className="space-y-2">
              {Array.from({ length: 4 }).map((_, i) => (
                <Skeleton key={i} className="h-14 rounded-xl" />
              ))}
            </div>
          ) : items.length === 0 ? (
            <div className="py-12 flex justify-center">
              <EmptyState
                icon={<ListIcon className="w-8 h-8" />}
                title={empty?.message ?? (t.statSheetEmptyDefault ?? '暂无内容')}
                action={empty?.cta}
              />
            </div>
          ) : (
            <div className="space-y-1.5">
              {items.map((item) => {
                const clickable = !!item.onClick;
                const Tag = clickable ? 'button' : 'div';
                return (
                  <Tag
                    key={item.id}
                    {...(clickable
                      ? { onClick: item.onClick, type: 'button' as const }
                      : {})}
                    className={cn(
                      'w-full flex items-center gap-3 p-3 rounded-xl border transition-colors text-left',
                      cls(
                        clickable
                          ? 'bg-gray-50 border-gray-100 hover:border-gray-200 hover:shadow-sm cursor-pointer'
                          : 'bg-gray-50 border-gray-100',
                        clickable
                          ? 'bg-[#27272a] border-white/5 hover:border-white/10 hover:bg-[#2e2e32] cursor-pointer'
                          : 'bg-[#27272a] border-white/5'
                      )
                    )}
                  >
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-bold truncate">{item.primary}</p>
                      {item.secondary && (
                        <p className="mt-0.5 text-xs text-muted-foreground truncate">
                          {item.secondary}
                        </p>
                      )}
                    </div>
                    {item.trailing && (
                      <div className="shrink-0">{item.trailing}</div>
                    )}
                    {clickable && (
                      <ChevronRight
                        className={cn(
                          'w-4 h-4 shrink-0',
                          cls('text-gray-400', 'text-zinc-500')
                        )}
                      />
                    )}
                  </Tag>
                );
              })}
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
