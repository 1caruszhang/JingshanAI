/**
 * geoflow/workflow/types.ts
 *
 * GEOFlow 工作流核心类型定义。从 GEOFlow PHP 参考实现（参考/GEOFlow/app/Support/GeoFlow/ArticleWorkflow.php）
 * 移植为纯 TS 类型层，供 geoflow/ 模块共用。
 *
 * 设计约定：本文件无任何运行时依赖（纯 type/export const），方便单测与复用。
 *
 * 状态语义对照（GEOFlow 原始 vs 现有 JingShanAI 状态机）：
 *
 *   GEOFlow Article.status ∈ {draft, published, private}
 *   GEOFlow Article.review_status ∈ {pending, approved, rejected, auto_approved}
 *
 *   JingShanAI agent_artifacts.status ∈ {generating, draft, failed}（生成态）
 *   JingShanAI agent_artifacts.review_status ∈ {pending, claim_reviewed,
 *     claim_rejected, geo_reviewed, geo_rejected, approved, rejected}
 *
 * JingShanAI 的状态机比 GEOFlow 更细（claim/geo 双层审核），但 GEOFlow 的
 * "published 必须 approved"类约束不变量在 JingShanAI 里没有显式表达。
 * normalizeState 的作用就是把 GEOFlow 风格的约束不变量引入现有状态机，
 * 在 transitionArticle 之前先钳制 target，防止出现
 * "status=published 但 review_status=pending"这类非法组合。
 *
 * 设计权威：参考/GEOFlow/app/Support/GeoFlow/ArticleWorkflow.php:9-49
 */

/** GEOFlow 风格的发布态（与 JingShanAI 的生成态不冲突，可并存）。 */
export type GeoStatus = 'draft' | 'published' | 'private';

/** GEOFlow 风格的审核态。 */
export type GeoReviewStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'auto_approved';

/** JingShanAI 现有的生成态（status 列）。 */
export type GenStatus = 'generating' | 'draft' | 'failed';

/** JingShanAI 现有的审核态（review_status 列，T1 双层审核）。 */
export type ReviewStatus =
  | 'pending'
  | 'claim_reviewed'
  | 'claim_rejected'
  | 'geo_reviewed'
  | 'geo_rejected'
  | 'approved'
  | 'rejected';

/** 风险扫描结果三态。 */
export type RiskStatus = 'clean' | 'warning' | 'blocked';

/** 敏感词严重级别。 */
export type Severity = 'clean' | 'warning' | 'blocked';

/** normalizeState 返回的归一化工作流状态。 */
export interface ArticleWorkflowState {
  status: GeoStatus;
  review_status: GeoReviewStatus;
  published_at: string | null;
}

/** GEOFlow 风格的合法状态枚举（用于 normalizeState 的输入校验）。 */
export const GEO_STATUS: readonly GeoStatus[] = ['draft', 'published', 'private'];
export const GEO_REVIEW_STATUS: readonly GeoReviewStatus[] = [
  'pending',
  'approved',
  'rejected',
  'auto_approved',
];

/** 已知的 prompt 模板变量名（templateEngine 用，大小写不敏感）。 */
export const KNOWN_PROMPT_VARS: readonly string[] = ['title', 'keyword', 'knowledge'];
