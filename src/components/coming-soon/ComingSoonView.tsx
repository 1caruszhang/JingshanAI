/**
 * Coming Soon 视图。
 *
 * 合并原 autoLearning + aiWebBuilder 两个骨架视图。把它们的描述提炼成卡片，
 * 统一在"敬请期待"入口下展示，避免侧栏出现两个无功能入口。
 */
import {cn} from '@/lib/utils';
import {useTheme} from '@/hooks/use-theme';
import {Card} from '@/components/ui/card';
import {Badge} from '@/components/ui/badge';
import {BookOpen, Globe, Sparkles} from 'lucide-react';

interface ComingSoonItem {
  icon: React.ComponentType<{className?: string}>;
  titleKey: 'comingSoonAutoLearningTitle' | 'comingSoonAiWebBuilderTitle';
  descKey: 'comingSoonAutoLearningDesc' | 'comingSoonAiWebBuilderDesc';
}

const ITEMS: ComingSoonItem[] = [
  {icon: BookOpen, titleKey: 'comingSoonAutoLearningTitle', descKey: 'comingSoonAutoLearningDesc'},
  {icon: Globe, titleKey: 'comingSoonAiWebBuilderTitle', descKey: 'comingSoonAiWebBuilderDesc'},
];

export default function ComingSoonView() {
  const {t, cls} = useTheme();

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-6">
      <div className="flex items-start gap-3">
        <div className="flex items-center justify-center w-10 h-10 rounded-xl bg-[#0070F3]/10 text-[#0070F3] shrink-0">
          <Sparkles className="w-5 h-5" />
        </div>
        <div>
          <h1 className={cn('text-2xl font-bold', cls('text-gray-900', 'text-white'))}>
            {t.comingSoonTitle ?? '敬请期待'}
          </h1>
          <p className={cn('text-sm mt-1', cls('text-gray-500', 'text-zinc-400'))}>
            {t.comingSoonSubtitle ?? '以下能力正在开发中，敬请期待。'}
          </p>
        </div>
      </div>

      <div className="grid gap-4">
        {ITEMS.map(({icon: Icon, titleKey, descKey}) => (
          <Card key={titleKey} className={cn('p-5 flex items-start gap-4', cls('bg-white', 'bg-[#1c1c1f]'))}>
            <div
              className={cn(
                'flex items-center justify-center w-10 h-10 rounded-lg shrink-0',
                cls('bg-gray-100 text-gray-500', 'bg-white/5 text-zinc-400'),
              )}
            >
              <Icon className="w-5 h-5" />
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 mb-1">
                <h2 className={cn('text-base font-bold', cls('text-gray-900', 'text-white'))}>
                  {t[titleKey] ?? titleKey}
                </h2>
                <Badge variant="outline" className="text-[10px] px-1.5 py-0 text-amber-600 dark:text-amber-400 border-amber-500/30">
                  {t.comingSoonBadge ?? '开发中'}
                </Badge>
              </div>
              <p className={cn('text-sm leading-relaxed', cls('text-gray-600', 'text-zinc-300'))}>
                {t[descKey] ?? descKey}
              </p>
            </div>
          </Card>
        ))}
      </div>
    </div>
  );
}
