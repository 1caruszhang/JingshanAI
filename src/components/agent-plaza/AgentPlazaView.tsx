/**
 * Agent 广场视图。
 *
 * 双区网格布局：上半区是子 Agent 卡片（7 个：5 ready + 2 planned），下半区是 Skill
 * 卡片（18 个）。两区通过 owner tag 颜色视觉互联——Skill 卡片的归属色与对应 Agent
 * 卡片的头部色条一致。
 *
 * 数据源：./catalog.ts（静态写死，基于真实 AGENT.md / SKILL.md frontmatter）。
 */
import {cn} from '@/lib/utils';
import {useTheme} from '@/hooks/use-theme';
import {AGENTS, SKILLS} from './catalog';
import AgentCard from './AgentCard';
import SkillCard from './SkillCard';

export default function AgentPlazaView() {
  const {t, cls} = useTheme();

  // ready 在前，planned 在后（视觉上让就绪的 agent 优先可见）
  const sortedAgents = [...AGENTS].sort((a, b) => {
    if (a.status === b.status) return 0;
    return a.status === 'ready' ? -1 : 1;
  });

  return (
    <div className="space-y-8 pb-8">
      {/* 标题 */}
      <div>
        <h1 className={cn('text-3xl font-bold tracking-tight', cls('text-gray-900', 'text-white'))}>
          {t.agentPlazaTitle ?? 'Agent 广场'}
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {t.agentPlazaSubtitle ?? '查看 GEO Agent 体系下的子 Agent 与 Skill，了解它们的能力与相互依赖。'}
        </p>
      </div>

      {/* Agent 区 */}
      <section>
        <h2 className={cn('text-sm font-bold mb-3 flex items-center gap-2', cls('text-gray-700', 'text-zinc-200'))}>
          <span className="inline-block w-1 h-4 rounded-full bg-[#0070F3]" />
          {t.agentPlazaAgentsSection ?? '子 Agent'}
          <span className={cn('text-xs font-normal', cls('text-gray-400', 'text-zinc-500'))}>
            {AGENTS.filter((a) => a.status === 'ready').length}/{AGENTS.length}
          </span>
        </h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
          {sortedAgents.map((agent) => (
            <AgentCard key={agent.id} agent={agent} />
          ))}
        </div>
      </section>

      {/* Skill 区 */}
      <section>
        <h2 className={cn('text-sm font-bold mb-3 flex items-center gap-2', cls('text-gray-700', 'text-zinc-200'))}>
          <span className="inline-block w-1 h-4 rounded-full bg-[#0070F3]" />
          {t.agentPlazaSkillsSection ?? 'Skill'}
          <span className={cn('text-xs font-normal', cls('text-gray-400', 'text-zinc-500'))}>
            {SKILLS.filter((s) => s.migrated).length}/{SKILLS.length} {t.skillStatusMigrated ?? '已上线'}
          </span>
        </h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
          {SKILLS.map((skill) => (
            <SkillCard key={skill.id} skill={skill} />
          ))}
        </div>
      </section>
    </div>
  );
}
