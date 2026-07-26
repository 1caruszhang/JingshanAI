/**
 * Agent 广场·Skill 卡片。
 *
 * 展示一个 Skill 的：name / description / owner agent tag / risk 徽章 / migrated 徽章。
 *
 * 视觉互联：owner agent tag 的颜色复用 AgentCard 的 agentAccent，让用户一眼看到
 * skill 归属哪个 agent。migrated 用绿（已上线）/ 琥珀（升级中）徽章。
 */
import {cn} from '@/lib/utils';
import {useTheme} from '@/hooks/use-theme';
import {Card} from '@/components/ui/card';
import {Badge} from '@/components/ui/badge';
import {Puzzle, CheckCircle2, Loader2} from 'lucide-react';
import {AGENTS, type SkillCatalogEntry} from './catalog';
import {agentAccent} from './AgentCard';

interface SkillCardProps {
  skill: SkillCatalogEntry;
}

export default function SkillCard({skill}: SkillCardProps) {
  const {t, cls, lang} = useTheme();
  const owner = skill.ownerAgent ? AGENTS.find((a) => a.id === skill.ownerAgent) : null;
  const accent = skill.ownerAgent ? agentAccent(skill.ownerAgent) : null;
  const riskLabelMap: Record<string, string> = {
    low: t.riskLevelLow ?? '低',
    medium: t.riskLevelMedium ?? '中',
    high: t.riskLevelHigh ?? '高',
  };
  const riskVariant = (r: string): 'secondary' | 'destructive' | 'outline' =>
    r === 'high' ? 'destructive' : r === 'medium' ? 'secondary' : 'outline';

  return (
    <Card
      className={cn(
        'p-4 flex flex-col gap-2 h-full transition-shadow hover:shadow-md',
        cls('bg-white border-gray-200/50', 'bg-[#1c1c1f] border-white/5'),
      )}
    >
      {/* 标题行 */}
      <div className="flex items-start gap-2">
        <Puzzle className={cn('w-4 h-4 mt-0.5 shrink-0', cls('text-gray-400', 'text-zinc-500'))} />
        <h4 className={cn('text-sm font-bold leading-tight flex-1 min-w-0 break-all', cls('text-gray-900', 'text-white'))}>
          {skill.name}
        </h4>
      </div>

      {/* 描述 */}
      <p className={cn('text-xs leading-relaxed line-clamp-2', cls('text-gray-600', 'text-zinc-300'))}>
        {skill.description}
      </p>

      {/* owner tag（视觉互联：颜色复用 agent 主题色） */}
      <div className="flex items-center gap-1.5 flex-wrap mt-1">
        {owner && accent ? (
          <span className={cn('inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border', accent.chip)}>
            {lang === 'zh' ? owner.nameZh : owner.nameEn}
          </span>
        ) : (
          <span
            className={cn(
              'inline-flex items-center text-[10px] px-1.5 py-0.5 rounded border',
              cls('text-gray-400 border-gray-200', 'text-zinc-500 border-zinc-700'),
            )}
          >
            {t.skillCardOwner ?? '归属'}: —
          </span>
        )}

        {/* migrated 状态 */}
        {skill.migrated ? (
          <Badge className="text-[10px] px-1.5 py-0 gap-0.5 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20">
            <CheckCircle2 className="w-2.5 h-2.5" />
            {t.skillStatusMigrated ?? '已上线'}
          </Badge>
        ) : (
          <Badge className="text-[10px] px-1.5 py-0 gap-0.5 bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20">
            <Loader2 className="w-2.5 h-2.5" />
            {t.skillStatusUpgrading ?? '升级中'}
          </Badge>
        )}

        {/* 风险 */}
        <Badge variant={riskVariant(skill.riskLevel)} className="text-[10px] px-1.5 py-0">
          {t.skillCardRisk ?? '风险'}: {riskLabelMap[skill.riskLevel] ?? skill.riskLevel}
        </Badge>
      </div>
    </Card>
  );
}
