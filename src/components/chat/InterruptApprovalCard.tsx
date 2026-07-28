'use client';

/**
 * InterruptApprovalCard.tsx
 *
 * #79/#182: HITL bridge — 渲染中断审批卡片，用户 approve/reject/edit 后回传 IPC。
 *
 * #192/T4 重构（map #188 硬约束 = 数据形状原生优先）：
 *   (a) per-item 粒度：每条 actionRequest 独立卡片、独立决策。
 *   (b) args 忠实渲染：按工具类型渲染 args（commit_article draft.content 走 markdown）。
 *   (c) edit 表单：两个允许 edit 的工具接入按工具定制的编辑表单。
 * 不扩展 native Decision 词汇（approve/edit/reject 覆盖全部 8 工具）。
 *
 * code-review Standards fix：裸 HTML → shadcn/ui 组件（Button/Input/Textarea/Select），
 * 硬编码中文 → i18n（useTheme().t，interrupt* keys）。
 */

import {useState, useMemo} from 'react';
import {agentTaskApi} from '@/lib/electron-api';
import type {InterruptDecisionV2} from '@/types/domain';
import {useTheme} from '@/hooks/use-theme';
import {ShieldAlert, CheckCircle2, XCircle, Loader2, Pencil, ChevronDown, ChevronRight} from 'lucide-react';
import {MessageResponse} from '@/components/ai-elements/message';
import {Badge} from '@/components/ui/badge';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {Textarea} from '@/components/ui/textarea';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

// ─── 类型 ─────────────────────────────────────────────────────────────────────

type ItemDecision =
  | {type: 'undecided'}
  | {type: 'approve'}
  | {type: 'reject'; note?: string}
  | {type: 'edit'; editedArgs: Record<string, unknown>};

interface ItemState {
  decision: ItemDecision;
  editing: boolean;
}

type SubmitStatus = 'idle' | 'submitting' | 'approved' | 'rejected' | 'error';

export interface InterruptApprovalCardProps {
  taskId: number;
  interruptData: unknown[];
  onResolved?: () => void;
}

interface ParsedActionRequest {
  name: string;
  args: Record<string, unknown>;
  description: string;
  allowedDecisions: Array<'approve' | 'reject' | 'edit'>;
}

// ─── 解析 interrupt value ────────────────────────────────────────────────────

function parseInterruptValue(value: unknown): {actionRequests: ParsedActionRequest[]} {
  if (typeof value === 'object' && value !== null) {
    const v = value as Record<string, unknown>;
    const rawActionRequests = v.actionRequests;
    const rawReviewConfigs = v.reviewConfigs;

    if (Array.isArray(rawActionRequests)) {
      const reviewConfigs = Array.isArray(rawReviewConfigs) ? rawReviewConfigs : [];
      const actionRequests: ParsedActionRequest[] = rawActionRequests.map((req, i) => {
        const r = (req ?? {}) as Record<string, unknown>;
        const name = String(r.name ?? 'unknown');
        const argsRaw = r.args ?? {};
        const args: Record<string, unknown> =
          typeof argsRaw === 'object' && argsRaw !== null
            ? (argsRaw as Record<string, unknown>)
            : {};
        const reviewDesc = reviewConfigs[i]?.description;
        const description =
          (typeof reviewDesc === 'string' && reviewDesc) ||
          (typeof r.description === 'string' && r.description) ||
          `${name} 需要你的审批才能继续执行`;
        const allowed = reviewConfigs[i]?.allowedDecisions;
        const allowedDecisions: Array<'approve' | 'reject' | 'edit'> =
          Array.isArray(allowed) && allowed.length > 0
            ? (allowed.filter((d) => d === 'approve' || d === 'reject' || d === 'edit') as Array<
                'approve' | 'reject' | 'edit'
              >)
            : ['approve', 'reject'];
        return {name, args, description, allowedDecisions};
      });
      return {actionRequests};
    }
  }

  return {
    actionRequests: [
      {
        name: 'unknown',
        args: {},
        description: '工具执行需要你的审批',
        allowedDecisions: ['approve', 'reject'],
      },
    ],
  };
}

// ─── args 忠实渲染（按工具类型） ──────────────────────────────────────────────

function ArgsPreview({name, args}: {name: string; args: Record<string, unknown>}) {
  if (name === 'commit_article') return <CommitArticleArgs args={args} />;
  if (name === 'execute_publish') return <ExecutePublishArgs args={args} />;
  if (name === 'select_question') return <SelectQuestionArgs args={args} />;
  return <GenericArgs args={args} />;
}

function CommitArticleArgs({args}: {args: Record<string, unknown>}) {
  const articleType = String(args.articleType ?? '?');
  const projectId = args.projectId ?? '?';
  const draft = args.draft as {title?: string; content?: string} | undefined;
  const entries = (args.draft as {entries?: unknown[]} | undefined)?.entries;
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        <Badge variant="secondary" className="text-[10px] px-1.5 py-0 h-4 font-mono">
          {articleType}
        </Badge>
        <span className="text-muted-foreground/70">projectId: {String(projectId)}</span>
        {Array.isArray(entries) && entries.length > 0 && (
          <span className="text-muted-foreground/70">· {entries.length} 条榜单</span>
        )}
      </div>
      {draft?.title && (
        <p className="text-xs font-medium text-foreground/80 leading-snug">{draft.title}</p>
      )}
      {draft?.content && (
        <div className="text-xs text-muted-foreground/90 rounded-md border border-border/40 bg-background/40 p-2 max-h-48 overflow-y-auto">
          <MessageResponse>{draft.content}</MessageResponse>
        </div>
      )}
      {!draft?.content && (
        <p className="text-[10px] text-muted-foreground/50 italic">（无草稿正文，骨架占位）</p>
      )}
    </div>
  );
}

function ExecutePublishArgs({args}: {args: Record<string, unknown>}) {
  const artifactId = args.artifactId ?? '?';
  const channels = (args.channels as Array<{name?: string}> | undefined) ?? [];
  return (
    <div className="space-y-1">
      <p className="text-[11px] text-muted-foreground/70">文章 #{String(artifactId)} → 渠道：</p>
      {channels.length > 0 ? (
        <ul className="flex flex-wrap gap-1">
          {channels.map((c, i) => (
            <li key={i}>
              <Badge variant="outline" className="text-[10px] px-1.5 py-0 h-4">
                {c.name ?? `渠道${i + 1}`}
              </Badge>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[10px] text-muted-foreground/50 italic">（无渠道）</p>
      )}
    </div>
  );
}

function SelectQuestionArgs({args}: {args: Record<string, unknown>}) {
  const ids = (args.questionIds as number[] | undefined) ?? [];
  return (
    <div className="space-y-1">
      <p className="text-[11px] text-muted-foreground/70">{ids.length} 条问题</p>
      {ids.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {ids.slice(0, 10).map((id, i) => (
            <Badge key={i} variant="outline" className="text-[10px] px-1.5 py-0 h-4 font-mono">
              #{id}
            </Badge>
          ))}
          {ids.length > 10 && (
            <span className="text-[10px] text-muted-foreground/50 self-center">
              +{ids.length - 10}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function GenericArgs({args}: {args: Record<string, unknown>}) {
  const [expanded, setExpanded] = useState(false);
  const entries = Object.entries(args).filter(([, v]) => v !== undefined && v !== null);
  if (entries.length === 0) {
    return <p className="text-[10px] text-muted-foreground/50 italic">（无参数）</p>;
  }
  return (
    <div className="space-y-1">
      <ul className="text-[11px] text-muted-foreground/80 space-y-0.5">
        {entries.slice(0, 4).map(([k, v]) => (
          <li key={k} className="font-mono">
            <span className="text-muted-foreground/50">{k}:</span>{' '}
            <span className="text-foreground/70">{previewValue(v)}</span>
          </li>
        ))}
        {entries.length > 4 && (
          <li className="text-muted-foreground/50">… +{entries.length - 4} 字段</li>
        )}
      </ul>
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        className="flex items-center gap-1 text-[10px] text-muted-foreground/60 hover:text-foreground transition-colors"
      >
        {expanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
        {expanded ? '收起' : '原始 JSON'}
      </button>
      {expanded && (
        <pre className="text-[10px] text-muted-foreground/70 font-mono bg-black/5 dark:bg-white/5 p-2 rounded overflow-auto max-h-32">
          {JSON.stringify(args, null, 2)}
        </pre>
      )}
    </div>
  );
}

function previewValue(v: unknown, max = 60): string {
  if (typeof v === 'string') return v.length > max ? `"${v.slice(0, max)}…"` : `"${v}"`;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try {
    const s = JSON.stringify(v);
    return s.length > max ? s.slice(0, max) + '…' : s;
  } catch {
    return String(v);
  }
}

// ─── edit 表单（按工具定制，shadcn 组件 + i18n） ──────────────────────────────

interface EditFormProps {
  args: Record<string, unknown>;
  onSave: (editedArgs: Record<string, unknown>) => void;
  onCancel: () => void;
}

function EditForm({name, ...props}: {name: string} & EditFormProps) {
  if (name === 'commit_article') return <CommitArticleEditForm {...props} />;
  if (name === 'select_question') return <SelectQuestionEditForm {...props} />;
  return <GenericEditForm {...props} />;
}

const ARTICLE_TYPES = ['ranking', 'news', 'review', 'consultation'] as const;

function CommitArticleEditForm({args, onSave, onCancel}: EditFormProps) {
  const {t} = useTheme();
  const initialType = (args.articleType as string) ?? 'ranking';
  const draft = (args.draft as {title?: string; content?: string} | undefined) ?? {};
  const [articleType, setArticleType] = useState<string>(
    ARTICLE_TYPES.includes(initialType as (typeof ARTICLE_TYPES)[number]) ? initialType : 'ranking',
  );
  const [title, setTitle] = useState<string>(draft.title ?? '');

  const save = () => {
    onSave({...args, articleType, draft: {...draft, title}});
  };

  return (
    <div className="space-y-2 p-2 rounded-md border border-amber-200/60 bg-background/60">
      <div className="space-y-1">
        <label className="text-[10px] font-medium text-muted-foreground">{t.interruptArticleType}</label>
        <Select value={articleType} onValueChange={setArticleType}>
          <SelectTrigger className="w-full h-8 text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ARTICLE_TYPES.map((tp) => (
              <SelectItem key={tp} value={tp}>
                {tp}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1">
        <label className="text-[10px] font-medium text-muted-foreground">{t.interruptTitle}</label>
        <Input
          type="text"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          className="h-8 text-xs"
        />
      </div>
      <div className="flex gap-2 pt-1">
        <Button size="sm" className="flex-1 h-7 text-xs" onClick={save}>
          {t.interruptSaveEditApprove}
        </Button>
        <Button size="sm" variant="outline" className="h-7 text-xs" onClick={onCancel}>
          {t.interruptCancel}
        </Button>
      </div>
      <p className="text-[10px] text-muted-foreground/50">{t.interruptEditHintArticle}</p>
    </div>
  );
}

function SelectQuestionEditForm({args, onSave, onCancel}: EditFormProps) {
  const {t} = useTheme();
  const initialIds = (args.questionIds as number[] | undefined) ?? [];
  const [idsText, setIdsText] = useState(initialIds.join(', '));
  const [parseError, setParseError] = useState<string | null>(null);

  const save = () => {
    const parsed = idsText
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => Number(s));
    if (parsed.length === 0 || parsed.some((n) => !Number.isInteger(n) || n <= 0)) {
      setParseError(t.interruptQuestionIdsError);
      return;
    }
    onSave({...args, questionIds: parsed});
  };

  return (
    <div className="space-y-2 p-2 rounded-md border border-amber-200/60 bg-background/60">
      <div className="space-y-1">
        <label className="text-[10px] font-medium text-muted-foreground">{t.interruptQuestionIds}</label>
        <Input
          type="text"
          value={idsText}
          onChange={(e) => {
            setIdsText(e.target.value);
            setParseError(null);
          }}
          className="h-8 text-xs font-mono"
        />
      </div>
      {parseError && <p className="text-[10px] text-red-500">{parseError}</p>}
      <div className="flex gap-2 pt-1">
        <Button size="sm" className="flex-1 h-7 text-xs" onClick={save}>
          {t.interruptSaveEditApprove}
        </Button>
        <Button size="sm" variant="outline" className="h-7 text-xs" onClick={onCancel}>
          {t.interruptCancel}
        </Button>
      </div>
    </div>
  );
}

function GenericEditForm({args, onSave, onCancel}: EditFormProps) {
  const {t} = useTheme();
  const [text, setText] = useState(() => {
    try {
      return JSON.stringify(args, null, 2);
    } catch {
      return '{}';
    }
  });
  const [parseError, setParseError] = useState<string | null>(null);

  const save = () => {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        setParseError('需为 JSON 对象');
        return;
      }
      onSave(parsed as Record<string, unknown>);
    } catch {
      setParseError('JSON 格式错误');
    }
  };

  return (
    <div className="space-y-2 p-2 rounded-md border border-amber-200/60 bg-background/60">
      <Textarea
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setParseError(null);
        }}
        rows={6}
        className="text-[11px] font-mono"
      />
      {parseError && <p className="text-[10px] text-red-500">{parseError}</p>}
      <div className="flex gap-2">
        <Button size="sm" className="flex-1 h-7 text-xs" onClick={save}>
          {t.interruptSaveEditApprove}
        </Button>
        <Button size="sm" variant="outline" className="h-7 text-xs" onClick={onCancel}>
          {t.interruptCancel}
        </Button>
      </div>
    </div>
  );
}

// ─── 单卡片组件 ───────────────────────────────────────────────────────────────

function ActionRequestCard({
  item,
  index,
  state,
  onDecision,
  onStartEdit,
  onSaveEdit,
  onCancelEdit,
}: {
  item: ParsedActionRequest;
  index: number;
  state: ItemState;
  onDecision: (index: number, type: 'approve' | 'reject') => void;
  onStartEdit: (index: number) => void;
  onSaveEdit: (index: number, editedArgs: Record<string, unknown>) => void;
  onCancelEdit: (index: number) => void;
}) {
  const {t} = useTheme();
  const allowEdit = item.allowedDecisions.includes('edit');
  const decided = state.decision.type !== 'undecided';
  const isApproved = state.decision.type === 'approve';
  const isRejected = state.decision.type === 'reject';

  return (
    <div
      className={`p-3 rounded-md border space-y-2 transition-colors ${
        isApproved
          ? 'border-emerald-200/50 bg-emerald-50/30 dark:border-emerald-800/50 dark:bg-emerald-950/20'
          : isRejected
            ? 'border-red-200/50 bg-red-50/30 dark:border-red-800/50 dark:bg-red-950/20'
            : 'border-amber-200/50 bg-white/50 dark:bg-black/20'
      }`}
    >
      <div className="flex items-center gap-2">
        <code className="text-xs font-mono bg-amber-100 dark:bg-amber-900/50 px-2 py-0.5 rounded">
          {item.name}
        </code>
        {isApproved && (
          <Badge className="text-[10px] h-4 px-1.5 bg-emerald-600">
            <CheckCircle2 className="size-2.5 mr-0.5" />
            {t.interruptApproved}
          </Badge>
        )}
        {isRejected && (
          <Badge className="text-[10px] h-4 px-1.5 bg-red-600">
            <XCircle className="size-2.5 mr-0.5" />
            {t.interruptRejected}
          </Badge>
        )}
        {state.decision.type === 'edit' && (
          <Badge className="text-[10px] h-4 px-1.5 bg-blue-600">
            <Pencil className="size-2.5 mr-0.5" />
            {t.interruptEditApproved}
          </Badge>
        )}
      </div>

      <p className="text-xs text-muted-foreground">{item.description}</p>

      {!state.editing && <ArgsPreview name={item.name} args={item.args} />}

      {state.editing && (
        <EditForm
          name={item.name}
          args={item.args}
          onSave={(editedArgs) => onSaveEdit(index, editedArgs)}
          onCancel={() => onCancelEdit(index)}
        />
      )}

      {!decided && !state.editing && (
        <div className="flex flex-wrap gap-1.5 pt-1">
          <Button
            size="sm"
            className="h-7 text-xs bg-emerald-600 hover:bg-emerald-700"
            onClick={() => onDecision(index, 'approve')}
          >
            <CheckCircle2 className="size-3.5" />
            {t.interruptApprove}
          </Button>
          <Button
            size="sm"
            variant="destructive"
            className="h-7 text-xs"
            onClick={() => onDecision(index, 'reject')}
          >
            <XCircle className="size-3.5" />
            {t.interruptReject}
          </Button>
          {allowEdit && (
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-xs"
              onClick={() => onStartEdit(index)}
            >
              <Pencil className="size-3.5" />
              {t.interruptEdit}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

// ─── 主组件 ───────────────────────────────────────────────────────────────────

export default function InterruptApprovalCard({
  taskId,
  interruptData,
  onResolved,
}: InterruptApprovalCardProps) {
  const {t} = useTheme();
  const [items, setItems] = useState<ItemState[]>(() =>
    interruptData
      .flatMap((value) => parseInterruptValue(value).actionRequests)
      .map(() => ({decision: {type: 'undecided'} as ItemDecision, editing: false})),
  );
  const [submitStatus, setSubmitStatus] = useState<SubmitStatus>('idle');
  const [error, setError] = useState<string | null>(null);

  const parsedRequests = useMemo(
    () => interruptData.flatMap((value) => parseInterruptValue(value).actionRequests),
    [interruptData],
  );

  const allDecided = items.length > 0 && items.every((it) => it.decision.type !== 'undecided');

  const handleDecision = (index: number, type: 'approve' | 'reject') => {
    setItems((prev) =>
      prev.map((it, i) =>
        i === index
          ? {
              ...it,
              decision: type === 'approve' ? {type: 'approve'} : {type: 'reject'},
              editing: false,
            }
          : it,
      ),
    );
  };

  const handleStartEdit = (index: number) => {
    setItems((prev) => prev.map((it, i) => (i === index ? {...it, editing: true} : it)));
  };

  const handleSaveEdit = (index: number, editedArgs: Record<string, unknown>) => {
    setItems((prev) =>
      prev.map((it, i) =>
        i === index ? {...it, decision: {type: 'edit', editedArgs}, editing: false} : it,
      ),
    );
  };

  const handleCancelEdit = (index: number) => {
    setItems((prev) => prev.map((it, i) => (i === index ? {...it, editing: false} : it)));
  };

  const handleSubmit = async () => {
    setSubmitStatus('submitting');
    setError(null);
    try {
      const decisions: InterruptDecisionV2[] = items.map((it) => {
        if (it.decision.type === 'edit') {
          return {type: 'edit', editedArgs: it.decision.editedArgs};
        }
        if (it.decision.type === 'reject') {
          return {type: 'reject', note: it.decision.note};
        }
        return {type: 'approve'};
      });
      await agentTaskApi.respondInterrupt(taskId, decisions);
      const hasReject = decisions.some((d) => d.type === 'reject');
      setSubmitStatus(hasReject ? 'rejected' : 'approved');
      onResolved?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败，请重试');
      setSubmitStatus('error');
    }
  };

  if (submitStatus === 'approved') {
    return (
      <div className="flex items-center gap-2 p-3 rounded-lg border border-emerald-200 bg-emerald-50 dark:border-emerald-800 dark:bg-emerald-950/50">
        <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
        <span className="text-sm text-emerald-700 dark:text-emerald-300">{t.interruptApprovedHint}</span>
      </div>
    );
  }
  if (submitStatus === 'rejected') {
    return (
      <div className="flex items-center gap-2 p-3 rounded-lg border border-red-200 bg-red-50 dark:border-red-800 dark:bg-red-950/50">
        <XCircle className="w-4 h-4 text-red-500 shrink-0" />
        <span className="text-sm text-red-700 dark:text-red-300">{t.interruptRejectedHint}</span>
      </div>
    );
  }

  const hasEditPending = items.some((it) => it.editing);
  const editSuffix = parsedRequests.some((r) => r.allowedDecisions.includes('edit')) ? '/编辑' : '';

  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/50 p-4 space-y-3">
      <div className="flex items-center gap-2">
        <ShieldAlert className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0" />
        <span className="font-medium text-sm text-amber-800 dark:text-amber-200">
          {t.interruptNeedsApproval}
          {parsedRequests.length > 1 && (
            <span className="text-amber-600/70 dark:text-amber-400/70 font-normal">
              {' '}
              ({parsedRequests.length}
              {t.interruptItemsSuffix})
            </span>
          )}
        </span>
      </div>

      <div className="space-y-2">
        {parsedRequests.map((item, idx) => (
          <ActionRequestCard
            key={idx}
            item={item}
            index={idx}
            state={items[idx] ?? {decision: {type: 'undecided'}, editing: false}}
            onDecision={handleDecision}
            onStartEdit={handleStartEdit}
            onSaveEdit={handleSaveEdit}
            onCancelEdit={handleCancelEdit}
          />
        ))}
      </div>

      {error && <p className="text-xs text-red-500">{error}</p>}

      <Button
        className="w-full bg-amber-600 hover:bg-amber-700"
        disabled={!allDecided || submitStatus === 'submitting'}
        onClick={handleSubmit}
      >
        {submitStatus === 'submitting' ? (
          <>
            <Loader2 className="w-4 h-4 animate-spin" />
            {t.interruptSubmitting}
          </>
        ) : hasEditPending ? (
          t.interruptFinishEditFirst
        ) : allDecided ? (
          t.interruptSubmit
        ) : (
          t.interruptDecideProgress
            .replace('{done}', String(items.filter((it) => it.decision.type !== 'undecided').length))
            .replace('{total}', String(items.length))
        )}
      </Button>

      <p className="text-[10px] text-muted-foreground/70">
        {t.interruptDecidePerItem.replace('{edit}', editSuffix)}
      </p>
    </div>
  );
}
