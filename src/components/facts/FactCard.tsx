import {useState} from 'react';
import {useTheme} from '../../hooks/use-theme';
import {Button} from '@/components/ui/button';
import {Badge} from '@/components/ui/badge';
import {Card, CardContent} from '@/components/ui/card';
import {Input} from '@/components/ui/input';
import {Textarea} from '@/components/ui/textarea';
import {cn} from '../../lib/utils';
import type {EnterpriseFact, EvidenceTier} from '../../types/domain';
import {INFER_BLOCKED_FACT_TYPES, getReasoningNote} from '../../types/domain';

interface FactCardProps {
  fact: EnterpriseFact;
  typeLabel: string;
  selected: boolean;
  onSelect: () => void;
  onConfirm: () => void;
  onReject: () => void;
  onModify: (newValue: string) => void;
}

/** Tier badge color (light/dark share the same tokens via cls where useful). */
function tierBadgeClass(tier: EvidenceTier): string {
  if (tier === 'inferred') return 'bg-amber-100 text-amber-700 border-amber-300';
  if (tier === 'synthesized') return 'bg-sky-100 text-sky-700 border-sky-300';
  return 'bg-emerald-100 text-emerald-700 border-emerald-300';
}

export default function FactCard({
  fact,
  typeLabel,
  selected,
  onSelect,
  onConfirm,
  onReject,
  onModify,
}: FactCardProps) {
  const {t, cls} = useTheme();
  const [editing, setEditing] = useState(false);
  const [editValue, setEditValue] = useState(fact.fact_value ?? '');

  const handleSave = () => {
    if (editValue.trim() === '') return;
    onModify(editValue.trim());
    setEditing(false);
  };

  const statusVariant =
    fact.status === 'confirmed'
      ? 'default'
      : fact.status === 'rejected'
        ? 'destructive'
        : fact.status === 'deprecated'
          ? 'secondary'
          : 'outline';

  const tier = fact.evidence_tier ?? 'verbatim';
  const tierLabel =
    tier === 'inferred'
      ? (t.evidenceTierInferred ?? '推断')
      : tier === 'synthesized'
        ? (t.evidenceTierSynthesized ?? '归纳')
        : (t.evidenceTierVerbatim ?? '原文');

  // Inferred high-risk fields may NOT be confirmed directly — the user must
  // edit (modifyAndConfirm) first. See doc/inferred_facts_design.md §5.
  const confirmBlocked =
    fact.status === 'candidate' && tier === 'inferred' && INFER_BLOCKED_FACT_TYPES.has(fact.fact_type);

  return (
    <Card
      onClick={onSelect}
      className={cn(
        'cursor-pointer transition-colors',
        selected
          ? cls('border-primary bg-white', 'border-primary bg-zinc-900/40')
          : cls('border-gray-200/60 bg-white', 'border-zinc-800 bg-zinc-900/20'),
      )}
    >
      <CardContent className="p-4">
        <div className="flex items-start gap-3 flex-wrap">
          <Badge variant={statusVariant}>{statusLabel(t, fact.status)}</Badge>
          <Badge variant="secondary">{typeLabel}</Badge>
          <Badge variant="outline" className={cn('text-xs', tierBadgeClass(tier))}>
            {tierLabel}
          </Badge>
          <div className={cn('ml-auto text-xs', cls('text-gray-400', 'text-zinc-500'))}>
            {t.factReviewConfidence}: {Math.round(fact.confidence * 100)}%
          </div>
        </div>

        <div className="mt-3">
          {editing ? (
            <Textarea
              value={editValue}
              onChange={(e) => setEditValue(e.target.value)}
              className="min-h-[80px]"
              autoFocus
            />
          ) : (
            <p className={cn('text-sm leading-relaxed', cls('text-gray-800', 'text-zinc-200'))}>
              {fact.fact_value}
            </p>
          )}
        </div>

        {/* Prefer source_quote; fall back to reasoning_note for inferred facts
            that have no direct quote. */}
        {fact.source_quote ? (
          <blockquote
            className={cn(
              'mt-3 text-xs border-l-2 pl-3 italic',
              cls('border-gray-300 text-gray-500', 'border-zinc-700 text-zinc-400'),
            )}
          >
            {fact.source_quote}
          </blockquote>
        ) : getReasoningNote(fact) ? (
          <blockquote
            className={cn(
              'mt-3 text-xs border-l-2 pl-3 italic',
              cls('border-amber-300 text-amber-600', 'border-amber-700 text-amber-400'),
            )}
          >
            {t.evidenceInferenceBasis ?? '推断依据'}：{getReasoningNote(fact)}
          </blockquote>
        ) : null}

        {confirmBlocked && (
          <p className={cn('mt-3 text-xs', cls('text-rose-500', 'text-rose-400'))}>
            {t.evidenceInferredHighRiskHint ??
              '此为推断类高风险内容，需编辑核实后才能确认'}
          </p>
        )}

        <div className="mt-4 flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
          {editing ? (
            <>
              <Button size="sm" onClick={handleSave}>{t.factReviewSave}</Button>
              <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
                {t.factReviewCancel}
              </Button>
            </>
          ) : (
            <>
              {fact.status === 'candidate' && (
                <>
                  <Button size="sm" onClick={onConfirm} disabled={confirmBlocked}>
                    {t.factReviewConfirm}
                  </Button>
                  <Button size="sm" variant="outline" onClick={onReject}>
                    {t.factReviewReject}
                  </Button>
                </>
              )}
              <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
                {t.factReviewEdit}
              </Button>
            </>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function statusLabel(t: Record<string, string>, status: EnterpriseFact['status']): string {
  const map: Record<EnterpriseFact['status'], string> = {
    candidate: t.factReviewPending as string,
    confirmed: t.factReviewConfirmed as string,
    rejected: t.factReviewRejected as string,
    deprecated: t.factReviewDeprecated as string,
  };
  return map[status] ?? status;
}
