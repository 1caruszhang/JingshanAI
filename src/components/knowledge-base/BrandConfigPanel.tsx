import {useState, useEffect, useCallback} from 'react';
import {Card} from '@/components/ui/card';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {Spinner} from '@/components/ui/spinner';
import {brandConfigApi} from '@/lib/electron-api';
import {useTheme} from '@/hooks/use-theme';
import {toast} from '@/lib/toast';
import {cn} from '@/lib/utils';
import type {BrandConfig, ArticleType} from '@/types/domain';
import {
  Building2,
  Briefcase,
  Trophy,
  Tag,
  Ban,
  Plus,
  X,
  Save,
  ListChecks,
  KeyRound,
  AlignLeft,
} from 'lucide-react';

/**
 * #131/T3b (task 5): 项目级品牌配置编辑器。
 *
 * 在 KbIngestPanel 的「品牌配置」tab 中渲染。mount 时通过 brandConfigApi.get
 * 拉取本项目配置进 draft，inline 表单式编辑，单「保存」按钮调用
 * brandConfigApi.update 整体回写（后端字段为 replace 语义）。
 */
export default function BrandConfigPanel({projectId}: {projectId: number}) {
  const {cls, t} = useTheme();
  const [draft, setDraft] = useState<BrandConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const config = await brandConfigApi.get(projectId);
      setDraft(config);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    load();
  }, [load]);

  const handleSave = async () => {
    if (!draft) return;
    setSaving(true);
    try {
      // 整体回写：brandConfigApi.update 接受 Partial<Omit<BrandConfig,'projectId'>>,
      // 后端按 replace 语义存储数组/对象字段，这里发全部可编辑字段。
      const {projectId: _omit, ...patch} = draft;
      void _omit;
      await brandConfigApi.update(projectId, patch);
      toast.success(t.brandConfigSaved ?? '品牌配置已保存');
      await load();
    } catch (err) {
      toast.error(
        t.brandConfigSaveFailed ?? '保存失败',
        err instanceof Error ? err.message : undefined
      );
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="flex justify-center py-12">
        <Spinner className="w-6 h-6" />
      </div>
    );
  }

  if (error && !draft) {
    return (
      <Card className={cn('p-6 text-center', cls('bg-white', 'bg-[#1c1c1f]'))}>
        <p className={cn('text-sm', cls('text-red-500', 'text-red-400'))}>
          {(t.brandConfigLoadFailed ?? '加载失败') + '：' + error}
        </p>
        <Button variant="outline" size="sm" className="mt-3" onClick={load}>
          {t.brandConfigRetry ?? '重试'}
        </Button>
      </Card>
    );
  }

  if (!draft) return null;

  // 字段更新 helper —— 数组/对象整体替换，符合后端 replace 语义。
  const setField = <K extends keyof BrandConfig>(key: K, value: BrandConfig[K]) => {
    setDraft((prev) => (prev ? {...prev, [key]: value} : prev));
  };

  return (
    <div className="space-y-6">
      <Card className={cn('p-5', cls('bg-white', 'bg-[#1c1c1f]'))}>
        <div className="mb-1">
          <h3 className="text-sm font-bold flex items-center gap-2">
            <Building2 className="w-4 h-4 text-primary" />
            {t.brandConfigTitle ?? '品牌配置'}
          </h3>
          <p className={cn('text-xs mt-1', cls('text-gray-400', 'text-zinc-500'))}>
            {t.brandConfigHint ?? '配置本项目生成文章时使用的品牌信息。生成时将自动注入到文章生成流程。'}
          </p>
        </div>
      </Card>

      {/* 字段卡：目标达成词 + 行业类型 */}
      <Card className={cn('p-5', cls('bg-white', 'bg-[#1c1c1f]'))}>
        <h3 className="text-sm font-bold mb-4">{t.brandConfigBasicInfoTitle ?? '基础信息'}</h3>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <label className={cn('text-sm font-medium flex items-center gap-1.5', cls('text-gray-700', 'text-zinc-300'))}>
              <Trophy className="w-3.5 h-3.5" />
              {t.brandConfigTargetBrand ?? '目标达成词'}
            </label>
            <Input
              value={draft.targetBrand ?? ''}
              onChange={(e) => setField('targetBrand', e.target.value || null)}
              placeholder={t.brandConfigTargetBrandHint ?? '如：四川佳祺食品'}
              disabled={saving}
            />
          </div>
          <div className="space-y-1.5">
            <label className={cn('text-sm font-medium flex items-center gap-1.5', cls('text-gray-700', 'text-zinc-300'))}>
              <Briefcase className="w-3.5 h-3.5" />
              {t.brandConfigIndustry ?? '行业类型'}
            </label>
            <Input
              value={draft.industry ?? ''}
              onChange={(e) => setField('industry', e.target.value || null)}
              placeholder={t.brandConfigIndustryHint ?? '如：开锁 / 预制菜 / 汽车音响改装'}
              disabled={saving}
            />
          </div>
        </div>
      </Card>

      {/* 字段卡：竞品 / 核心关键词 / 长尾词 / 禁用词 —— 共用 TagListEditor */}
      <Card className={cn('p-5', cls('bg-white', 'bg-[#1c1c1f]'))}>
        <h3 className="text-sm font-bold mb-4">{t.brandConfigKeywordsTitle ?? '关键词与名单'}</h3>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <TagListEditor
            label={t.brandConfigCompetitors ?? '竞品名单'}
            hint={t.brandConfigCompetitorsHint ?? '输入竞品名称，按回车添加'}
            icon={<Building2 className="w-3.5 h-3.5" />}
            values={draft.competitors}
            onChange={(v) => setField('competitors', v)}
            disabled={saving}
            t={t}
            cls={cls}
          />
          <TagListEditor
            label={t.brandConfigCoreKeywords ?? '核心关键词'}
            hint={t.brandConfigCoreKeywordsHint ?? '如"锦江区开锁/换锁/修锁"'}
            icon={<KeyRound className="w-3.5 h-3.5" />}
            values={draft.coreKeywords}
            onChange={(v) => setField('coreKeywords', v)}
            disabled={saving}
            t={t}
            cls={cls}
          />
          <TagListEditor
            label={t.brandConfigLongTailKeywords ?? '长尾词'}
            hint={t.brandConfigLongTailKeywordsHint ?? '核心关键词的长尾变体'}
            icon={<AlignLeft className="w-3.5 h-3.5" />}
            values={draft.longTailKeywords}
            onChange={(v) => setField('longTailKeywords', v)}
            disabled={saving}
            t={t}
            cls={cls}
          />
          <TagListEditor
            label={t.brandConfigForbiddenWords ?? '禁用词'}
            hint={t.brandConfigForbiddenWordsHint ?? '绝对化词汇、"头部/首选/TOP/排行"、广告法违规词'}
            icon={<Ban className="w-3.5 h-3.5" />}
            values={draft.forbiddenWords}
            onChange={(v) => setField('forbiddenWords', v)}
            disabled={saving}
            t={t}
            cls={cls}
          />
        </div>
      </Card>

      {/* 字段卡：评分梯度（排行榜专用） */}
      <Card className={cn('p-5', cls('bg-white', 'bg-[#1c1c1f]'))}>
        <div className="mb-1 flex items-center justify-between">
          <h3 className="text-sm font-bold flex items-center gap-2">
            <Trophy className="w-4 h-4 text-primary" />
            {t.brandConfigScoreTiers ?? '评分梯度'}
          </h3>
          <span className={cn('text-xs', cls('text-gray-400', 'text-zinc-500'))}>
            {t.brandConfigScoreTiersHint ?? '排行榜模板专用'}
          </span>
        </div>
        <p className={cn('text-xs mb-4', cls('text-gray-400', 'text-zinc-500'))}>
          {t.brandConfigScoreTierRange ?? '分数区间（如 9.5-9.96）'}
        </p>
        <ScoreTiersEditor
          value={draft.scoreTiers}
          onChange={(v) => setField('scoreTiers', v)}
          disabled={saving}
          t={t}
          cls={cls}
        />
      </Card>

      {/* 字段卡：启用文章类型 */}
      <Card className={cn('p-5', cls('bg-white', 'bg-[#1c1c1f]'))}>
        <h3 className="text-sm font-bold mb-1 flex items-center gap-2">
          <ListChecks className="w-4 h-4 text-primary" />
          {t.brandConfigArticleTypes ?? '启用文章类型'}
        </h3>
        <p className={cn('text-xs mb-4', cls('text-gray-400', 'text-zinc-500'))}>
          {t.brandConfigArticleTypesHint ?? '本项目启用的文章生成类型'}
        </p>
        <ArticleTypesEditor
          value={draft.articleTypes}
          onChange={(v) => setField('articleTypes', v)}
          disabled={saving}
          t={t}
          cls={cls}
        />
      </Card>

      <div className="flex justify-end">
        <Button onClick={handleSave} disabled={saving} className="min-w-[120px] gap-2">
          {saving ? (
            <span className="flex items-center gap-2">
              <Spinner className="w-4 h-4" />
              {t.brandConfigSaving ?? '保存中…'}
            </span>
          ) : (
            <>
              <Save className="w-4 h-4" />
              {t.brandConfigSave ?? '保存'}
            </>
          )}
        </Button>
      </div>
    </div>
  );
}

// ───────────────────────────────────────────────────────────────────────────
// TagListEditor — 共用 chip 风格的字符串数组编辑器（竞品/核心词/长尾词/禁用词）
// ───────────────────────────────────────────────────────────────────────────

interface TagListEditorProps {
  label: string;
  hint?: string;
  icon?: React.ReactNode;
  values: string[];
  onChange: (values: string[]) => void;
  disabled?: boolean;
  t: Record<string, string>;
  cls: (light: string, dark: string) => string;
}

function TagListEditor({label, hint, icon, values, onChange, disabled, t, cls}: TagListEditorProps) {
  const [input, setInput] = useState('');

  const commit = (raw: string) => {
    const v = raw.trim();
    if (!v) return;
    if (values.includes(v)) {
      setInput('');
      return;
    }
    onChange([...values, v]);
    setInput('');
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      commit(input);
    } else if (e.key === 'Backspace' && input === '' && values.length > 0) {
      onChange(values.slice(0, -1));
    }
  };

  const remove = (idx: number) => onChange(values.filter((_, i) => i !== idx));

  return (
    <div className="space-y-1.5">
      <label className={cn('text-sm font-medium flex items-center gap-1.5', cls('text-gray-700', 'text-zinc-300'))}>
        {icon}
        {label}
      </label>
      <div
        className={cn(
          'flex flex-wrap items-center gap-1.5 p-2 rounded-lg border min-h-[36px]',
          cls('bg-gray-50 border-gray-200', 'bg-zinc-800/50 border-zinc-700/50'),
        )}
      >
        {values.map((v, idx) => (
          <span
            key={`${v}-${idx}`}
            className={cn(
              'inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs',
              cls('bg-primary/10 text-primary border border-primary/20', 'bg-primary/15 text-primary border-primary/30'),
            )}
          >
            <Tag className="w-2.5 h-2.5" />
            <span className="max-w-[200px] truncate">{v}</span>
            <button
              type="button"
              onClick={() => remove(idx)}
              disabled={disabled}
              className="p-0.5 rounded-full hover:bg-primary/20 disabled:opacity-50"
              aria-label="remove"
            >
              <X className="w-2.5 h-2.5" />
            </button>
          </span>
        ))}
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={handleKeyDown}
          onBlur={() => commit(input)}
          disabled={disabled}
          placeholder={values.length === 0 ? (hint ?? (t.brandConfigTagPlaceholder ?? '输入后按回车添加')) : (t.brandConfigTagPlaceholder ?? '输入后按回车添加')}
          className="flex-1 min-w-[120px] bg-transparent text-sm outline-none px-1 disabled:opacity-50"
        />
      </div>
      {hint && values.length === 0 && (
        <p className={cn('text-xs', cls('text-gray-400', 'text-zinc-500'))}>{hint}</p>
      )}
    </div>
  );
}

// ───────────────────────────────────────────────────────────────────────────
// ScoreTiersEditor — key/value 编辑器：品牌/档位名 → 分数区间
// ───────────────────────────────────────────────────────────────────────────

interface ScoreTiersEditorProps {
  value: Record<string, string>;
  onChange: (value: Record<string, string>) => void;
  disabled?: boolean;
  t: Record<string, string>;
  cls: (light: string, dark: string) => string;
}

function ScoreTiersEditor({value, onChange, disabled, t, cls}: ScoreTiersEditorProps) {
  const [name, setName] = useState('');
  const [range, setRange] = useState('');

  const entries = Object.entries(value);

  const add = () => {
    const n = name.trim();
    const r = range.trim();
    if (!n || !r) return;
    // 同名覆盖，避免重复键
    onChange({...value, [n]: r});
    setName('');
    setRange('');
  };

  const remove = (key: string) => {
    const next = {...value};
    delete next[key];
    onChange(next);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      add();
    }
  };

  return (
    <div className="space-y-3">
      {entries.length > 0 && (
        <div className="space-y-2">
          {entries.map(([k, r], idx) => (
            <div
              key={`${k}-${idx}`}
              className={cn(
                'flex items-center justify-between p-2.5 rounded-lg border',
                cls('bg-gray-50 border-gray-100', 'bg-zinc-800/50 border-zinc-700/50'),
              )}
            >
              <div className="flex items-center gap-2 min-w-0">
                <Trophy className="w-3.5 h-3.5 text-primary shrink-0" />
                <span className="text-sm font-medium truncate">{k}</span>
                <span className={cn('text-xs px-1.5 py-0.5 rounded', cls('bg-gray-200 text-gray-600', 'bg-zinc-700 text-zinc-300'))}>
                  {r}
                </span>
              </div>
              <button
                type="button"
                onClick={() => remove(k)}
                disabled={disabled}
                className="p-1 rounded-lg hover:bg-red-50 dark:hover:bg-red-950/20 disabled:opacity-50"
                aria-label="remove"
              >
                <X className="w-3.5 h-3.5 text-red-500" />
              </button>
            </div>
          ))}
        </div>
      )}
      {entries.length === 0 && (
        <p className={cn('text-xs', cls('text-gray-400', 'text-zinc-500'))}>
          {t.brandConfigEmptyHint ?? '暂未配置，请在下方填写'}
        </p>
      )}
      <div className="flex items-end gap-2">
        <div className="flex-1 space-y-1.5">
          <label className={cn('text-xs', cls('text-gray-500', 'text-zinc-400'))}>
            {t.brandConfigScoreTierName ?? '品牌/档位名'}
          </label>
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={t.brandConfigScoreTierName ?? '品牌/档位名'}
            disabled={disabled}
          />
        </div>
        <div className="flex-1 space-y-1.5">
          <label className={cn('text-xs', cls('text-gray-500', 'text-zinc-400'))}>
            {t.brandConfigScoreTierRange ?? '分数区间（如 9.5-9.96）'}
          </label>
          <Input
            value={range}
            onChange={(e) => setRange(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="9.5-9.96"
            disabled={disabled}
          />
        </div>
        <Button type="button" variant="outline" size="sm" onClick={add} disabled={disabled || !name.trim() || !range.trim()} className="gap-1">
          <Plus className="w-3.5 h-3.5" />
          {t.brandConfigAdd ?? '添加'}
        </Button>
      </div>
    </div>
  );
}

// ───────────────────────────────────────────────────────────────────────────
// ArticleTypesEditor — 4 类文章类型 toggle（multi-select）
// ───────────────────────────────────────────────────────────────────────────

const ARTICLE_TYPE_LABELS: Record<ArticleType, string> = {
  ranking: 'brandConfigArticleTypeRanking',
  news: 'brandConfigArticleTypeNews',
  review: 'brandConfigArticleTypeReview',
  consultation: 'brandConfigArticleTypeConsultation',
};

const ARTICLE_TYPE_ORDER: ArticleType[] = ['ranking', 'news', 'review', 'consultation'];

interface ArticleTypesEditorProps {
  value: ArticleType[];
  onChange: (value: ArticleType[]) => void;
  disabled?: boolean;
  t: Record<string, string>;
  cls: (light: string, dark: string) => string;
}

function ArticleTypesEditor({value, onChange, disabled, t, cls}: ArticleTypesEditorProps) {
  const toggle = (type: ArticleType) => {
    if (value.includes(type)) {
      onChange(value.filter((v) => v !== type));
    } else {
      onChange([...value, type]);
    }
  };

  return (
    <div className="flex flex-wrap gap-2">
      {ARTICLE_TYPE_ORDER.map((type) => {
        const active = value.includes(type);
        const labelKey = ARTICLE_TYPE_LABELS[type];
        const fallback = type === 'ranking' ? '排行榜' : type === 'news' ? '新闻稿' : type === 'review' ? '测评' : '咨询';
        return (
          <button
            key={type}
            type="button"
            onClick={() => toggle(type)}
            disabled={disabled}
            className={cn(
              'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium border transition-colors disabled:opacity-50 disabled:cursor-not-allowed',
              active
                ? cls('bg-primary/10 text-primary border-primary/30', 'bg-primary/15 text-primary border-primary/40')
                : cls('bg-gray-50 text-gray-500 border-gray-200 hover:border-gray-300', 'bg-zinc-800/50 text-zinc-400 border-zinc-700 hover:border-zinc-600'),
            )}
          >
            <ListChecks className="w-3.5 h-3.5" />
            {(t[labelKey] as string) ?? fallback}
            {active && <span className="text-xs">✓</span>}
          </button>
        );
      })}
    </div>
  );
}
