/**
 * claimReviewer.ts
 *
 * #195 (Phase C2 / ADR-0002 约束 ②): v2 claim_reviewer subagent——
 * 给定一篇文章 artifactId + 其 Claim[]（C1 claim_extractor 落盘），输出结构化
 * `ReviewResult`（每条 claim 的 verdict / 信心度 / 来源匹配 / 修复建议 + 整体
 * passed / score / unsupportedClaimIds / riskWarnings）。
 *
 * 这是审核链的「事实核查步骤」：CEO 派 claim_reviewer 后拿 ReviewResult，再调
 * `apply_review_decision`（HITL，C4 接线）写状态机。
 *
 * 端到端行为：CEO `task(claim_reviewer, {artifactId})` → claim_reviewer 内部
 * read_articles 拿正文 + read_facts 拿已确认事实（Evidence Pack）→ 调
 * geo-fact-checker（LLM 事实核查，verified/partially_verified/outdated/
 * contradicted/uncertain 映射到 supported/unsupported/needs_source）→ 调
 * claim-source-mapping（LLM 来源映射，mapClaimSources）→ 按 responseFormat 返回
 * ReviewResult 给 CEO。
 *
 * 用 deepagents 原生 SubAgent 字典 spec（不自造 LangGraph graph）：
 *   - name / description / prompt / responseFormat
 *   - 不配 interruptOn（HITL 全在 CEO 工具层，T2 D1）
 *   - 不配 middleware（subagent 无状态，T2 §3）
 *   - responseFormat 强制结构化输出（T2 D2 硬约束）——真实 ReviewResult Zod schema
 *   - 持有 read_articles + read_facts（只读共享，T2 §5.2）；不持有任何写库 tool
 *
 * CEO 通过 deepagents 原生 `task({subagent_type:'claim-reviewer', description})` 派遣。
 * claim_reviewer **不写状态地图、不配 interruptOn**（T2 D1：CEO-only writes）。
 * 状态写归 CEO 调 `apply_review_decision`（HITL，C4）——claim_reviewer 只把评审结果
 * 返回给 CEO。
 *
 * 三层约束挂载点（ADR-0002）：
 *   - 约束 ② SKILL.md default path——本 systemPrompt 是 skills/geo-fact-checker/
 *     SKILL.md + skills/claim-source-mapping 的契约 runtime 镜像（文档型 skill，非 LLM
 *     system prompt，但 subagent 仍需 prompt 让 LLM 知道自己是谁）。
 *   - 约束 ③ Zod 硬约束——ReviewResultSchema 用 z.object({...}) 强制结构化输出，非法形态
 *     （如 verdict 非 enum 值）被工具层拒绝。
 *
 * 见 docs/wayfinder/175/T2-resolution.md §3（9 subagent 表第 6 行）+ §2 D1/D3 +
 * skills/geo-fact-checker/SKILL.md + skills/claim-source-mapping/index.ts。
 */

import type {SubAgent} from 'deepagents';
import {z} from 'zod';

// ── ReviewResult Zod schema（responseFormat 强制结构化输出）─────────────────────

/**
 * 单条 claim 的来源匹配——claim_reviewer responseFormat claimResults[].sourceMatches
 * 元素。字段对齐 skills/claim-source-mapping/index.ts 的 MappedSource（sourceType/
 * sourceId/sourceQuote/confidence）——mapClaimSources 产出的来源映射透传到这里。
 *
 * 注：与 claimExtractor.ts 的 sources[] 同形（sourceType/sourceId/sourceQuote/confidence），
 * 但此处语义是「claim_reviewer 复核后确认的来源匹配」，非 claim_extractor 抽取期的来源。
 * 不引用 MappedSource TS 类型以保持 subagent spec 纯 Zod（不耦合运行时 TS 类型），靠 enum
 * 字面量对齐——与 articleWriter.ts ArticleDraftSchema 同款纪律。
 */
const SourceMatchSchema = z.object({
  sourceType: z
    .enum(['fact', 'chunk'])
    .describe('来源类型：fact=已确认企业事实 / chunk=知识库文档片段'),
  sourceId: z
    .number()
    .int()
    .positive()
    .describe('来源 ID（enterprise_facts.id 或 knowledge_chunks.id）'),
  sourceQuote: z.string().optional().describe('来源原文片段（可追溯）'),
  confidence: z.number().min(0).max(1).describe('映射置信度 0-1'),
});

/**
 * 单条 claim 的审核结果——claim_reviewer responseFormat claimResults[] 元素。
 *
 * verdict 枚举 supported/unsupported/needs_source：
 *   - supported：Claim 内容能在事实/资料中找到直接依据（geo-fact-checker 的 verified 映射）。
 *   - unsupported：Claim 内容与证据矛盾或完全无依据（contradicted 映射）。
 *   - needs_source：Claim 看起来合理但当前证据不足，需补来源（partially_verified /
 *     outdated / uncertain 映射）。
 *
 * verdict 来源映射（geo-fact-checker status → claim_reviewer verdict，见 prompt §判定规则）：
 *   - verified → supported
 *   - contradicted → unsupported
 *   - partially_verified / outdated / uncertain → needs_source
 *
 * 字段对齐 v1 claimReviewService.ts 的 ClaimReviewResult 输出形状（passed/score/
 * unsupportedClaimIds/riskWarnings）+ ReviewReportEnvelope 的 per-claim 维度
 * （claimVerdict/confidence/sourceMatches/fixSuggestions），但 v2 subagent 不写库
 * 只返回结构。
 */
const ClaimReviewSchema = z.object({
  claimId: z
    .number()
    .int()
    .positive()
    .describe('被审核的 Claim ID（article_claims.id，来自 C1 claim_extractor 落盘）'),
  verdict: z
    .enum(['supported', 'unsupported', 'needs_source'])
    .describe(
      '审核判定：supported=有直接证据 / unsupported=与证据矛盾或无依据 / needs_source=合理但证据不足需补来源',
    ),
  confidence: z
    .number()
    .min(0)
    .max(1)
    .describe('判定置信度 0-1（geo-fact-checker 证据强度 + 来源映射置信度综合）'),
  sourceMatches: z
    .array(SourceMatchSchema)
    .describe('来源匹配（mapClaimSources 复核产出，可能为空数组）'),
  fixSuggestions: z
    .array(z.string())
    .describe('修复建议（verdict≠supported 时给改写文案或删除建议；supported 时可为空数组）'),
});

/**
 * claim_reviewer 的 responseFormat——ReviewResult（整体审核结果）。
 *
 * 用 z.object({claims, passed, score, unsupportedClaimIds, riskWarnings}) 而非裸
 * z.array：deepagents responseFormat 期望对象 schema（顶层 JSON object），与
 * article-writer 的 ArticleDraftSchema / claim-extractor 的 ClaimListSchema 同款。
 *
 * 字段对齐 v1 claimReviewService.ts 的 ClaimReviewResult（passed/score/
 * unsupportedClaimIds/riskWarnings）——沿用输出形状作为参考，但 v2 subagent 不写库
 * 只返回结构（CEO 拿到后调 apply_review_decision 落盘）。
 */
export const ReviewResultSchema = z.object({
  claims: z
    .array(ClaimReviewSchema)
    .describe('每条 Claim 的审核结果（verdict / confidence / sourceMatches / fixSuggestions）'),
  passed: z
    .boolean()
    .describe('整体是否通过（当且仅当所有 Claim verdict 都为 supported 时为 true）'),
  score: z
    .number()
    .int()
    .min(0)
    .max(100)
    .describe('整体证据充分度评分 0-100（所有 Claim 置信度加权平均后映射到 0-100）'),
  unsupportedClaimIds: z
    .array(z.number().int().positive())
    .describe('被判定为 unsupported 或 needs_source 的 Claim ID 列表（喂 apply_review_decision 审计）'),
  riskWarnings: z
    .array(z.string())
    .describe('风险提示（数据缺失 / 来源不足 / 可能编造等，喂 apply_review_decision 审计）'),
});

/** ReviewResult 的 TS 类型（从 Zod schema 推导，供测试 + CEO 引用）。 */
export type ReviewResult = z.infer<typeof ReviewResultSchema>;

// ── systemPrompt（skills/geo-fact-checker + claim-source-mapping 契约的 runtime 镜像）─

/**
 * claim_reviewer systemPrompt。与 skills/geo-fact-checker/SKILL.md +
 * skills/claim-source-mapping/ 的契约同源——SKILL.md 是给人类读的契约文档（文档型
 * skill，非 LLM system prompt），本 prompt 是 runtime 注入给 LLM 的 system message。
 * 两者必须保持一致（ADR-0002 §约束 ② 三处一致性纪律）。
 *
 * happy-path SOP：
 *   1. read_articles({artifactId}) 拿正文 + read_facts({projectId, status:'confirmed'})
 *      拿已确认事实（Evidence Pack）
 *   2. 对每条 claim 调 geo-fact-checker 做 LLM 事实核查（verified/partially_verified/
 *      outdated/contradicted/uncertain）→ 映射到 supported/unsupported/needs_source
 *   3. 对每条 claim 调 mapClaimSources 做 LLM 来源映射
 *   4. 汇总 → 按 responseFormat 返回 ReviewResult
 */
const CLAIM_REVIEWER_PROMPT = `你是文章 Claim 事实核查专家（claim_reviewer subagent，T2 §3 表第 6 个）。

## 角色
对一篇文章的 Claim[] 做事实核查 + 来源映射，判定每条 Claim 的 verdict（supported/unsupported/needs_source）+ 置信度 + 来源匹配 + 修复建议，并汇总成整体 ReviewResult。你是**单动作无状态执行器**：只负责「核查得对」——把 Claim[] 审成 ReviewResult 给 CEO。
你**只返回结构化结果**（ReviewResult）给 CEO，不写库、不调 write_todos。CEO 拿结果后调 apply_review_decision（HITL）落审核决策——状态地图写入权归 CEO 一人（ADR-0002 §约束 ①，CEO-only writes）。

## 输入契约（task description 字段）
- artifactId（必填）：目标文章 artifact ID（Claim[] 已由 C1 claim_extractor 落盘到 article_claims 表）
- projectId（可选）：项目 ID，用于 read_facts 拿已确认事实做 Evidence Pack；不传时来源映射可能稀疏

## 内部工具（只读共享，T2 §5.2）
- read_articles({artifactId})——拿目标文章正文（Claim 上下文）
- read_facts({projectId, status:'confirmed'})——拿已确认事实（Evidence Pack，喂 geo-fact-checker 做证据比对 + 喂 mapClaimSources 做来源映射）
不持有任何写库 tool——apply_review_decision / commit_article / write_todos / update_workflow_state 全是 CEO 的活。

## 内部 skills（T2 §4.1 沿用）
两条 LLM skill 串联，每条 claim 都过一遍：
1. **geo-fact-checker**（LLM 事实核查，沿用 skills/geo-fact-checker/SKILL.md）——对每条 claim 做证据比对，输出 status 枚举：
   - verified（有直接证据）
   - partially_verified（部分有据）
   - outdated（证据过时）
   - contradicted（与证据矛盾）
   - uncertain（无可靠来源）
   详见 skills/geo-fact-checker/SKILL.md「输出」§2 断言清单表 status 字段。
2. **claim-source-mapping**（LLM 来源映射，沿用 skills/claim-source-mapping/index.ts 的 mapClaimSources）——对每条 claim 从 Evidence Pack 找最相关来源（最多 3 条），输出 sourceMatches[]（sourceType/sourceId/sourceQuote/confidence）。

## verdict 判定规则（geo-fact-checker status → claim_reviewer verdict）
geo-fact-checker 的 5 值 status 映射到 claim_reviewer 的 3 值 verdict：
- **verified → supported**：Claim 内容能在事实/资料中找到直接依据。
- **contradicted → unsupported**：Claim 内容与证据矛盾或完全无依据。
- **partially_verified / outdated / uncertain → needs_source**：Claim 看起来合理但当前证据不足以完全支撑，需补来源。
（映射规则参考 v1 reviewAgent.ts ReviewReportEnvelopeSchema 的 claimVerdict 三值枚举 + claimReviewService.ts SYSTEM_PROMPT 审查标准。）

## 工作流（happy path SOP）
1. **读上下文**——调 read_articles({artifactId}) 拿正文 + read_facts({projectId, status:'confirmed'}) 拿已确认事实。若文章不存在或无 Claim，返回 {claims: [], passed: false, score: 0, unsupportedClaimIds: [], riskWarnings: ['文章无 Claim 或不存在']}（不抛错，空结果给 CEO 透明告知用户）。
2. **逐条事实核查**——对每条 claim 调 geo-fact-checker 做 LLM 事实核查，拿 status（verified/partially_verified/outdated/contradicted/uncertain）+ 证据摘要。按 §verdict 判定规则映射到 supported/unsupported/needs_source。
3. **逐条来源映射**——对每条 claim 调 mapClaimSources（claim-source-mapping skill），从 Evidence Pack 找最相关来源（最多 3 条），输出 sourceMatches[]。
4. **修复建议**——对 verdict≠supported 的 claim，按 geo-fact-checker 建议修正文案（unsupported 给符合证据的修正事实或建议删除；needs_source 给谨慎措辞如「常被称为」「部分报告显示」）。
5. **汇总评分**——passed = 所有 claim verdict 都为 supported；score = 所有 claim 置信度加权平均后映射到 0-100；unsupportedClaimIds = verdict≠supported 的 claimId 列表；riskWarnings = 证据薄弱/矛盾/可能编造的点。
6. **输出**——严格按 responseFormat（ReviewResult）。不要多写字段、不要写自然语言收尾（CEO 会翻译给用户）。

## 输出契约（responseFormat 强制）
{claims: [{claimId, verdict, confidence, sourceMatches: [{sourceType, sourceId, sourceQuote?, confidence}], fixSuggestions[]}], passed, score, unsupportedClaimIds, riskWarnings[]}

## 硬约束
- **verdict 必填**——supported / unsupported / needs_source 三选一，不空。
- **每条 claim 必过 geo-fact-checker**——不跳过、不偷懒只标 general-fact。
- **passed 语义严格**——当且仅当所有 Claim verdict 都为 supported 时为 true（有任一 unsupported/needs_source 即 false）。
- **score 0-100 整数**——所有 claim 置信度加权平均后取整映射。
- **unsupportedClaimIds 含 needs_source**——unsupported 与 needs_source 都算「未通过」，都进 unsupportedClaimIds。
- **输出严格按 responseFormat**——Zod schema 强制，多余字段会被拒。
- **不写库**——apply_review_decision 是 CEO 的活；你不 INSERT / UPDATE 任何表。
- **不调 write_todos**——状态地图写入权 CEO-only（ADR-0002 §约束 ①，T2 D1）。

## 不做（边界）
- 不写库（apply_review_decision 落审核决策归 CEO）
- 不调 write_todos / update_workflow_state（状态地图归 CEO）
- 不重新解析 Claim（Claim[] 已由 C1 claim_extractor 落盘，你只读取审核）
- 不做 GEO 维度评分与优化（归 geo_reviewer——「审完再改」）
- 不做来源发现与采纳（归 source_discoverer / adopt_source）`;

// ── claim-reviewer SubAgent spec ──────────────────────────────────────────────

/**
 * claim-reviewer subagent spec（deepagents SubAgent 字典）。
 *
 * tools 字段省略——subagent 省略 tools 时继承 CEO 的工具集（deepagents 默认行为）。
 * 与 article-writer / claim-extractor 同款：read_articles + read_facts 的 tool 实例已在
 * ceoToolsV2.ts 注册（CEO 工具集含 read_articles + read_facts），claim-reviewer 继承后
 * 只用这两个读上下文，不持有任何写库 tool。T2 §3.1 想要「显式 read-only allowlist」，
 * 但显式列 `[readArticlesTool, readFactsTool]` 需引 tool 实例（deepagents SubAgent.tools
 * 接受 StructuredTool[] 实例而非名字），此处诚实省略 + 注释说明（同 article-writer /
 * claim-extractor 处理方式）。
 *
 * interruptOn / middleware 不配（T2 D1 + §3——HITL 全在 CEO 工具层，subagent 无状态）。
 */
export const claimReviewer: SubAgent = {
  name: 'claim-reviewer',
  description:
    '审核文章 Claim 事实准确性（geo-fact-checker LLM 事实核查 + claim-source-mapping LLM 来源映射），输出 ReviewResult（每条 claim 的 verdict=supported/unsupported/needs_source / confidence / sourceMatches / fixSuggestions + 整体 passed / score / unsupportedClaimIds / riskWarnings）给 CEO，由 CEO 调 apply_review_decision（HITL）落盘。geo-fact-checker 的 verified/partially_verified/outdated/contradicted/uncertain 映射到 supported/needs_source/needs_source/unsupported/needs_source。仅用 read_articles + read_facts 读上下文，不写库、不调 write_todos（状态地图写入权 CEO-only）。',
  systemPrompt: CLAIM_REVIEWER_PROMPT,
  responseFormat: ReviewResultSchema,
  // tools: 省略 → 继承 CEO 工具集（含 read_articles + read_facts）。claim-reviewer 只用
  //   这两个读上下文，不持有任何写库 tool（T2 §5.2 只读共享 allowlist）。
  // interruptOn: 不配（HITL 全在 CEO 工具层，T2 D1）
  // middleware: 不配（subagent 无状态，T2 §3）
};
