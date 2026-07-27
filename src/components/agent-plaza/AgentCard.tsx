/**
 * Agent 广场·Agent 卡片。
 *
 * 展示一个子 Agent 的：name / role / 工具数 / skill 数 / 状态徽章 / 工具清单。
 * planned 状态用虚线边 + 灰色调，ready 用实色边 + 该 agent 的主题色头部条。
 *
 * 主题色（agentAccent）用于：卡片头部色条 + 该 agent 持有的 skill 卡片 owner tag
 * 颜色（见 SkillCard），实现"双区视觉互联"。
 */
import {cn} from '@/lib/utils';
import {useTheme} from '@/hooks/use-theme';
import {Card} from '@/components/ui/card';
import {Badge} from '@/components/ui/badge';
import {Bot, Wrench, Sparkles, ShieldCheck, Database, HelpCircle, Globe, FileText} from 'lucide-react';
import type {AgentCatalogEntry} from './catalog';

/** agent 主题色映射——亮/暗模式下统一的 Tailwind class 串。 */
const ACCENT: Record<string, {bar: string; text: string; chip: string}> = {
  ceo: {
    bar: 'bg-[#0070F3]',
    text: 'text-[#0070F3]',
    chip: 'bg-[#0070F3]/10 text-[#0070F3] border-[#0070F3]/20',
  },
  'knowledge-agent': {
    bar: 'bg-purple-500',
    text: 'text-purple-600 dark:text-purple-400',
    chip: 'bg-purple-500/10 text-purple-600 dark:text-purple-400 border-purple-500/20',
  },
  'fact-agent': {
    bar: 'bg-cyan-500',
    text: 'text-cyan-600 dark:text-cyan-400',
    chip: 'bg-cyan-500/10 text-cyan-600 dark:text-cyan-400 border-cyan-500/20',
  },
  'article-writer': {
    bar: 'bg-emerald-500',
    text: 'text-emerald-600 dark:text-emerald-400',
    chip: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20',
  },
  'review-agent': {
    bar: 'bg-amber-500',
    text: 'text-amber-600 dark:text-amber-400',
    chip: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20',
  },
  'publish-agent': {
    bar: 'bg-gray-400',
    text: 'text-gray-500 dark:text-zinc-400',
    chip: 'bg-gray-100 text-gray-500 dark:bg-white/5 dark:text-zinc-400 border-gray-200 dark:border-white/10',
  },
  'general-purpose-agent': {
    bar: 'bg-gray-400',
    text: 'text-gray-500 dark:text-zinc-400',
    chip: 'bg-gray-100 text-gray-500 dark:bg-white/5 dark:text-zinc-400 border-gray-200 dark:border-white/10',
  },
};

/** 取 agent 主题色（供 SkillCard 复用 owner tag 颜色）。 */
export function agentAccent(agentId: string) {
  return ACCENT[agentId] ?? ACCENT['publish-agent'];
}

/** agent 图标映射。 */
const ICON: Record<string, React.ComponentType<{className?: string}>> = {
  ceo: Bot,
  'knowledge-agent': Database,
  'fact-agent': HelpCircle,
  'article-writer': FileText,
  'review-agent': ShieldCheck,
  'publish-agent': Globe,
  'general-purpose-agent': Sparkles,
};

interface AgentCardProps {
  agent: AgentCatalogEntry;
}

export default function AgentCard({agent}: AgentCardProps) {
  const {t, cls, lang} = useTheme();
  const accent = agentAccent(agent.id);
  const Icon = ICON[agent.id] ?? Bot;
  const isPlanned = agent.status === 'planned';
  const name = lang === 'zh' ? agent.nameZh : agent.nameEn;
  const role = lang === 'zh' ? agent.roleZh : agent.roleEn;

  return (
    <Card
      className={cn(
        'relative overflow-hidden flex flex-col h-full transition-shadow hover:shadow-md',
        cls('bg-white', 'bg-[#1c1c1f]'),
        isPlanned
          ? cls('border-2 border-dashed border-gray-200', 'border-2 border-dashed border-zinc-700')
          : cls('border border-gray-200/50', 'border-white/5'),
      )}
    >
      {/* 顶部主题色条（ready 才有） */}
      {!isPlanned && <div className={cn('h-1 w-full', accent.bar)} />}

      <div className="p-4 flex flex-col gap-3 flex-1">
        {/* 标题行 */}
        <div className="flex items-start gap-3">
          <div
            className={cn(
              'flex items-center justify-center w-9 h-9 rounded-lg shrink-0',
              accent.chip,
            )}
          >
            <Icon className="w-5 h-5" />
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className={cn('text-sm font-bold leading-tight', cls('text-gray-900', 'text-white'))}>{name}</h3>
              {isPlanned ? (
                <Badge variant="outline" className="text-[10px] px-1.5 py-0">
                  {t.agentStatusPlanned ?? '规划中'}
                </Badge>
              ) : (
                <Badge className="text-[10px] px-1.5 py-0 bg-[#0070F3]/10 text-[#0070F3] border-[#0070F3]/20">
                  {t.agentStatusReady ?? '已就绪'}
                </Badge>
              )}
            </div>
            <p className={cn('text-xs mt-0.5', cls('text-gray-500', 'text-zinc-400'))}>{role}</p>
          </div>
        </div>

        {/* 描述 */}
        <p className={cn('text-xs leading-relaxed line-clamp-3', cls('text-gray-600', 'text-zinc-300'))}>
          {agent.description}
        </p>

        {/* 统计 */}
        <div className="flex items-center gap-3 text-xs">
          <span className={cn('flex items-center gap-1', cls('text-gray-500', 'text-zinc-400'))}>
            <Wrench className="w-3 h-3" />
            <span className="font-bold">{agent.tools.length}</span>
            <span>{t.agentCardTools ?? '工具'}</span>
          </span>
          <span className={cn('flex items-center gap-1', cls('text-gray-500', 'text-zinc-400'))}>
            <Sparkles className="w-3 h-3" />
            <span className="font-bold">{agent.skills.length}</span>
            <span>{t.agentCardSkills ?? 'Skill'}</span>
          </span>
        </div>

        {/* 工具清单（planned 不显示，因为没有工具） */}
        {!isPlanned && agent.tools.length > 0 && (
          <div className="flex flex-wrap gap-1 mt-auto pt-2 border-t border-dashed border-gray-100 dark:border-zinc-800">
            {agent.tools.map((tool) => (
              <code
                key={tool}
                className={cn(
                  'text-[10px] px-1.5 py-0.5 rounded font-mono',
                  cls('bg-gray-100 text-gray-600', 'bg-white/5 text-zinc-400'),
                )}
              >
                {tool}
              </code>
            ))}
          </div>
        )}
      </div>
    </Card>
  );
}
