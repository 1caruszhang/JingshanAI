/**
 * ResourcePicker — 多选资源包装组件（#156/T3 抽出，T4 审核页推荐区复用）。
 *
 * 从 DistributionPlazaView 迁出「按 channel_type 折叠面板分组 + 卡片网格」
 * 渲染。承载三种状态（loading / unavailable / ready），把选择状态交给外部
 * 受控（selectedIds + onToggleSelect），本组件无内部状态——保持 T2 广场
 * 纯展示语义的同时让 T3/T4 复用同一渲染层。
 *
 * 每个 ResourceCard 注入 selected + onToggleSelect；recommendedIds（可选）
 * 给 T4 推荐场景标记前 N 个推荐资源。
 *
 * TODO（#156 spec 单测 AC）：项目当前无前端组件单测框架（仅 @playwright/test
 * 用于 e2e），ResourcePicker 的多选状态/推荐标记/展开全部由 e2e 覆盖；待引入
 * vitest/jest 后补单测。
 */
import {useMemo} from 'react';
import {cn} from '@/lib/utils';
import {useTheme} from '@/hooks/use-theme';
import {Skeleton} from '@/components/ui/skeleton';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@/components/ui/accordion';
import {AlertCircle, Megaphone} from 'lucide-react';
import {channelTypeLabel, platformLabel} from '@/lib/chaojimeijie-labels';
import type {ChaojimeijieAnyResource} from '@/types/domain';
import ResourceCard from './ResourceCard';

export interface ResourcePickerProps {
  resources: ChaojimeijieAnyResource[];
  loading: boolean;
  /** true：凭据未配置 / API 失败 → 友好空状态。 */
  unavailable: boolean;
  /** 受控：当前选中的资源 id 集合。 */
  selectedIds: Set<number>;
  /** 切换某资源的选中态（外部管理 Set 的不可变性）。 */
  onToggleSelect: (id: number) => void;
  /** T4 推荐场景：被标记为推荐的资源 id 集合；T3 广场不传。 */
  recommendedIds?: Set<number>;
  /** 当前展开的分组的可读标签列表（面包屑用）；onActiveGroupsChange 回调上报。 */
  onActiveGroupsChange?: (labels: string[]) => void;
}

export default function ResourcePicker({
  resources,
  loading,
  unavailable,
  selectedIds,
  onToggleSelect,
  recommendedIds,
  onActiveGroupsChange,
}: ResourcePickerProps) {
  const {t, cls} = useTheme();

  // 按 kind 选分组键：news → channelType，we-media → platform。
  // null/unknown 归入「其他」（news code 100 / we-media code 22）。
  // 用 Map 保留首次出现顺序，让面板呈现稳定的领域排列。
  const isWeMedia = resources[0]?.kind === 'we-media';
  const grouped = useMemo(() => {
    const map = new Map<string, {code: number | null; items: ChaojimeijieAnyResource[]}>();
    const fallbackCode = isWeMedia ? 22 : 100; // we-media OTHER=22；news 其他频道=100
    for (const r of resources) {
      // 显式 kind 判别，收窄联合类型（TS 无法靠外部 boolean 自动收窄）
      const raw = r.kind === 'we-media' ? r.platform : r.channelType;
      const key = String(raw ?? fallbackCode);
      const entry = map.get(key);
      if (entry) {
        entry.items.push(r);
      } else {
        map.set(key, {code: raw ?? fallbackCode, items: [r]});
      }
    }
    return Array.from(map.entries()).map(([key, val]) => ({key, ...val}));
  }, [resources, isWeMedia]);

  // 上报当前展开分组的可读标签（面包屑用）。defaultValue 全展开 → 初始上报全部。
  // Accordion onValueChange 给 value 数组（group.key），映射成 label 后回调。
  const reportLabels = (keys: string[]) => {
    if (!onActiveGroupsChange) return;
    const labels = keys
      .map((k) => grouped.find((g) => g.key === k))
      .filter((g): g is {key: string; code: number | null; items: ChaojimeijieAnyResource[]} => Boolean(g))
      .map((g) => (isWeMedia ? platformLabel(g.code) : channelTypeLabel(g.code)));
    onActiveGroupsChange(labels);
  };

  if (loading) {
    return (
      <div className="space-y-2">
        {Array.from({length: 4}).map((_, i) => (
          <Skeleton key={i} className="h-12 rounded-lg" />
        ))}
      </div>
    );
  }

  if (unavailable) {
    return (
      <div
        className={cn(
          'flex flex-col items-center justify-center py-16 px-4 text-center',
          cls('bg-white border border-gray-200/50 rounded-xl', 'bg-[#1c1c1f] border-white/5'),
        )}
      >
        <AlertCircle className={cn('w-10 h-10 mb-3', cls('text-amber-500', 'text-amber-400'))} />
        <p className={cn('text-sm', cls('text-amber-600', 'text-amber-400'))}>
          {t.agentPlazaChannelsUnavailable ??
            '未配置超级媒介（见 .env 的 CHAOJIMEIJIE_APPID）'}
        </p>
      </div>
    );
  }

  if (grouped.length === 0) {
    return (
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
    );
  }

  return (
    <Accordion
      type="multiple"
      className={cn('space-y-2', cls('', ''))}
      defaultValue={grouped.map((g) => g.key)}
      onValueChange={(value) => reportLabels(value as string[])}
    >
      {grouped.map((group) => {
        const label = isWeMedia ? platformLabel(group.code) : channelTypeLabel(group.code);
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
                <span className={cn('text-xs font-normal', cls('text-gray-400', 'text-zinc-500'))}>
                  {group.items.length} {t.distributionPlazaGroupCountSuffix ?? '家媒体'}
                </span>
              </span>
            </AccordionTrigger>
            <AccordionContent className="pt-2">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
                {group.items.map((r) => (
                  <ResourceCard
                    key={r.id}
                    resource={r}
                    selected={selectedIds.has(r.id)}
                    onToggleSelect={() => onToggleSelect(r.id)}
                    recommended={recommendedIds?.has(r.id) ?? false}
                  />
                ))}
              </div>
            </AccordionContent>
          </AccordionItem>
        );
      })}
    </Accordion>
  );
}
