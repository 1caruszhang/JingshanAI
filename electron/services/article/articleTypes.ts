import type {ArticleGenStatus as DomainArticleGenStatus, ReviewStatus as DomainReviewStatus} from '@/types/domain';

export type ArticleStrategy = 'support_article' | 'ranking_article';

export type SupportArticleType =
  | 'enterprise_profile'
  | 'product_service_intro'
  | 'industry_insight'
  | 'case_study'
  | 'solution_guide';

/**
 * 文章生成态（agent_artifacts.status）。T1 (#121) 双列状态机的生成列。
 *
 * 权威定义在 src/types/domain.ts（前后端共享，AGENTS.md §类型）。此处 re-export
 * 仅为本地调用方（./articleTypes.ts）的便利别名——单一来源，不再重复声明。
 */
export type ArticleGenStatus = DomainArticleGenStatus;

/**
 * 文章审核态（agent_artifacts.review_status）。T1 (#121) 双列状态机的审核列。
 * 仅 status='draft' 可进入审核链；被拒态（*_rejected）可回 pending 重审，不锁死。
 *
 * 权威定义在 src/types/domain.ts，此处 re-export 同上。
 */
export type ReviewStatus = DomainReviewStatus;

/**
 * 文章状态（兼容旧定义，7 值混合生成态+审核态）。
 * 保留供 {@link updateArticleStatus} / claimReviewService / geoReviewService 等现有调用方
 * 使用；新代码（transitionArticle / pipeline）用 {@link ArticleGenStatus} + {@link ReviewStatus}
 * 双列分别表达。前端读点改造完成后可退役。
 */
export type ArticleStatus =
  | 'generating'
  | 'failed'
  | 'draft'
  | 'claim_reviewed'
  | 'geo_reviewed'
  | 'approved'
  | 'rejected';

export type ClaimType = 'fact' | 'opinion' | 'inference';
export type RiskLevel = 'low' | 'medium' | 'high';
export type ClaimReviewStatus = 'pending' | 'flagged' | 'verified';

export interface MappedClaimSource {
  sourceType: 'fact' | 'chunk';
  sourceId: number;
  sourceQuote?: string;
  confidence?: number;
}

export interface ParsedClaim {
  claimText: string;
  claimType: ClaimType;
  riskLevel: RiskLevel;
  sources: MappedClaimSource[];
}

export const ARTICLE_STATUS_LABEL: Record<ArticleStatus, string> = {
  generating: '生成中',
  failed: '失败',
  draft: '草稿',
  claim_reviewed: 'Claim 已审核',
  geo_reviewed: 'GEO 已审核',
  approved: '已通过',
  rejected: '已拒绝',
};

export const CLAIM_TYPE_LABEL: Record<ClaimType, string> = {
  fact: '事实',
  opinion: '观点',
  inference: '推断',
};

export const RISK_LEVEL_LABEL: Record<RiskLevel, string> = {
  low: '低',
  medium: '中',
  high: '高',
};
