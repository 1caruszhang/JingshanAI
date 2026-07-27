/**
 * claimParsingService.ts
 *
 * #194/Phase C1 — D4 调和方案落地：claim-extraction「确定性优先 + LLM 兜底」。
 *
 * 背景（T2 §2 D4「升级路径」文档化的方案，本票提前实现 seam）：
 *   - T2 D4 字面说「保确定性」，但探索发现本 service 原 `parseClaims` 其实已经调了
 *     LLM（`chat()`），而确定性正则逻辑单独存在于
 *     `skills/geo-fact-checker/scripts/claim_extractor.ts`（`extractCandidateClaims`）。
 *   - 本票重构为「确定性 `extractCandidateClaims` 为主路径（快、零 token、覆盖明显
 *     claim）+ LLM `chat()` 仅在确定性结果稀疏/为空时兜底补边缘 case」。两段输出
 *     按 claimText 归一化去重后合并。
 *
 * 落盘语义不变（#194 acceptance「保留 createClaims 落盘 + getClaimsByArtifactId 重读语义」）：
 *   1. 解析得到 ParsedClaim[]（含 contentCategory 次要字段，仅内存，不入库）
 *   2. 对每条 claim 做 mapClaimSources（来源映射，LLM or fallback）→ sources
 *   3. createClaims 写 article_claims + article_claim_sources
 *   4. 重读：getClaimsWithSources 回读真实 sources（#194 bugfix——原来硬编码 sources: []）
 *
 * 分类法（#194 ClaimType 统一）：
 *   - claimType（主，按断言性质 fact/opinion/inference）：确定性路径按 contentCategory
 *     启发式推断（ranking/numeric/date/quote/competitor → fact；其余 → fact），LLM 路径
 *     由模型直接给出。持久化到 article_claims.claim_type。
 *   - contentCategory（次要，按内容类型 numeric-statistic/date/ranking/...）：确定性
 *     extractor 产出；LLM 路径不保证产出。仅随 ParsedClaim 在内存中传递，不入库。
 *
 * 见 docs/wayfinder/175/T2-resolution.md §2 D4 + skills/claim-extraction/SKILL.md（文档型 skill）。
 */

import {z} from 'zod';
import {chat} from '../llmService.ts';
import {buildEvidencePack} from '../ragService.ts';
import type {EvidencePack} from '../ragService.ts';
import {mapClaimSources} from '../../../skills/claim-source-mapping/index.ts';
import {
  getArtifactById,
  getArticleMetaByArtifactId,
  createClaims,
  getClaimsWithSources,
} from './articleRepository.ts';
import {
  extractCandidateClaims,
  type ClaimContentType,
} from '../../../skills/geo-fact-checker/scripts/claim_extractor.ts';
import type {ParsedClaim, ClaimType, RiskLevel, MappedClaimSource} from './articleTypes.ts';

// ── LLM 兜底 prompt + schema（仅确定性结果稀疏时调用）──────────────────────────

const SYSTEM_PROMPT = `你是一名严谨的内容审核助手。你的任务是从一篇文章中逐句提取关键 Claim（断言/结论）。

要求：
1. 只提取文章中有实质信息量的断言、观点或推断。
2. 为每个 Claim 标注类型：
   - fact：可验证的事实性陈述（如数据、成立时间、产品功能）。
   - opinion：主观评价或观点。
   - inference：基于事实的推断或推论。
3. 为每个 Claim 标注风险等级：
   - low：明显基于已有事实，低风险。
   - medium：需要进一步核实或来源不够直接。
   - high：涉及数字、排名、对比等，若证据不足则风险高。
4. 不要拆分得过细；语义上紧密相关的一句话作为一个 Claim。
5. 以 JSON 数组格式输出，不要包含任何其他文本。`;

const OutputSchema = z.array(
  z.object({
    claimText: z.string().min(1),
    claimType: z.enum(['fact', 'opinion', 'inference']),
    riskLevel: z.enum(['low', 'medium', 'high']),
  }),
);

// ── 配置常量 ──────────────────────────────────────────────────────────────────

/**
 * 确定性结果条数低于此阈值时触发 LLM 兜底（#194 D4「稀疏」定义）。
 *
 * 取 3：确定性 extractor 保守过滤（需含数字/日期/排名/事实标记词），一篇正常
 * 1500-3000 字 GEO 文章应至少能命中 3 条明显 claim。低于此值说明规则可能漏了
 * 边缘 case（如纯定性陈述、隐含事实），此时调 LLM 补一刀，零 token 收益消失
 * 但覆盖更全。详见 T2 §2 D4「升级路径」。
 */
const SPARSE_THRESHOLD = 3;

// ── 主入口 ────────────────────────────────────────────────────────────────────

/**
 * 解析文章的 Claim 列表（确定性优先 + LLM 兜底）。
 *
 * @param artifactId 文章 artifact ID
 * @returns ParsedClaim[]（含 contentCategory 次要字段、sources 来源映射）
 *
 * 落盘：内部调 createClaims 写 article_claims + article_claim_sources。
 * 重读：调 getClaimsWithSources 回读真实 sources（#194 bugfix）。
 *
 * @throws Error 若 artifact 不存在，或 LLM 返回非法 JSON 且确定性路径也为空。
 */
export async function parseClaims(artifactId: number): Promise<ParsedClaim[]> {
  const artifact = getArtifactById(artifactId);
  if (!artifact) {
    throw new Error(`Artifact ${artifactId} not found`);
  }

  const meta = getArticleMetaByArtifactId(artifactId);
  const targetQuestion = meta?.target_question ?? artifact.title ?? '';
  const articleContent = artifact.content ?? '';

  // 1. 确定性优先——零 token、快、覆盖明显 claim。
  const deterministicClaims = extractDeterministicClaims(articleContent);

  // 2. LLM 兜底——仅在确定性结果稀疏/为空时调用（#194 D4 调和方案）。
  let llmClaims: ParsedClaim[] = [];
  if (deterministicClaims.length < SPARSE_THRESHOLD) {
    llmClaims = await extractLlmClaims(articleContent, targetQuestion).catch((err) => {
      // LLM 兜底失败不致命——确定性结果仍可用。记日志后继续。
      console.warn(
        `[parseClaims] LLM 兜底失败，回退到确定性结果（${deterministicClaims.length} 条）:`,
        err,
      );
      return [] as ParsedClaim[];
    });
  }

  // 3. 两段输出按 claimText 归一化去重合并（确定性优先，LLM 补差集）。
  const merged = mergeAndDedupeClaims(deterministicClaims, llmClaims);

  // 4. 来源映射（每条 claim 找 Evidence Pack 中的来源）。
  const evidence = await buildEvidencePack(artifact.project_id, targetQuestion);
  const parsedClaims: ParsedClaim[] = await Promise.all(
    merged.map(async (c) => {
      const sources = await mapClaimSources({
        claimText: c.claimText,
        evidencePack: evidence,
      }).catch(() => mapSourcesFallback(c.claimText, evidence));
      return {...c, sources};
    }),
  );

  // 5. 落盘（createClaims 同时写 article_claims + article_claim_sources）。
  createClaims(artifactId, artifact.project_id, parsedClaims);

  // 6. 重读——getClaimsWithSources 回读真实 sources（#194 bugfix：原来硬编码 []）。
  return getClaimsWithSources(artifactId).map((dbClaim) => ({
    claimText: dbClaim.claim_text,
    claimType: dbClaim.claim_type as ClaimType,
    riskLevel: dbClaim.risk_level as RiskLevel,
    sources: dbClaim.sources.map(mapDbSourceToParsed),
  }));
}

// ── 确定性路径（extractCandidateClaims → ParsedClaim）──────────────────────────

/**
 * 用确定性 extractor 抽 claim，启发式推断 claimType（按断言性质）+ riskLevel。
 *
 * claimType 推断规则（contentCategory → ClaimType）：
 *   - ranking / numeric-statistic / date / competitor-info / quote → 'fact'
 *     （这些都是可验证的客观陈述）
 *   - general-fact → 'fact'（兜底也是客观陈述）
 *   注：确定性 extractor 只保留含明确事实标记的句子，故 fact 是合理默认；
 *   opinion/inference 的细分留给 LLM 兜底路径。
 *
 * riskLevel 推断规则：
 *   - ranking / numeric-statistic → 'high'（数字/排名若证据不足风险高）
 *   - date / competitor-info / quote → 'medium'
 *   - general-fact → 'low'
 */
function extractDeterministicClaims(articleContent: string): ParsedClaim[] {
  const candidates = extractCandidateClaims(articleContent);
  return candidates.map((c) => ({
    claimText: c.text,
    claimType: deterministicClaimType(c.contentCategory),
    contentCategory: c.contentCategory,
    riskLevel: deterministicRiskLevel(c.contentCategory),
    sources: [],
  }));
}

function deterministicClaimType(contentCategory: ClaimContentType): ClaimType {
  // 确定性 extractor 产出的都是含明确事实标记的客观陈述——统一归 fact。
  // opinion/inference 的细分需要语义理解，留给 LLM 兜底路径。
  return 'fact';
}

function deterministicRiskLevel(contentCategory: ClaimContentType): RiskLevel {
  switch (contentCategory) {
    case 'ranking':
    case 'numeric-statistic':
      return 'high';
    case 'date':
    case 'competitor-info':
    case 'quote':
      return 'medium';
    case 'general-fact':
    default:
      return 'low';
  }
}

// ── LLM 兜底路径（chat() → ParsedClaim[]）─────────────────────────────────────

/**
 * LLM 兜底抽取——仅当确定性结果稀疏时调用。
 *
 * 失败（非法 JSON / schema 不匹配）时抛错，由调用方 catch 回退到确定性结果。
 * LLM 路径不产出 contentCategory（次要字段）——留给确定性路径或下游 geo-fact-checker。
 */
async function extractLlmClaims(
  articleContent: string,
  targetQuestion: string,
): Promise<ParsedClaim[]> {
  const userPrompt = `目标问题：${targetQuestion}

文章内容：
${articleContent}

请从以上文章中提取 Claim 列表，输出 JSON 数组：
[
  {"claimText": "...", "claimType": "fact|opinion|inference", "riskLevel": "low|medium|high"}
]`;

  const response = await chat(
    'claim_parsing',
    [
      {role: 'system', content: SYSTEM_PROMPT},
      {role: 'user', content: userPrompt},
    ],
    {responseFormat: 'json_object'},
  );

  const parsed = safeParseJson(response.content);
  if (!Array.isArray(parsed)) {
    throw new Error('Claim 抽取模型未返回 JSON 数组');
  }

  const validated = OutputSchema.parse(parsed);
  return validated.map((c) => ({
    claimText: c.claimText,
    claimType: c.claimType as ClaimType,
    riskLevel: c.riskLevel as RiskLevel,
    sources: [],
  }));
}

// ── 合并去重 ──────────────────────────────────────────────────────────────────

/**
 * 确定性 + LLM 两段 ParsedClaim[] 合并去重。
 *
 * 去重键：claimText 归一化（trim + 折叠空白 + 小写）后等价视为同一条。
 * 确定性结果优先保留（含 contentCategory），LLM 仅补差集（确定性未覆盖的）。
 */
function mergeAndDedupeClaims(
  deterministic: ParsedClaim[],
  llm: ParsedClaim[],
): ParsedClaim[] {
  const seen = new Set<string>();
  const merged: ParsedClaim[] = [];

  for (const claim of deterministic) {
    const key = normalizeClaimText(claim.claimText);
    if (key && !seen.has(key)) {
      seen.add(key);
      merged.push(claim);
    }
  }
  for (const claim of llm) {
    const key = normalizeClaimText(claim.claimText);
    if (key && !seen.has(key)) {
      seen.add(key);
      merged.push(claim);
    }
  }
  return merged;
}

function normalizeClaimText(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

// ── 来源映射 fallback + 工具函数 ───────────────────────────────────────────────

function mapDbSourceToParsed(dbSource: {
  source_type: string;
  source_id: string;
  source_quote: string | null;
  confidence: number | null;
}): MappedClaimSource {
  return {
    sourceType: dbSource.source_type as 'fact' | 'chunk',
    sourceId: Number(dbSource.source_id),
    sourceQuote: dbSource.source_quote ?? undefined,
    confidence: dbSource.confidence ?? undefined,
  };
}

function mapSourcesFallback(
  claimText: string,
  evidence: EvidencePack,
): ParsedClaim['sources'] {
  const tokens = tokenize(claimText);
  if (tokens.length === 0) return [];

  const scored: Array<{
    sourceType: 'fact' | 'chunk';
    sourceId: number;
    sourceQuote: string;
    score: number;
  }> = [];

  for (const fact of evidence.facts) {
    const text = `${fact.factKey} ${fact.factValue ?? ''}`;
    const score = overlapScore(text, tokens);
    if (score >= 0.2) {
      scored.push({
        sourceType: 'fact',
        sourceId: fact.factId,
        sourceQuote: text.slice(0, 200),
        score,
      });
    }
  }

  for (const chunk of evidence.chunks) {
    const text = `${chunk.entryTitle} ${chunk.chunkText}`;
    const score = overlapScore(text, tokens);
    if (score >= 0.2) {
      scored.push({
        sourceType: 'chunk',
        sourceId: chunk.chunkId,
        sourceQuote: chunk.chunkText.slice(0, 200),
        score,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, 3);

  return top.map((s) => ({
    sourceType: s.sourceType,
    sourceId: s.sourceId,
    sourceQuote: s.sourceQuote,
    confidence: Number(s.score.toFixed(2)),
  }));
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^一-龥a-z0-9]+/gi, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 0);
}

function overlapScore(text: string, tokens: string[]): number {
  if (tokens.length === 0) return 0;
  const normalized = text.toLowerCase();
  const hits = tokens.filter((t) => normalized.includes(t)).length;
  return hits / tokens.length;
}

function safeParseJson(text: string): unknown {
  const cleaned = text.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '');
  try {
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}
