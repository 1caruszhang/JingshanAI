/**
 * articleService.ts
 * Thin renderer-side wrapper over articleApi, mirroring the factService /
 * draftService pattern so components depend on a service rather than the raw
 * IPC surface.
 */
import {articleApi, draftApi, pipelineApi} from '../lib/electron-api';
import type {ArticleType, SourceRecommendation} from '../types/domain';

export interface GenerateArticleParams {
  projectId: number;
  strategy: 'support_article';
  supportArticleType?: string;
  targetQuestion: string;
  title?: string;
  adoptedSources?: SourceRecommendation[];
}

export const articleService = {
  /** @deprecated Phase C：改用 articleService.pipelineRun。保留待 Phase D 清理。 */
  async generate(params: GenerateArticleParams) {
    return articleApi.generate(params);
  },

  /** @deprecated Phase C：改用 articleService.pipelineRun。保留待 Phase D 清理。 */
  async generateRanking(params: Parameters<typeof articleApi.generateRanking>[0]) {
    return articleApi.generateRanking(params);
  },

  /**
   * GEOFlow 收敛入口（Phase C）：统一确定性 pipeline。
   * 聊天框命中文章意图 + Dashboard 生成按钮都走这里。
   * 老的 generate/generateRanking 保留标 @deprecated，待 Phase D 删除。
   */
  async pipelineRun(params: {
    projectId: number;
    articleType: ArticleType;
    targetQuestion: string;
    title?: string;
    competitors?: string[];
    eventSummary?: string;
    adoptedSources?: SourceRecommendation[];
    taskId?: number;
  }) {
    return pipelineApi.run(params);
  },

  async list(projectId: number) {
    return articleApi.list(projectId);
  },

  async get(artifactId: number) {
    return articleApi.get(artifactId);
  },

  async claimReview(artifactId: number) {
    return articleApi.claimReview(artifactId);
  },

  async geoReview(artifactId: number) {
    return articleApi.geoReview(artifactId);
  },

  /**
   * #143/T2-b: 人工审核入口统一走 draft:review → transitionArticle 状态机
   * （写 review_status 列 + article_reviews 行）。approved=true → 'approved'，
   * false → 'rejected'（终态）。打回重审走 claim_review / geo_review 的 *_rejected 路径。
   */
  async review(artifactId: number, approved: boolean, note?: string) {
    return draftApi.review(artifactId, approved, note);
  },

  async updateContent(artifactId: number, content: string) {
    return articleApi.updateContent(artifactId, content);
  },
};
