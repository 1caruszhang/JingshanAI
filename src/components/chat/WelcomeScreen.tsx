'use client';

import {motion} from 'motion/react';
import {Suggestions, Suggestion} from '@/components/ai-elements/suggestion';
import {useTheme} from '@/hooks/use-theme';
import {useAppState} from '@/context/AppStateContext';
import {cn} from '@/lib/utils';
import type {Lang} from '@/lib/i18n';

interface WelcomeScreenProps {
  onSuggestionSelect: (text: string) => void;
}

/**
 * 按本机时段返回问候词。四段切分（含「中午好」）：
 *   5–11 早上好 / 12–13 中午好 / 14–17 下午好 / 18–4 晚上好
 * 调用方负责拼用户名；用户名缺失时直接用本词作为标题。
 */
function timeGreeting(lang: Lang, hour: number): string {
  if (lang === 'zh') {
    if (hour >= 5 && hour <= 11) return '早上好';
    if (hour >= 12 && hour <= 13) return '中午好';
    if (hour >= 14 && hour <= 17) return '下午好';
    return '晚上好';
  }
  if (hour >= 5 && hour <= 11) return 'Good morning';
  if (hour >= 12 && hour <= 13) return 'Good noon';
  if (hour >= 14 && hour <= 17) return 'Good afternoon';
  return 'Good evening';
}

export default function WelcomeScreen({onSuggestionSelect}: WelcomeScreenProps) {
  const {t, cls, lang} = useTheme();
  const {currentUser} = useAppState();

  const suggestions = [
    t.chatSuggestionWritingDesc,
    t.chatSuggestionAnalysisDesc,
    t.chatSuggestionOptimizeDesc,
    t.chatSuggestionPublishDesc,
  ];

  // 时段问候 + 用户名；用户名缺失时只显示时段问候（如「早上好」），不带用户名。
  // 中文用全角「，」，英文用 ", "。
  const userName = currentUser?.userName?.trim();
  const timePart = timeGreeting(lang, new Date().getHours());
  const greeting = userName
    ? lang === 'zh'
      ? `${timePart}，${userName}`
      : `${timePart}, ${userName}`
    : timePart;

  return (
    <motion.div
      initial={{opacity: 0, y: 12}}
      animate={{opacity: 1, y: 0}}
      transition={{duration: 0.4, ease: [0.16, 1, 0.3, 1] as const}}
      className="flex flex-col items-center justify-center flex-1 w-full max-w-2xl mx-auto px-4 py-8"
    >
      <div className="text-center mb-8">
        <h1 className={cn(
          'text-2xl md:text-3xl font-bold tracking-tight mb-2',
          cls('text-gray-900', 'text-white'),
        )}>
          {greeting}
        </h1>
        <p className="text-base text-muted-foreground max-w-md mx-auto leading-relaxed">
          {t.chatWelcomeSubtitle}
        </p>
      </div>

      <Suggestions className="w-full justify-center">
        {suggestions.map((text) => (
          <Suggestion
            key={text}
            suggestion={text}
            onClick={onSuggestionSelect}
            className="rounded-full px-4 py-2 text-sm"
          />
        ))}
      </Suggestions>
    </motion.div>
  );
}
