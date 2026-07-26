/**
 * geoflow/workflow/articleWorkflow.ts
 *
 * GEOFlow ArticleWorkflow.normalizeState 的纯 TS 移植——把任意 (status,
 * reviewStatus) 组合钳制为合法的 {status, review_status, published_at}。
 *
 * 4 条不变量（按顺序应用，原文对照参考/GEOFlow/app/Support/GeoFlow/ArticleWorkflow.php:22-42）：
 *
 *   1. pending/rejected → 强制 status='draft'
 *   2. status='published' + review ∈ {pending, rejected} → review 改 'approved'
 *   3. status !== 'published' + review='auto_approved' → status 改 'published'
 *   4. status='published' + review='pending' → review 改 'approved'（被 2 覆盖，此处冗余但保留对照）
 *
 * 最终：published 文章必有 approved/auto_approved 审核 + 非空 published_at；
 * pending/rejected 文章必有 draft + null published_at。
 *
 * 与 JingShanAI 现有 transitionArticle 的关系：normalizeState 不替代转换图，
 * 只是把"调用方意图"预先钳制成合法组合，转换图再做"是否能从当前态到达"的校验。
 * 例如调用方传 (status='published', reviewStatus='pending')，normalizeState 会
 * 先把它改成 (status='published', reviewStatus='approved', published_at=now)，
 * 再交给转换图校验"当前态能否到 approved"。
 *
 * 设计权威：参考/GEOFlow/app/Support/GeoFlow/ArticleWorkflow.php:9-49
 */

import {
  GEO_REVIEW_STATUS,
  GEO_STATUS,
  type ArticleWorkflowState,
  type GeoReviewStatus,
  type GeoStatus,
} from './types.ts';

const VALID_STATUS = new Set<string>(GEO_STATUS);
const VALID_REVIEW = new Set<string>(GEO_REVIEW_STATUS);

function isValidStatus(s: unknown): s is GeoStatus {
  return typeof s === 'string' && VALID_STATUS.has(s);
}

function isValidReview(s: unknown): s is GeoReviewStatus {
  return typeof s === 'string' && VALID_REVIEW.has(s);
}

/**
 * 把 (status, reviewStatus, publishedAt?) 钳制为合法工作流状态。
 *
 * @param status 目标发布态。无效值降级为 'draft'。
 * @param reviewStatus 目标审核态。无效值降级为 'pending'。
 * @param publishedAt 可选 ISO 时间戳；status='published' 时若缺省则填当前时间。
 * @returns 归一化后的 {status, review_status, published_at}。
 */
export function normalizeState(
  status: string,
  reviewStatus: string,
  publishedAt: string | null = null,
): ArticleWorkflowState {
  let s: GeoStatus = isValidStatus(status) ? status : 'draft';
  let r: GeoReviewStatus = isValidReview(reviewStatus) ? reviewStatus : 'pending';

  // 不变量 1：pending/rejected 强制 draft
  if (r === 'pending' || r === 'rejected') {
    s = 'draft';
  }

  // 不变量 2：published + pending/rejected → review 改 approved
  if (s === 'published' && (r === 'pending' || r === 'rejected')) {
    r = 'approved';
  }

  // 不变量 3：非 published + auto_approved → status 改 published
  if (s !== 'published' && r === 'auto_approved') {
    s = 'published';
  }

  // 不变量 4：published + pending → approved（与 2 重叠，保留以对照原文）
  if (s === 'published' && r === 'pending') {
    r = 'approved';
  }

  // published_at 规则：published 必有非空时间，否则 null
  const publishedAtFinal: string | null =
    s === 'published' ? (publishedAt ?? new Date().toISOString()) : null;

  return {
    status: s,
    review_status: r,
    published_at: publishedAtFinal,
  };
}

/**
 * 生成 8 字符随机 slug，避免与现有 slug 冲突。
 *
 * @param existsCheck 给定 slug 返回是否已被占用（Article 表查询）。在 JingShanAI
 *   里 articles 走 agent_artifacts，slug 列语义不同，调用方按需传入或留空。
 * @param excludeArticleId 排除自身（更新场景）。
 */
export function generateUniqueSlug(
  existsCheck: (slug: string) => boolean = () => false,
  excludeArticleId?: number,
): string {
  const CHARSET = 'abcdefghijklmnopqrstuvwxyz0123456789';
  for (let attempt = 0; attempt < 16; attempt++) {
    let slug = '';
    const bytes = new Uint8Array(8);
    // crypto.randomFillSync 在 Node 18+ 可用；fallback 到 Math.random。
    if (typeof globalThis !== 'undefined' && globalThis.crypto?.randomUUID) {
      // 用 getRandomValues 而非 randomFillSync，避免依赖 node:crypto 命名空间。
      globalThis.crypto.getRandomValues(bytes);
      for (let i = 0; i < 8; i++) slug += CHARSET[bytes[i] % CHARSET.length];
    } else {
      for (let i = 0; i < 8; i++) {
        slug += CHARSET[Math.floor(Math.random() * CHARSET.length)];
      }
    }
    // existsCheck 实现可能不关心 excludeArticleId（JingShanAI 不用 slug），但保留参数语义。
    void excludeArticleId;
    if (!existsCheck(slug)) return slug;
  }
  // 16 次都撞库的极小概率——抛错让调用方决定（与 PHP 原版不同，PHP 那边异常时返回新随机）。
  throw new Error('generateUniqueSlug: 16 次尝试均冲突');
}
