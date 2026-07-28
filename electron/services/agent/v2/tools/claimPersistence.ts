/**
 * claimPersistence.ts
 *
 * #199 (Phase C 补丁 / ADR-0002 约束 ① CEO-only writes): v2 CEO 审核链断点修复——
 * claim 落盘两个 CEO 工具 persist_claims（写，⚡HITL）+ read_claims（读）。
 *
 * ## 根因（票 #199）
 * v2 审核链端到端断点：claim_extractor（SubAgent）把 Claim[] 文本返回给 CEO，
 * **没有工具把它落盘到 article_claims** → claim_reviewer 的 read_facts/read_articles
 * 都不读 claims，其 claimId（声称来自 article_claims.id）无数据来源，审核链第二步
 * 起断档。原设计（T2-resolution.md §2 D4）设想「claim_extractor 内部调 parseClaims
 * TS 函数」在 v2 deepagents SubAgent 架构下不可达——SubAgent 是纯声明式 spec
 * （name/description/systemPrompt/responseFormat），无函数体。正解（ADR-0002 §约束 ①
 * CEO-only-writes）：落盘是 CEO 工具的活。本文件加 persist_claims 让 CEO 在
 * claim_extractor 返回 Claim[] 后显式落盘，read_claims 让 claim_reviewer 共享读回。
 *
 * ## Pure-seam 模式（严格仿 commitArticle.ts）
 *   - Zod schema 不导出（仅 tool() wrapper 内部用）
 *   - Result interface 导出（PersistClaimsResult / ReadClaimsResult）
 *   - executeXxx(args, dbOverride?) pure fn 导出（供测试直接调）
 *   - tool() wrapper 导出（persistClaimsTool / readClaimsTool）
 *   - Args type 手写导出（不用 z.infer）
 *
 * ## 写库语义（persist_claims，先删后插 idempotent）
 *   1. getArtifactById(artifactId) 拿 projectId（不存在抛错）
 *   2. DELETE FROM article_claims WHERE artifact_id=?（ON DELETE CASCADE 自动清
 *      article_claim_sources——见 012_mvp_article_schema 迁移）。保证 idempotent：
 *      同一 artifact 重复 persist 不产生重复行。
 *   3. 调 createClaims(artifactId, projectId, ParsedClaim[])（articleRepository.ts:128，
 *      事务内写 article_claims + article_claim_sources）。ClaimInputSchema 是 ParsedClaim
 *      的子集（去掉 position + contentCategory——article_claims 无对应列）。
 *
 * 一次审核产 2 次 HITL（persist_claims + apply_review_decision）是正确的——落 claim
 * 是写库动作，按 ADR-0002 §约束 ① 该 HITL。
 */

import {tool} from '@langchain/core/tools';
import {z} from 'zod';
import {getDb} from '../../../../db/connection.ts';
import {
  createClaims,
  getArtifactById,
  getClaimsWithSources,
} from '../../../article/articleRepository.ts';
import type {ParsedClaim} from '../../../article/articleTypes.ts';

// ── 间接引用（测试 seam）─────────────────────────────────────────────────────
//
// createClaims / getArtifactById / getClaimsWithSources 内部各自调 getDb()，不收
// dbOverride（articleRepository.ts 无 dbOverride 参数——先读确认）。测试需 mock 这三
// 个 repo 函数时，通过 `__setClaimPersistenceRepos` 替换本模块的间接引用，对齐
// ceoPromptCache.ts 的 `__setCeoAgentMdReader` 既有 `__set` 命名惯例。

/** repo 间接引用集合——默认指向真实 articleRepository 导出。 */
let repos = {
  getArtifactById,
  createClaims,
  getClaimsWithSources,
};

/**
 * 【仅测试用】替换本模块持有的 repo 间接引用。
 *
 * 调用后请记得在 afterEach 调 `__resetClaimPersistenceRepos` 恢复默认。
 * 命名前缀 `__` 对齐项目惯例（ceoPromptCache.ts 的 __setCeoAgentMdReader）。
 */
export function __setClaimPersistenceRepos(override: {
  getArtifactById?: typeof getArtifactById;
  createClaims?: typeof createClaims;
  getClaimsWithSources?: typeof getClaimsWithSources;
}): void {
  repos = {...repos, ...override};
}

/** 【仅测试用】恢复默认 repo 间接引用。 */
export function __resetClaimPersistenceRepos(): void {
  repos = {getArtifactById, createClaims, getClaimsWithSources};
}

// ── Zod schema（不导出）──────────────────────────────────────────────────────

/**
 * Claim 来源 schema——对齐 ParsedClaim['sources']（MappedClaimSource）。
 *
 * 重复定义而非 import articleTypes：tool schema 需独立可序列化的 Zod 对象
 * （langchain tool 把 schema 展开成 JSON schema 给 LLM）。与 commitArticle.ts 的
 * RankingEntryInputSchema 同款——tool schema 与 SubAgent responseFormat schema 分离。
 */
const ClaimSourceInputSchema = z.object({
  sourceType: z
    .enum(['fact', 'chunk'])
    .describe('来源类型：fact=已确认事实（enterprise_facts.id）/ chunk=知识库片段'),
  sourceId: z
    .number()
    .int()
    .positive()
    .describe('来源 ID（fact 时是 enterprise_facts.id；chunk 时是知识库片段 id）'),
  sourceQuote: z
    .string()
    .optional()
    .describe('来源原文片段（可选，用于审核时定位）'),
  confidence: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe('来源匹配置信度（0-1，可选）'),
});

/**
 * Claim schema——对齐 ParsedClaim 但去掉 position + contentCategory（article_claims 无对应列）。
 *
 * - claimText / claimType / riskLevel / sources 落盘到 article_claims +
 *   article_claim_sources（createClaims 内部事务）。
 * - position 不存在于 ParsedClaim（claim 落盘无排序概念，article_claims 无 position 列）。
 * - contentCategory 是 ParsedClaim 的次要字段（按内容类型），确定性 extractor 产出，
 *   仅存内存不入库（见 articleTypes.ts:95 注释）——.describe() 注明「落盘时不存」。
 */
const ClaimInputSchema = z.object({
  claimText: z.string().min(1).describe('claim 文本（断言陈述）'),
  claimType: z
    .enum(['fact', 'opinion', 'inference'])
    .describe('claim 主分类（按断言性质）：fact=事实 / opinion=观点 / inference=推断'),
  riskLevel: z
    .enum(['low', 'medium', 'high'])
    .describe('风险等级：low / medium / high'),
  sources: z
    .array(ClaimSourceInputSchema)
    .describe('claim 的来源列表（fact / chunk），用于审核时回溯原文'),
});

const persistClaimsSchema = z.object({
  artifactId: z.number().int().positive().describe('文章 artifact ID'),
  claims: z.array(ClaimInputSchema).describe('claim_extractor 产出的 Claim 列表'),
});

const readClaimsSchema = z.object({
  artifactId: z.number().int().positive().describe('文章 artifact ID'),
});

// ── persist_claims 工具实现 ───────────────────────────────────────────────────

/** persist_claims 返回值形态（JSON.stringify 后回传给 LLM）。 */
export interface PersistClaimsResult {
  artifactId: number;
  projectId: number;
  claimCount: number;
  sourceCount: number;
}

/**
 * persist_claims 核心逻辑（纯函数，可注入 db——供测试直接调，绕过 getDb 单例）。
 *
 * 写库语义（先删后插 idempotent）：
 *   1. getArtifactById(artifactId) 拿 projectId（不存在抛错）
 *   2. DELETE FROM article_claims WHERE artifact_id=?（CASCADE 清 sources）
 *   3. createClaims(artifactId, projectId, claims)（事务内 INSERT claims + sources）
 *
 * @param dbOverride 可选 db 注入（测试用——控制 DELETE SQL）
 */
export function executePersistClaims(
  args: {artifactId: number; claims: PersistClaimsArgs['claims']},
  dbOverride?: ReturnType<typeof getDb>,
): PersistClaimsResult {
  const db = dbOverride ?? getDb();
  const {artifactId, claims} = args;

  // 1. 拿 projectId（artifact 不存在则抛错）。
  //    走间接引用 repos.getArtifactById（测试可 mock）——它内部调 getDb()，
  //    故不依赖 dbOverride；DELETE SQL 才用 dbOverride。
  const artifact = repos.getArtifactById(artifactId);
  if (!artifact) {
    throw new Error(
      `persist_claims: artifact ${artifactId} 不存在，无法落盘 claim`,
    );
  }
  const projectId = artifact.project_id;

  // 2. 先删后插（idempotent）。
  //    ON DELETE CASCADE 自动清 article_claim_sources（012_mvp_article_schema 迁移），
  //    故只 DELETE article_claims。createClaims 不去重，不包 delete 会产生重复行。
  db.prepare('DELETE FROM article_claims WHERE artifact_id = ?').run(artifactId);

  // 3. 落盘 claims + sources（createClaims 内部事务）。
  //    ClaimInputSchema 是 ParsedClaim 的子集（无 position/contentCategory），
  //    类型窄转 ParsedClaim[]——createClaims 只读 claimText/claimType/riskLevel/sources。
  repos.createClaims(artifactId, projectId, claims as ParsedClaim[]);

  // 4. 统计 sourceCount（sum claims[].sources.length）。
  const sourceCount = claims.reduce((sum, c) => sum + c.sources.length, 0);

  return {
    artifactId,
    projectId,
    claimCount: claims.length,
    sourceCount,
  };
}

/**
 * persist_claims ⚡HITL——把 claim_extractor 产出的 Claim[] 落盘到 article_claims。
 *
 * interruptOn 配置（见 ceoAgentV2.ts HITL_MAP）：
 *   - allowedDecisions: ['approve', 'reject']
 *   - 落 claim 是写库动作，按 ADR-0002 §约束 ① 与 commit_article 同级 HITL
 *
 * 写库语义：先 DELETE FROM article_claims WHERE artifact_id=? 后 createClaims（先删后插
 * idempotent——同一 artifact 重复 persist 不产生重复行）。ClaimInputSchema 去掉 position
 * + contentCategory（article_claims 无对应列，落盘时不存）。落盘后 claim_reviewer 用
 * read_claims 读回，拿 article_claims.id 喂 ReviewResult.claims[].claimId。
 *
 * 返回：JSON.stringify(PersistClaimsResult)（artifactId / projectId / claimCount /
 * sourceCount，CEO 用它写 todos 或回答用户）。
 */
export const persistClaimsTool = tool(
  (args) => {
    const result = executePersistClaims({
      artifactId: args.artifactId,
      claims: args.claims as PersistClaimsArgs['claims'],
    });
    return JSON.stringify(result, null, 2);
  },
  {
    name: 'persist_claims',
    description:
      '⚡需用户审批 把 claim_extractor 产出的 Claim[] 落盘到 article_claims（写库，HITL）。先 DELETE FROM article_claims WHERE artifact_id=? 后 createClaims（先删后插 idempotent——重复调不产生重复行）。ClaimInput 只存 claimText/claimType/riskLevel/sources，position + contentCategory 不存（article_claims 无对应列）。落盘后 claim_reviewer 用 read_claims 读回，拿 article_claims.id 喂 ReviewResult.claims[].claimId。一次审核产 2 次 HITL（本工具 + apply_review_decision）。',
    schema: persistClaimsSchema,
  },
);

/** 导出类型供测试 + HITL_MAP 引用（手写，不用 z.infer）。 */
export type PersistClaimsArgs = {
  artifactId: number;
  claims: Array<{
    claimText: string;
    claimType: 'fact' | 'opinion' | 'inference';
    riskLevel: 'low' | 'medium' | 'high';
    sources: Array<{
      sourceType: 'fact' | 'chunk';
      sourceId: number;
      sourceQuote?: string;
      confidence?: number;
    }>;
  }>;
};

// ── read_claims 工具实现 ──────────────────────────────────────────────────────

/** read_claims 单条 claim 形态（camelCase，从 DB snake_case 映射）。 */
export interface ReadClaimItem {
  id: number;
  claimText: string;
  claimType: string;
  riskLevel: string;
  reviewStatus: string;
  sources: Array<{
    sourceType: string;
    sourceId: number;
    sourceQuote?: string;
    confidence?: number;
  }>;
}

/** read_claims 返回值形态（JSON.stringify 后回传给 LLM）。 */
export interface ReadClaimsResult {
  artifactId: number;
  claims: ReadClaimItem[];
}

/**
 * read_claims 核心逻辑（纯函数，可注入 db——保留 dbOverride seam 与 persist 对称，
 * 虽然 getClaimsWithSources 内部调 getDb() 不收 dbOverride，但未来若 repo 加 dbOverride
 * 可平滑接通；当前 dbOverride 仅作 API 对称，read 路径走间接引用 repos）。
 *
 * 映射思路参考 claimParsingService.ts:282-294 mapDbSourceToParsed：把 snake_case DB 行
 * 映射成 camelCase。sourceId 是 DB 的 source_id（TEXT 列），Number() 转 number。
 */
export function executeReadClaims(
  args: {artifactId: number},
  _dbOverride?: ReturnType<typeof getDb>,
): ReadClaimsResult {
  const {artifactId} = args;
  // 走间接引用 repos.getClaimsWithSources（测试可 mock）。
  const rows = repos.getClaimsWithSources(artifactId);
  const claims: ReadClaimItem[] = rows.map((row) => ({
    id: row.id,
    claimText: row.claim_text,
    claimType: row.claim_type,
    riskLevel: row.risk_level,
    reviewStatus: row.review_status,
    sources: row.sources.map((s) => ({
      sourceType: s.source_type,
      sourceId: Number(s.source_id),
      sourceQuote: s.source_quote ?? undefined,
      confidence: s.confidence ?? undefined,
    })),
  }));
  return {artifactId, claims};
}

/**
 * read_claims——按 artifactId 读回 persist_claims 落盘的 Claim[]。
 *
 * claim_reviewer 共享调用——按 artifactId 读回 persist_claims 落盘的 Claim[]，
 * 拿 article_claims.id 喂 ReviewResult.claims[].claimId（让 claim_reviewer 的 verdict
 * 能关联到真实 DB 行）。纯读不写，不进 HITL_MAP。
 *
 * 返回：JSON.stringify(ReadClaimsResult)（camelCase 形态，含每条 claim 的 id + sources）。
 */
export const readClaimsTool = tool(
  (args) => {
    const result = executeReadClaims({artifactId: args.artifactId});
    return JSON.stringify(result, null, 2);
  },
  {
    name: 'read_claims',
    description:
      'claim_reviewer 共享调用——按 artifactId 读回 persist_claims 落盘的 Claim[]，拿 article_claims.id 喂 ReviewResult.claims[].claimId。返回 camelCase 形态（每条 claim 含 id/claimText/claimType/riskLevel/reviewStatus/sources）。纯读不写，不触发 HITL。',
    schema: readClaimsSchema,
  },
);

/** 导出类型供测试引用（手写，不用 z.infer）。 */
export type ReadClaimsArgs = {
  artifactId: number;
};
