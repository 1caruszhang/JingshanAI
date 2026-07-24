import {z} from 'zod';
import type {EvidenceTier, ExtractedFactCandidate} from '@/types/domain';
import {
  EVIDENCE_TIER_CONFIDENCE_BAND,
  isFactType,
  MIN_FACT_CONFIDENCE,
} from './factTypes.ts';

const ExtractedFactSchema = z.object({
  fact_type: z.string(),
  fact_value: z.string().min(1),
  evidence_tier: z.enum(['verbatim', 'synthesized', 'inferred']),
  // verbatim/synthesized require a non-empty source_chunk_id; inferred may be null.
  source_chunk_id: z.number().int().nullable(),
  // verbatim/synthesized require a non-empty source_quote; inferred may be empty/null.
  source_quote: z.string().nullable(),
  confidence: z.number().min(0).max(1),
  reasoning_note: z.string().optional(),
});

const FactExtractionOutputSchema = z.object({
  facts: z.array(ExtractedFactSchema).default([]),
  missing_fields: z.array(z.string()).default([]),
  risk_warnings: z.array(z.string()).default([]),
});

export interface FactValidationResult {
  validFacts: ExtractedFactCandidate[];
  missingFields: string[];
  riskWarnings: string[];
  warnings: string[];
}

export interface ValidationOptions {
  /** Minimum confidence floor; defaults to MIN_FACT_CONFIDENCE (0.3). */
  minConfidence?: number;
  chunkTexts: Map<number, string>;
  /**
   * Optional domain-narrowed set of allowed fact_types. When provided, facts
   * whose type isn't in this set are skipped (the extractor was told to only
   * produce these types). Omit to allow all FACT_TYPES.
   */
  allowedFactTypes?: readonly string[];
}

export function validateFactExtractionOutput(
  rawJson: unknown,
  options: ValidationOptions,
): FactValidationResult {
  const parseResult = FactExtractionOutputSchema.safeParse(rawJson);
  if (!parseResult.success) {
    return {
      validFacts: [],
      missingFields: [],
      riskWarnings: [],
      warnings: [`输出 JSON 结构校验失败: ${parseResult.error.message}`],
    };
  }

  const {facts, missing_fields, risk_warnings} = parseResult.data;
  const validFacts: ExtractedFactCandidate[] = [];
  const warnings: string[] = [];

  const minConfidence = options.minConfidence ?? MIN_FACT_CONFIDENCE;
  const allowedFactTypes = options.allowedFactTypes;

  for (const fact of facts) {
    if (!isFactType(fact.fact_type)) {
      warnings.push(`跳过未知 fact_type: ${fact.fact_type}`);
      continue;
    }

    if (allowedFactTypes && !allowedFactTypes.includes(fact.fact_type)) {
      warnings.push(`跳过非本 domain 的 fact_type: ${fact.fact_type}`);
      continue;
    }

    const tier = fact.evidence_tier;

    // --- Confidence clamp + degrade (doc §4) ---
    // Resolve the effective tier FIRST: a verbatim fact whose raw confidence is
    // below the verbatim band minimum signals the model is unsure it's truly
    // verbatim, so it is downgraded to synthesized. The source gate below then
    // runs against the EFFECTIVE tier — this is what lets a low-confidence
    // verbatim fact be rescued by the more permissive synthesized gate instead
    // of being dropped by the strict verbatim gate. (The original ordering ran
    // verbatim gating first, which dropped such facts before degrade could run.)
    const confidenceResult = clampConfidence(fact.confidence, tier);
    if (confidenceResult.degradedTo) {
      warnings.push(
        `置信度 ${fact.confidence.toFixed(2)} 过低，verbatim 降级为 synthesized [${fact.fact_type}]`,
      );
    }
    const effectiveTier = confidenceResult.degradedTo ?? tier;
    const finalConfidence = confidenceResult.value;

    // --- Tier-specific source validation against the EFFECTIVE tier ---
    if (validateSourceForTier(fact, effectiveTier, options.chunkTexts) === 'drop') {
      warnings.push(`来源校验失败 [${fact.fact_type}]: ${(fact.source_quote ?? '').slice(0, 60)}`);
      continue;
    }

    if (finalConfidence < minConfidence) {
      warnings.push(`低置信度跳过 [${fact.fact_type}]: ${finalConfidence.toFixed(2)}`);
      continue;
    }

    validFacts.push({
      fact_type: fact.fact_type,
      fact_value: fact.fact_value.trim(),
      evidence_tier: effectiveTier,
      source_chunk_id: fact.source_chunk_id,
      source_quote: fact.source_quote?.trim() ? fact.source_quote.trim() : null,
      confidence: round2(finalConfidence),
      reasoning_note: fact.reasoning_note,
    });
  }

  return {
    validFacts,
    missingFields: missing_fields,
    riskWarnings: risk_warnings,
    warnings,
  };
}

/**
 * Tier-branching source gate.
 * - verbatim: source_chunk_id must resolve, and the quote must exist in the chunk.
 * - synthesized: source_chunk_id must resolve, and at least one quote segment
 *   (split on ；/; ) must exist in the chunk.
 * - inferred: source requirements are skipped; reasoning_note is required
 *   (enforced centrally here).
 *
 * Returns 'drop' to discard the candidate, 'keep' to accept.
 */
function validateSourceForTier(
  fact: z.infer<typeof ExtractedFactSchema>,
  tier: EvidenceTier,
  chunkTexts: Map<number, string>,
): 'drop' | 'keep' {
  if (tier === 'inferred') {
    // Inferred facts need a reasoning_note explaining the basis.
    if (!fact.reasoning_note || fact.reasoning_note.trim() === '') {
      return 'drop';
    }
    return 'keep';
  }

  // verbatim + synthesized both require a chunk + non-empty quote.
  if (fact.source_chunk_id === null) {
    return 'drop';
  }
  const chunkText = chunkTexts.get(fact.source_chunk_id);
  if (!chunkText) {
    return 'drop';
  }
  const quote = (fact.source_quote ?? '').trim();
  if (quote === '') {
    return 'drop';
  }

  if (tier === 'verbatim') {
    // Full quote must exist in chunk.
    return sourceQuoteExistsInChunk(quote, chunkText) ? 'keep' : 'drop';
  }

  // synthesized: split into segments (on ；/; / newline), at least one must exist.
  const segments = quote
    .split(/[；;\n]+\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) {
    return 'drop';
  }
  return segments.some((seg) => sourceQuoteExistsInChunk(seg, chunkText)) ? 'keep' : 'drop';
}

interface ConfidenceResult {
  value: number;
  /** If the fact was downgraded (e.g. verbatim→synthesized), the new tier. */
  degradedTo?: EvidenceTier;
}

/**
 * Clamp a fact's confidence into its tier's band.
 *
 * Special case (doc §4): a verbatim fact whose raw confidence is below the
 * verbatim band minimum signals the model itself is unsure the value is truly
 * verbatim. Rather than forcing it up to 0.8 (which would mask uncertainty),
 * we downgrade it to synthesized and clamp into the synthesized band.
 */
function clampConfidence(raw: number, tier: EvidenceTier): ConfidenceResult {
  const band = EVIDENCE_TIER_CONFIDENCE_BAND[tier];

  if (tier === 'verbatim' && raw < band.min) {
    // Downgrade to synthesized.
    const synthBand = EVIDENCE_TIER_CONFIDENCE_BAND.synthesized;
    const clamped = Math.min(Math.max(raw, synthBand.min), synthBand.max);
    return {value: clamped, degradedTo: 'synthesized'};
  }

  const clamped = Math.min(Math.max(raw, band.min), band.max);
  return {value: clamped};
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function sourceQuoteExistsInChunk(quote: string, chunkText: string): boolean {
  if (chunkText.includes(quote)) {
    return true;
  }
  return normalizeText(chunkText).includes(normalizeText(quote));
}

export function normalizeText(text: string): string {
  return (
    text
      // 统一空白
      .replace(/\s+/g, ' ')
      .trim()
      // 全角标点 → 半角
      .replace(/[，。！？、；：“”‘’（）【】《》]/g, (char) => {
        const map: Record<string, string> = {
          '，': ',',
          '。': '.',
          '！': '!',
          '？': '?',
          '、': ',',
          '；': ';',
          '：': ':',
          '“': '"',
          '”': '"',
          '‘': "'",
          '’': "'",
          '（': '(',
          '）': ')',
          '【': '[',
          '】': ']',
          '《': '<',
          '》': '>',
        };
        return map[char] ?? char;
      })
  );
}
