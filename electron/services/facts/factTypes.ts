import {INFER_BLOCKED_FACT_TYPES as SHARED_INFER_BLOCKED} from '@/types/domain';
import type {EvidenceTier, ExtractedFactCandidate} from '@/types/domain';

export const FACT_TYPES = [
  'full_name',
  'short_name',
  'detailed_address',
  'service_area',
  'industry',
  'products_services',
  'related_brands',
  'target_customers',
  'core_advantages',
  'trust_backing',
  'pain_points',
  'customer_cases',
  'contact',
  'derived_keywords',
] as const;

export type FactType = (typeof FACT_TYPES)[number];

export function isFactType(value: string): value is FactType {
  return (FACT_TYPES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Evidence tiers — doc/inferred_facts_design.md
// ---------------------------------------------------------------------------

export const EVIDENCE_TIERS = ['verbatim', 'synthesized', 'inferred'] as const;
export type {EvidenceTier};

export function isEvidenceTier(value: string): value is EvidenceTier {
  return (EVIDENCE_TIERS as readonly string[]).includes(value);
}

/**
 * Confidence band per evidence tier. The validator clamps every fact's
 * confidence into its tier's band so the numeric value itself carries source
 * information (a user seeing 0.55 knows it's inferred). Bands are inclusive
 * on both ends. See doc/inferred_facts_design.md §4.
 */
export const EVIDENCE_TIER_CONFIDENCE_BAND: Record<EvidenceTier, {min: number; max: number}> = {
  verbatim: {min: 0.8, max: 1.0},
  synthesized: {min: 0.55, max: 0.79},
  inferred: {min: 0.3, max: 0.59},
};

/** Minimum confidence floor (any tier). Below this a fact is discarded. */
export const MIN_FACT_CONFIDENCE = 0.3;

/**
 * Re-exported from the shared domain module so backend and renderer reference a
 * single source of truth (the canonical set lives in src/types/domain.ts).
 * Narrowed to ReadonlySet<FactType> for backend type-safety.
 */
export const INFER_BLOCKED_FACT_TYPES = SHARED_INFER_BLOCKED as ReadonlySet<FactType>;

export const EVIDENCE_TIER_LABELS: Record<EvidenceTier, string> = {
  verbatim: '原文',
  synthesized: '归纳',
  inferred: '推断',
};


export const FACT_TYPE_LABELS: Record<FactType, string> = {
  full_name: '企业全称',
  short_name: '简称',
  detailed_address: '详细地址',
  service_area: '服务区域',
  industry: '行业',
  products_services: '产品与服务',
  related_brands: '相关品牌',
  target_customers: '目标客户',
  core_advantages: '核心优势',
  trust_backing: '信任背书',
  pain_points: '客户痛点',
  customer_cases: '客户案例',
  contact: '联系方式',
  derived_keywords: '衍生关键词',
};

export const HIGH_RISK_FACT_TYPES: Set<FactType> = new Set([
  'contact',
  'service_area',
  'core_advantages',
  'trust_backing',
  'customer_cases',
]);

export function getFactTypeLabel(type: string): string {
  return isFactType(type) ? FACT_TYPE_LABELS[type] : type;
}

export function isHighRiskFactType(type: string): boolean {
  return isFactType(type) && HIGH_RISK_FACT_TYPES.has(type);
}

export interface FactExtractionOutput {
  facts: ExtractedFactCandidate[];
  missing_fields: string[];
  risk_warnings: string[];
}

export interface FactExtractionResult {
  extractedCount: number;
  factIds: number[];
  warnings: string[];
  missingFields: string[];
  riskWarnings: string[];
}

export const REQUIRED_FACT_TYPES_FOR_ARTICLE: FactType[] = [
  'full_name',
  'industry',
  'products_services',
  'core_advantages',
];
