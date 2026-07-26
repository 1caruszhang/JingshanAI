/**
 * geoflow/retrieval/hybridRetrieval.ts
 *
 * GEOFlow KnowledgeRetrievalService 混合评分的 TS 移植——纯函数层，不接 DB。
 * DB 查询（向量召回 / FTS5 / chunk 元数据加载）由 Phase B 的 adapter 注入。
 *
 * 评分公式（对齐 PHP retrieveEvidence 的 score 计算，参考
 * KnowledgeRetrievalService.php:135-160）：
 *
 *   score = vectorScore * 0.45 + lexicalScore * 0.35 + titleScore * 0.12 + metadataScore * 0.08
 *
 * 各分项语义：
 *   - vectorScore：向量余弦相似度 [0,1]（来自 sqlite-vec 或 fallback hash 向量）
 *   - lexicalScore：query tokens 在 chunk 全文（title+section+source+content）的命中率
 *   - titleScore：query tokens 在 chunk 标题（title+sectionPath）的命中率
 *   - metadataScore：治理权重（review_status/source/effective_date/risk_level 加权）
 *
 * 设计权威：参考/GEOFlow/app/Services/GeoFlow/KnowledgeRetrievalService.php:135-160, 632-666
 */

import {tokenize, lexicalScore} from '../risk/tokenizer.ts';
import type {EvidenceCandidate, ResolvedEvidence} from './conflictResolution.ts';
import {governAndResolve} from './conflictResolution.ts';

/** GEOFlow 权重常量（黄金比例，移植后不要随意改）。 */
export const WEIGHT_VECTOR = 0.45;
export const WEIGHT_LEXICAL = 0.35;
export const WEIGHT_TITLE = 0.12;
export const WEIGHT_METADATA = 0.08;

/** 候选项的"待评分"输入——调用方从 DB 查出来后填这些字段。 */
export interface ScoreInput {
  chunkId: number;
  chunkIndex: number;
  content: string;
  title: string;
  sectionPath?: string;
  sourceName?: string;
  sourceUrl?: string;
  businessLine?: string;
  effectiveDate?: string | null;
  riskLevel?: string | null;
  reviewStatus?: string;
  // 向量分（已算好，[0,1]）
  vectorScore: number;
}

/**
 * 计算单个 chunk 的 metadataScore（治理权重）。
 *
 * 对齐 PHP metadataScore（KnowledgeRetrievalService.php:632-666），clamp 到 [0,1]：
 *   reviewStatus ∈ {reviewed, approved, verified} → +0.42
 *   sourceName 或 sourceUrl 非空 → +0.18
 *   businessLine 非空 → +0.12
 *   effectiveDate：≤365d → +0.20；≤1095d → +0.10；else +0.02（解析失败 +0.02）
 *   riskLevel='low' → +0.08；'high' → -0.12
 */
export function computeMetadataScore(input: ScoreInput): number {
  let score = 0;
  const review = (input.reviewStatus ?? '').toLowerCase();
  if (review === 'reviewed' || review === 'approved' || review === 'verified') {
    score += 0.42;
  }
  if ((input.sourceName ?? '').trim() !== '' || (input.sourceUrl ?? '').trim() !== '') {
    score += 0.18;
  }
  if ((input.businessLine ?? '').trim() !== '') {
    score += 0.12;
  }
  score += computeDateFreshness(input.effectiveDate);
  const risk = (input.riskLevel ?? '').toLowerCase();
  if (risk === 'low') score += 0.08;
  else if (risk === 'high') score -= 0.12;

  return Math.max(0, Math.min(1, score));
}

/** effectiveDate → 新鲜度加分。 */
function computeDateFreshness(effectiveDate?: string | null): number {
  if (!effectiveDate) return 0.02;
  const ts = Date.parse(effectiveDate);
  if (Number.isNaN(ts)) return 0.02;
  const days = (Date.now() - ts) / (1000 * 60 * 60 * 24);
  if (days <= 365) return 0.20;
  if (days <= 1095) return 0.10;
  return 0.02;
}

/**
 * 把 ScoreInput + query 转成带完整评分的 EvidenceCandidate。
 *
 * @param input chunk 元数据 + 向量分
 * @param queryTokens query 的 token 集合（用 tokenize(query) 预算好，多 chunk 复用）
 */
export function scoreCandidate(
  input: ScoreInput,
  queryTokens: string[],
): EvidenceCandidate {
  const fullText = [input.title, input.sectionPath ?? '', input.sourceName ?? '', input.content]
    .join(' ');
  const titleText = [input.title, input.sectionPath ?? ''].join(' ');

  const lexical = lexicalScore(fullText, queryTokens);
  const title = lexicalScore(titleText, queryTokens);
  const metadata = computeMetadataScore(input);

  const score =
    input.vectorScore * WEIGHT_VECTOR +
    lexical * WEIGHT_LEXICAL +
    title * WEIGHT_TITLE +
    metadata * WEIGHT_METADATA;

  return {
    chunkId: input.chunkId,
    chunkIndex: input.chunkIndex,
    content: input.content,
    title: input.title,
    sectionPath: input.sectionPath,
    reviewStatus: input.reviewStatus,
    effectiveDate: input.effectiveDate,
    riskLevel: input.riskLevel,
    sourceName: input.sourceName,
    score,
    vectorScore: input.vectorScore,
    keywordScore: lexical,
    titleScore: title,
    metadataScore: metadata,
  };
}

/**
 * 排序 + 截断 + 治理排除 + 冲突仲裁的组合入口。
 *
 * @param inputs 多个 chunk 的 ScoreInput
 * @param query 用户查询（用于切 token）
 * @param candidateLimit 候选池上限（仲裁前）
 * @returns 仲裁后的证据列表（已排序、已去冲突、已治理过滤）
 */
export function rankAndResolve(
  inputs: ScoreInput[],
  query: string,
  candidateLimit: number,
): ResolvedEvidence[] {
  const queryTokens = tokenize(query);

  // 1. 评分
  const scored = inputs.map((i) => scoreCandidate(i, queryTokens));

  // 2. 排序：score desc → chunkIndex asc
  scored.sort((a, b) => b.score - a.score || a.chunkIndex - b.chunkIndex);

  // 3. 截断到 candidateLimit
  const truncated = scored.slice(0, candidateLimit);

  // 4. 治理排除 + 冲突仲裁
  return governAndResolve(truncated);
}

/**
 * 把仲裁后的证据列表格式化为 prompt 引用上下文（K1/K2 编号）。
 *
 * 对齐 PHP composeEvidenceContext。JingShanAI 字段映射简化：只输出 title/source/content
 * 三段，业务线/治理元数据按需扩展。
 *
 * 入参类型放宽为 EvidenceCandidate（ResolvedEvidence 的超集），允许调用方传未仲裁的
 * 候选——此时 conflictMergedCount 视为 0。
 *
 * @param evidence 仲裁后的证据（或未仲裁的候选，conflictMergedCount 缺省 0）
 * @param limit 最终引用条数上限
 * @param maxChars 总字符数预算
 */
export function composeEvidenceContext(
  evidence: Array<EvidenceCandidate & {conflictMergedCount?: number}>,
  limit: number,
  maxChars: number,
): string {
  const blocks: string[] = [];
  let totalChars = 0;
  let count = 0;

  for (const e of evidence) {
    if (count >= limit) break;
    const lines: string[] = [];
    lines.push(`【证据 K${count + 1}】`);
    if (e.title) lines.push(`标题：${e.title}`);
    if (e.sectionPath) lines.push(`章节：${e.sectionPath}`);
    if (e.sourceName) lines.push(`来源：${e.sourceName}`);
    if ((e.conflictMergedCount ?? 0) > 0) {
      lines.push(`冲突处理：合并 ${e.conflictMergedCount} 条同主题旧证据`);
    }
    lines.push(`内容：`);
    lines.push(e.content);

    const block = lines.join('\n');
    if (totalChars + block.length > maxChars && count > 0) break;
    blocks.push(block);
    totalChars += block.length;
    count++;
  }

  if (blocks.length === 0) return '';
  return `【知识库证据】\n\n${blocks.join('\n\n')}`;
}
