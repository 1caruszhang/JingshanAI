/**
 * stageStatusService.ts
 *
 * GEOFlow 端到端 7 阶段状态聚合服务。
 *
 * 供内容生产工作台顶部的 GeoFlowStepper 展示真实 pipeline 进度。单一入口
 * {@link getStageStatuses} 并行复用各领域 repository 方法，返回 7 段聚合状态，
 * 避免前端发 N 次 IPC（N+1 问题）。
 *
 * 7 阶段（对齐 AGENTS.md Sprint0 闭环）：
 *   ① 企业资料（brand）   — existsBrandConfig + knowledge_entries 计数
 *   ② 事实确认（facts）   — countFactsByStatus（confirmed 计数）
 *   ③ 问题池（question）  — listQuestions client filter（selected 计数）
 *   ④ 信源发现（source）  — countSourceDecisionsByProject（adopted 计数）
 *   ⑤ 文章生成（article） — listArticlesByProject（status 聚合）
 *   ⑥ 审核（review）      — listArticlesByProject（review_status 聚合）
 *   ⑦ 发布（publish）     — countPublishByStatus（published 计数，骨架态）
 *
 * 设计原则：
 * - 复用优先：能调现成 repository 方法的绝不新写 SQL
 * - 容错：单阶段查询失败不阻断整体，该阶段降级为 upcoming
 * - 计数语义：doneCount/totalCount 为 null 表示该阶段无计数展示（如 brand 仅布尔态）
 */

import {getDb} from '../../db/connection.ts';
import {existsBrandConfig} from '../brandConfigService.ts';
import {countFactsByStatus} from '../facts/factRepository.ts';
import {listQuestions} from '../article/questionPoolService.ts';
import {countSourceDecisionsByProject} from '../article/sourceDiscoveryService.ts';
import {listArticlesByProject} from '../article/articleRepository.ts';
import {countPublishByStatus} from '../publish/publishWorkflowService.ts';
import type {GeoFlowStageKey, GeoFlowStageStatus} from '../../../src/types/domain.ts';

/** 7 阶段固定顺序，供前端 Stepper 渲染。 */
export const STAGE_ORDER: readonly GeoFlowStageKey[] = [
  'brand',
  'facts',
  'question',
  'source',
  'article',
  'review',
  'publish',
];

/**
 * 聚合项目的 GEOFlow 7 阶段状态。
 *
 * 每阶段独立 try/catch——单阶段失败降级为 upcoming，不影响其他阶段。
 * 这是为了保证 Stepper 永远能渲染（即便某个 repository 方法抛错）。
 */
export function getStageStatuses(projectId: number): GeoFlowStageStatus[] {
  return [
    safeStage('brand', () => buildBrandStatus(projectId)),
    safeStage('facts', () => buildFactsStatus(projectId)),
    safeStage('question', () => buildQuestionStatus(projectId)),
    safeStage('source', () => buildSourceStatus(projectId)),
    safeStage('article', () => buildArticleStatus(projectId)),
    safeStage('review', () => buildReviewStatus(projectId)),
    safeStage('publish', () => buildPublishStatus(projectId)),
  ];
}

/** 单阶段容错包装：抛错时返回 upcoming 兜底。 */
function safeStage(
  stage: GeoFlowStageKey,
  builder: () => GeoFlowStageStatus,
): GeoFlowStageStatus {
  try {
    return builder();
  } catch {
    return {
      stage,
      status: 'upcoming',
      doneCount: null,
      totalCount: null,
      hasRunning: false,
    };
  }
}

// ──────────────────────────────────────────────────────────────────────────
// 各阶段构建器
// ──────────────────────────────────────────────────────────────────────────

/** ① 企业资料：brand_config 行存在 + knowledge_entries 计数。 */
function buildBrandStatus(projectId: number): GeoFlowStageStatus {
  const db = getDb();
  const entriesCount = (
    db
      .prepare('SELECT COUNT(*) AS cnt FROM knowledge_entries WHERE project_id = ?')
      .get(projectId) as {cnt: number}
  ).cnt;
  const hasBrandConfig = existsBrandConfig(projectId);
  const totalEntries = entriesCount;
  // done：至少有 1 条资料（brand_config 可选，资料是硬前置）
  const isDone = entriesCount > 0;
  return {
    stage: 'brand',
    status: isDone ? 'done' : 'upcoming',
    doneCount: hasBrandConfig ? 1 : 0,
    totalCount: totalEntries > 0 ? totalEntries : null,
    hasRunning: false,
  };
}

/** ② 事实确认：confirmed facts 计数。 */
function buildFactsStatus(projectId: number): GeoFlowStageStatus {
  const counts = countFactsByStatus(projectId);
  const confirmed = counts.confirmed;
  const total = counts.candidate + counts.confirmed + counts.rejected;
  return {
    stage: 'facts',
    status: confirmed > 0 ? 'done' : 'upcoming',
    doneCount: confirmed,
    totalCount: total > 0 ? total : null,
    hasRunning: false,
  };
}

/** ③ 问题池：selected 计数。 */
function buildQuestionStatus(projectId: number): GeoFlowStageStatus {
  const questions = listQuestions(projectId);
  const selected = questions.filter((q) => q.status === 'selected').length;
  const total = questions.length;
  return {
    stage: 'question',
    status: selected > 0 ? 'done' : 'upcoming',
    doneCount: selected,
    totalCount: total > 0 ? total : null,
    hasRunning: false,
  };
}

/** ④ 信源发现：adopted 计数。 */
function buildSourceStatus(projectId: number): GeoFlowStageStatus {
  const counts = countSourceDecisionsByProject(projectId);
  const adopted = counts.adopted;
  const total = counts.adopted + counts.skipped;
  return {
    stage: 'source',
    status: adopted > 0 ? 'done' : 'upcoming',
    doneCount: adopted,
    totalCount: total > 0 ? total : null,
    hasRunning: false,
  };
}

/** ⑤ 文章生成：articles 聚合（generating=running, failed=blocked）。 */
function buildArticleStatus(projectId: number): GeoFlowStageStatus {
  const articles = listArticlesByProject(projectId);
  // 权威字段是 agent_artifacts.status（见 028_agent_artifacts_review_status.sql 注释，
  // article_artifacts_meta.status 是旧镜像列不再读写）。
  const hasGenerating = articles.some(({artifact}) => artifact.status === 'generating');
  const hasFailed = articles.some(({artifact}) => artifact.status === 'failed');
  const done = articles.filter(({artifact}) => artifact.status === 'draft').length;
  const total = articles.length;

  let status: GeoFlowStageStatus['status'];
  if (hasGenerating) status = 'active';
  else if (hasFailed) status = 'blocked';
  else if (total > 0) status = 'done';
  else status = 'upcoming';

  return {
    stage: 'article',
    status,
    doneCount: done,
    totalCount: total > 0 ? total : null,
    hasRunning: hasGenerating,
  };
}

/** ⑥ 审核：review_status 聚合（approved=done, rejected=blocked）。 */
function buildReviewStatus(projectId: number): GeoFlowStageStatus {
  const articles = listArticlesByProject(projectId);
  // 仅 status='draft' 的文章进入审核链（权威字段 agent_artifacts.status）
  const reviewable = articles.filter(({artifact}) => artifact.status === 'draft');
  const approved = reviewable.filter(({artifact}) => artifact.review_status === 'approved').length;
  const rejected = reviewable.filter(({artifact}) => artifact.review_status === 'rejected').length;
  const reviewed = reviewable.filter(
    ({artifact}) =>
      artifact.review_status === 'claim_reviewed' ||
      artifact.review_status === 'geo_reviewed',
  ).length;
  const total = reviewable.length;

  let status: GeoFlowStageStatus['status'];
  if (rejected > 0) status = 'blocked';
  else if (approved > 0 || reviewed > 0) status = 'done';
  else if (total > 0) status = 'active'; // 有待审核稿件
  else status = 'upcoming';

  // doneCount：已走完审核链的（approved + rejected）
  return {
    stage: 'review',
    status,
    doneCount: approved + rejected,
    totalCount: total > 0 ? total : null,
    hasRunning: false,
  };
}

/** ⑦ 发布：publish_records 聚合（骨架态）。 */
function buildPublishStatus(projectId: number): GeoFlowStageStatus {
  const counts = countPublishByStatus(projectId);
  const published = counts.published;
  const publishing = counts.publishing;
  const failed = counts.failed + counts.rejected;
  const total = published + publishing + counts.pending + failed;

  let status: GeoFlowStageStatus['status'];
  if (publishing > 0) status = 'active';
  else if (failed > 0 && published === 0) status = 'blocked';
  else if (published > 0) status = 'done';
  else status = 'upcoming';

  return {
    stage: 'publish',
    status,
    doneCount: published,
    totalCount: total > 0 ? total : null,
    hasRunning: publishing > 0,
  };
}
