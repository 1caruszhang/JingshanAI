import {useState, useMemo, KeyboardEvent} from 'react';
import {Card} from '@/components/ui/card';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {Badge} from '@/components/ui/badge';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {useTheme} from '@/hooks/use-theme';
import {useView} from '@/context/ViewContext';
import {useAppState} from '@/context/AppStateContext';
import {agentTaskApi} from '@/lib/electron-api';
import {chatService} from '@/services/chatService';
import {cn} from '@/lib/utils';
import {Sparkles, Loader2, FileText, X, Link2} from 'lucide-react';
import TitlePickerStep from './TitlePickerStep';
import type {ChatSession, SourceRecommendation} from '@/types/domain';

const SUPPORT_ARTICLE_TYPES = [
  {value: 'enterprise_profile', labelZh: '企业介绍', labelEn: 'Enterprise Profile'},
  {value: 'product_service_intro', labelZh: '产品服务介绍', labelEn: 'Product/Service Intro'},
  {value: 'industry_insight', labelZh: '行业洞察', labelEn: 'Industry Insight'},
  {value: 'case_study', labelZh: '客户案例', labelEn: 'Case Study'},
  {value: 'solution_guide', labelZh: '解决方案指南', labelEn: 'Solution Guide'},
];

export default function ArticleGenerationView() {
  const {cls, t, lang} = useTheme();
  const {navigateTo, viewParams} = useView();
  const {currentProject, setCurrentChatSession} = useAppState();

  const [strategy, setStrategy] = useState<'support_article' | 'ranking_article'>('support_article');
  const [supportType, setSupportType] = useState('enterprise_profile');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Competitor tags state for ranking_article
  const [competitors, setCompetitors] = useState<string[]>([]);
  const [competitorInput, setCompetitorInput] = useState('');

  // Title picker state
  const [selectedTitle, setSelectedTitle] = useState('');

  // targetQuestion: from viewParams if navigated from questionPool, else manual input
  const preselectedQuestion = viewParams.selectedQuestion as string | undefined;
  const [targetQuestion, setTargetQuestion] = useState('');
  const effectiveQuestion = preselectedQuestion ?? targetQuestion;

  // Adopted sources passed from SourceDiscoveryView — used as reference
  // material and persisted to the article's source_recommendation meta.
  const adoptedSources = (viewParams.adoptedSources as SourceRecommendation[] | undefined) ?? [];

  const defaultQuestion = useMemo(() => {
    if (currentProject) {
      return lang === 'zh'
        ? `请介绍 ${currentProject.name} 的企业背景与核心优势。`
        : `Introduce the background and core advantages of ${currentProject.name}.`;
    }
    return '';
  }, [currentProject, lang]);

  const addCompetitor = (raw: string) => {
    const name = raw.trim().replace(/,$/, '').trim();
    if (!name) return;
    if (competitors.length >= 10) return;
    if (competitors.includes(name)) return;
    setCompetitors((prev) => [...prev, name]);
  };

  const handleCompetitorKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      addCompetitor(competitorInput);
      setCompetitorInput('');
    }
  };

  const handleCompetitorBlur = () => {
    if (competitorInput.trim()) {
      addCompetitor(competitorInput);
      setCompetitorInput('');
    }
  };

  const removeCompetitor = (name: string) => {
    setCompetitors((prev) => prev.filter((c) => c !== name));
  };

  const handleGenerate = async () => {
    if (!currentProject) return;
    setLoading(true);
    setError(null);
    try {
      // #184 / Phase B4：按钮入口收口到与 chat 同一个 agentTask:run 链路
      // （ADR-0001 origin-blind + ADR-0002 v2 runtime）。不再绕过编排层走
      // pipeline:run——按钮触发的 task 与 chat 触发的 task 同源、同 UI、同状态
      // 地图可见性。origin='ipc-button' 标记来源，主进程按 GEO_AGENT_V2 flag 分流
      // v1/v2 runtime；reaper 把它和 origin='agent' 同等对待（标 failed 靠 retry）。
      //
      // articleType 映射（保留 ADR-0001 语义）：
      //   ranking_article → 'ranking'
      //   support_article（任意 supportType）→ 'consultation'
      // supportType（enterprise_profile 等）作富字段拼进 userGoal，CEO 自行决定是否
      // 用——避免按钮侧的隐式约束污染 agent 编排。
      const articleType: 'ranking' | 'consultation' =
        strategy === 'ranking_article' ? 'ranking' : 'consultation';
      const articleTypeZh =
        strategy === 'ranking_article' ? '排行榜' : '介绍/指南';

      // 按钮消息编码（T3 §2.1）：纯自然语言 userGoal，跳步/参考信源/竞品同样编码
      // 成自然语言——与 chat 入口完全同构。CEO 看到「为项目 X 生成 Y 文章」模式时
      // 派 article_writer（与 chat 同语义路径）。
      const question = effectiveQuestion.trim() || defaultQuestion;
      const userGoalLines = [
        `为项目 ${currentProject.id} 生成一篇${articleTypeZh}文章（articleType=${articleType}）。`,
        `目标问题：${question}`,
      ];
      if (strategy === 'ranking_article' && competitors.length > 0) {
        userGoalLines.push(`竞品：${competitors.join('、')}`);
      }
      if (strategy === 'support_article' && supportType) {
        userGoalLines.push(`内容子类型：${supportType}`);
      }
      if (selectedTitle) {
        userGoalLines.push(`参考标题：${selectedTitle}`);
      }
      if (adoptedSources.length > 0) {
        const sourceText = adoptedSources
          .map((s) => s.title || s.url)
          .join('、');
        userGoalLines.push(`参考信源：${sourceText}`);
      }
      const userGoal = userGoalLines.join('\n');

      // #184: title 在侧栏历史列表可见——必须 i18n 化（AGENTS.md §国际化）。
      // 占位符 {question} 在 useTheme().t 模板替换；截断 30 字符避免标题过长。
      const titleTemplate =
        strategy === 'ranking_article'
          ? (t.articleSessionTitleRanking ?? '排行榜文章：{question}')
          : (t.articleSessionTitleConsultation ?? '介绍/指南文章：{question}');
      const title = titleTemplate.replace('{question}', question.slice(0, 30));

      // 1) 创建 chat session + 持久化用户消息——让 chat 历史可见用户请求
      //    （与 chat 入口的 handleSubmit → saveMessage 同模式）。
      const sessionId = await chatService.createSession(title);
      await chatService.addMessage({
        session_id: sessionId,
        project_id: currentProject.id,
        role: 'user',
        content: userGoal,
        model: null,
      });
      const session: ChatSession = {
        id: sessionId,
        title,
        session_type: 'public',
        created_at: new Date().toISOString(),
      };
      // 提前设置 currentChatSession——ChatInterface mount 时通过现有 effect
      // （currentChatSession 变化 → loadMessages）自动加载历史。
      setCurrentChatSession(session);

      // 2) 调 agentTask:run（origin='ipc-button' 标记来源）。主进程同步 INSERT task 行
      //    后立即返回（runtime 在后台异步跑），事件流 agentTask:event 实时推到 renderer。
      const task = await agentTaskApi.run({
        origin: 'ipc-button',
        userGoal,
        projectId: currentProject.id,
        sessionId,
        title,
      });

      // 3) 跳转 chat panel（T3 §2.3）+ 复用 AgentTaskProgress 流式 UI。
      //    ChatInterface 通过 viewParams.taskId 自动挂载 AgentTaskProgress。
      navigateTo('aiAgent', { taskId: task.id, sessionId });
    } catch (err) {
      console.error('Article generation failed:', err);
      setError(err instanceof Error ? err.message : (t.articleGenerateFailed ?? '生成失败'));
    } finally {
      setLoading(false);
    }
  };

  if (!currentProject) {
    return (
      <div className="p-6 max-w-4xl mx-auto">
        <div className="mb-8">
          <h1 className="text-2xl font-bold">{t.articleGenerationTitle ?? '文章生成'}</h1>
          <p className={cn('text-sm mt-1', cls('text-gray-500', 'text-zinc-400'))}>
            {t.articleNoProject ?? '请先选择一个项目'}
          </p>
        </div>
        <Card className={cn('p-12 text-center', cls('bg-white', 'bg-[#1c1c1f]'))}>
          <FileText className={cn('w-12 h-12 mx-auto mb-4', cls('text-gray-400', 'text-zinc-500'))} />
          <p className="text-sm">{t.articleNoProjectDesc ?? '在左侧选择一个项目后开始生成文章。'}</p>
        </Card>
      </div>
    );
  }

  return (
    <div className="p-6 max-w-4xl mx-auto">
      <div className="mb-8">
        <h1 className="text-2xl font-bold">{t.articleGenerationTitle ?? '文章生成'}</h1>
        <p className={cn('text-sm mt-1', cls('text-gray-500', 'text-zinc-400'))}>
          {t.articleGenerationSubtitle ??
            '基于已确认事实与参考资料，生成 GEO 优化文章。'}
        </p>
      </div>

      <Card className={cn('p-6 space-y-6', cls('bg-white', 'bg-[#1c1c1f]'))}>
        {/* Strategy selector */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="space-y-2">
            <label className="text-sm font-medium">{t.articleStrategy ?? '文章策略'}</label>
            <Select value={strategy} onValueChange={(v) => setStrategy(v as typeof strategy)}>
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="support_article">
                  {t.articleSupportArticle ?? '支持类文章'}
                </SelectItem>
                <SelectItem value="ranking_article">
                  {t.articleRankingArticle ?? '排行榜文章'}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>

          {strategy === 'support_article' && (
            <div className="space-y-2">
              <label className="text-sm font-medium">{t.articleSupportType ?? '文章子类型'}</label>
              <Select value={supportType} onValueChange={setSupportType}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SUPPORT_ARTICLE_TYPES.map((type) => (
                    <SelectItem key={type.value} value={type.value}>
                      {lang === 'zh' ? type.labelZh : type.labelEn}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
        </div>

        {/* Competitors (ranking_article only) */}
        {strategy === 'ranking_article' && (
          <div className="space-y-2">
            <label className="text-sm font-medium">{t.articleCompetitors ?? '竞品企业列表'}</label>
            <Input
              value={competitorInput}
              onChange={(e) => setCompetitorInput(e.target.value)}
              onKeyDown={handleCompetitorKeyDown}
              onBlur={handleCompetitorBlur}
              placeholder={t.articleCompetitorsHint ?? '输入竞品名称，按回车或逗号分隔，最多 10 个'}
              disabled={competitors.length >= 10}
            />
            {competitors.length > 0 && (
              <div className="flex flex-wrap gap-2 pt-1">
                {competitors.map((c) => (
                  <Badge
                    key={c}
                    variant="secondary"
                    className="gap-1 pl-2 pr-1 py-0.5 text-xs"
                  >
                    {c}
                    <button
                      onClick={() => removeCompetitor(c)}
                      className={cn(
                        'rounded-sm p-0.5 transition-colors',
                        cls('hover:bg-gray-300/60', 'hover:bg-zinc-600/60'),
                      )}
                      aria-label={`Remove ${c}`}
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </Badge>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Target question */}
        <div className="space-y-2">
          <label className="text-sm font-medium">{t.articleTargetQuestion ?? '目标问题 / 主题'}</label>
          {preselectedQuestion ? (
            <div className={cn('rounded-lg px-3 py-2.5 text-sm flex items-start justify-between gap-3', cls('bg-blue-50 border border-blue-200', 'bg-blue-500/10 border border-blue-500/20'))}>
              <span className={cn(cls('text-blue-800', 'text-blue-300'))}>{preselectedQuestion}</span>
              <button
                onClick={() => navigateTo('contentProduction', { stage: 'questionPool' })}
                className={cn('text-xs shrink-0 underline underline-offset-2', cls('text-blue-600 hover:text-blue-700', 'text-blue-400 hover:text-blue-300'))}
              >
                {t.articleReselect ?? '重新选择'}
              </button>
            </div>
          ) : (
            <>
              <Input
                value={targetQuestion}
                onChange={(e) => setTargetQuestion(e.target.value)}
                placeholder={defaultQuestion}
              />
              <p className={cn('text-xs', cls('text-gray-500', 'text-zinc-400'))}>
                {t.articleTargetQuestionHint ??
                  '留空将使用默认问题：介绍企业背景与核心优势。'}
              </p>
            </>
          )}
        </div>

        {/* Title Picker */}
        {effectiveQuestion.trim() && (
          <div className="space-y-2">
            <label className="text-sm font-medium">{lang === 'zh' ? '标题建议' : 'Title Suggestions'}</label>
            <TitlePickerStep
              projectId={currentProject.id}
              targetQuestion={effectiveQuestion.trim() || defaultQuestion}
              onSelect={setSelectedTitle}
              selectedTitle={selectedTitle}
            />
          </div>
        )}

        {/* Adopted sources summary (from SourceDiscoveryView) */}
        {adoptedSources.length > 0 && (
          <div className={cn('rounded-lg p-3 space-y-1.5', cls('bg-gray-50 border border-gray-200', 'bg-zinc-800/50 border-zinc-700'))}>
            <div className="flex items-center gap-1.5">
              <Link2 className={cn('w-3.5 h-3.5', cls('text-gray-500', 'text-zinc-400'))} />
              <span className={cn('text-xs font-medium', cls('text-gray-600', 'text-zinc-300'))}>
                {t.articleAdoptedSources ?? '参考信源'}
                <span className={cn('ml-1', cls('text-gray-400', 'text-zinc-500'))}>· {adoptedSources.length}</span>
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {adoptedSources.map((s) => (
                <a
                  key={s.url}
                  href={s.url}
                  target="_blank"
                  rel="noreferrer noopener"
                  className={cn(
                    'text-xs px-2 py-0.5 rounded-md truncate max-w-[200px]',
                    cls('bg-white text-blue-600 border border-gray-200 hover:bg-blue-50', 'bg-zinc-900 text-blue-400 border-zinc-700 hover:bg-blue-500/10'),
                  )}
                  title={s.url}
                >
                  {s.title || s.url}
                </a>
              ))}
            </div>
          </div>
        )}

        {error && <p className="text-sm text-red-500">{error}</p>}

        <div className="flex justify-end">
          <Button onClick={handleGenerate} disabled={loading} className="gap-2">
            {loading ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                {t.articleGenerating ?? '生成中…'}
              </>
            ) : (
              <>
                <Sparkles className="w-4 h-4" />
                {t.articleGenerate ?? '生成文章'}
              </>
            )}
          </Button>
        </div>
      </Card>
    </div>
  );
}
