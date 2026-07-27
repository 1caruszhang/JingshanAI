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

/**
 * Claim 主分类（按断言性质）——article_claims.claim_type 列持久化的值。
 *
 * 这是审核链的「主轴」分类，表示一条 claim 是客观事实、主观观点还是推断：
 *   - fact：可验证的事实性陈述（数据、成立时间、产品功能）
 *   - opinion：主观评价或观点
 *   - inference：基于事实的推断或推论
 *
 * #194/Phase C1 ClaimType 分类法统一：保留这套「按断言性质」的枚举作为 claimType
 * （主字段，DB 持久化），另引入 {@link ClaimContentType} 作为「按内容类型」的次要字段
 * （numeric/date/ranking/...，确定性 extractor 产出，仅存在于内存 ParsedClaim，不入库）。
 * 两套枚举各司其职——claimType 喂 claim_reviewer 做事实核查基调，contentCategory
 * 喂 geo-fact-checker 做 per-claim 内容分类核查。
 */
export type ClaimType = 'fact' | 'opinion' | 'inference';
export type RiskLevel = 'low' | 'medium' | 'high';
export type ClaimReviewStatus = 'pending' | 'flagged' | 'verified';

/**
 * Claim 内容类型分类（按内容性质，次要字段）——与
 * `skills/geo-fact-checker/scripts/claim_extractor.ts` 的 `ClaimContentType` 同义。
 *
 * #194 统一：这套「按内容类型」的枚举原仅存在于 geo-fact-checker extractor 脚本，
 * 现提升为 article 服务层共享类型，作为 claimType（主）之外的次要维度。
 * 确定性 `extractCandidateClaims` 按 marker 启发式产出本字段；LLM 兜底路径不强求。
 * 不入 article_claims 表（claim_type 列仍存 {@link ClaimType}），仅随 ParsedClaim
 * 在内存中传递，供 claim_reviewer / geo-fact-checker 参考。
 */
export type ClaimContentType =
  | 'numeric-statistic'
  | 'date'
  | 'ranking'
  | 'competitor-info'
  | 'quote'
  | 'general-fact';

export interface MappedClaimSource {
  sourceType: 'fact' | 'chunk';
  sourceId: number;
  sourceQuote?: string;
  confidence?: number;
}

export interface ParsedClaim {
  claimText: string;
  /** 主分类（按断言性质），持久化到 article_claims.claim_type。 */
  claimType: ClaimType;
  /**
   * 次要分类（按内容类型），确定性 extractor 产出。
   * #194 新增——可选因 LLM 兜底路径不保证产出；getClaimsByArtifactId 重读时不回填
   * （article_claims 无对应列），仅 parseClaims 首次解析的对象带本字段。
   */
  contentCategory?: ClaimContentType;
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
