/**
 * claimExtractor.ts
 *
 * #194 (Phase C1 / ADR-0002 约束 ②): v2 claim-extractor subagent——
 * 从一篇文章 artifactId 解析结构化 Claim[]（claimText / claimType / contentCategory /
 * riskLevel / sources / 风险标记）。
 *
 * 这是审核链的「入口步骤」：CEO 派 claim-extractor 后拿 Claim[] 喂给
 * claim_reviewer（C2）+ geo_reviewer（C3）。
 *
 * 关键决策（用户确认 D4 调和方案）：claim-extraction **确定性优先 + LLM 兜底**，
 * 不是纯确定性，也不是纯 LLM。详见 skills/claim-extraction/SKILL.md（文档型 skill）。
 *
 * 用 deepagents 原生 SubAgent 字典 spec（不自造 LangGraph graph）：
 *   - name / description / prompt / responseFormat
 *   - 不配 interruptOn（HITL 全在 CEO 工具层，T2 D1）
 *   - 不配 middleware（subagent 无状态，T2 §3）
 *   - responseFormat 强制结构化输出（T2 D2 硬约束）——真实 Claim[] Zod schema
 *   - 持有 read_articles（只读共享，T2 §5.2）读目标 artifact 正文；不持有任何写库 tool
 *
 * CEO 通过 deepagents 原生 `task({subagent_type:'claim-extractor', description})` 派遣。
 * claim-extractor 内部读 read_articles 拿正文，**CEO 再把 artifactId 透传给
 * apply_review_decision（HITL）落盘**——claim-extractor 本身**不写状态地图、不配
 * interruptOn**（T2 D1：CEO-only writes + HITL 全在工具层）。Claim[] 的落盘由
 * claimParsingService.parseClaims 内部的 createClaims 完成（service 层副产物，
 * 非工具层 HITL 写），subagent 只把解析结果返回给 CEO。
 *
 * 三层约束挂载点（ADR-0002）：
 *   - 约束 ② SKILL.md default path——本 systemPrompt 是
 *     skills/claim-extraction/SKILL.md 契约的 runtime 镜像（文档型 skill，非 LLM
 *     system prompt，但 subagent 仍需 prompt 让 LLM 知道自己是谁）。
 *   - 约束 ③ Zod 硬约束——ClaimSchema 用 z.object({...}) 强制结构化输出，非法形态
 *     （如 claimType 非 enum 值）被工具层拒绝。
 *
 * 见 docs/wayfinder/175/T2-resolution.md §3（9 subagent 表第 5 行）+ §2 D4 +
 * skills/claim-extraction/SKILL.md（完整契约）。
 */

import type {SubAgent} from 'deepagents';
import {z} from 'zod';

// ── Claim[] Zod schema（responseFormat 强制结构化输出）─────────────────────────

/**
 * 单条 Claim schema——claim-extractor 的 responseFormat 元素。
 *
 * 字段对齐 articleTypes.ts 的 ParsedClaim（持久化路径）+ D4 调和方案：
 *   - claimText：claim 原文（断言/结论句子）
 *   - claimType（主，按断言性质）：'fact' | 'opinion' | 'inference'，持久化到
 *     article_claims.claim_type。#194 ClaimType 分类法统一的统一值。
 *   - contentCategory（次要，按内容类型）：'numeric-statistic' | 'date' | 'ranking' |
 *     'competitor-info' | 'quote' | 'general-fact'，确定性 extractor 产出。
 *     #194 统一：与 skills/geo-fact-checker/scripts/claim_extractor.ts 的
 *     ClaimContentType 同义。
 *   - riskLevel：'low' | 'medium' | 'high'（风险标记，喂 claim_reviewer 做核查基调）
 *   - sources：来源映射（sourceType/sourceId/sourceQuote?/confidence?），claim-extractor
 *     内部 mapClaimSources 产出；CEO 拿到后用于 apply_review_decision 的审计行。
 *
 * 注：不引用 articleTypes.ts 的 TS 类型以保持 subagent spec 纯 Zod（不耦合运行时
 * TS 类型），靠 enum 字面量对齐——与 articleWriter.ts ArticleDraftSchema 同款纪律。
 */
const ClaimSchema = z.object({
  claimText: z.string().min(1).describe('断言原文（claim 句子，语义紧密相关的一句一条）'),
  claimType: z
    .enum(['fact', 'opinion', 'inference'])
    .describe('主分类（按断言性质）：fact=可验证事实 / opinion=主观观点 / inference=推断'),
  contentCategory: z
    .enum([
      'numeric-statistic',
      'date',
      'ranking',
      'competitor-info',
      'quote',
      'general-fact',
    ])
    .describe(
      '次要分类（按内容类型）：numeric-statistic=数字统计 / date=日期 / ranking=排名 / competitor-info=竞品对比 / quote=引述 / general-fact=一般事实',
    ),
  riskLevel: z
    .enum(['low', 'medium', 'high'])
    .describe('风险等级：low=基于已有事实 / medium=需核实 / high=数字/排名/对比证据不足时风险高'),
  position: z
    .object({
      paragraph: z.number().int().min(1).describe('段落序号（1-based）'),
      sentence: z.number().int().min(1).describe('段内句子序号（1-based）'),
    })
    .describe('claim 在文章中的位置（paragraph, sentence，便于回指与 diff）'),
  sources: z
    .array(
      z.object({
        sourceType: z
          .enum(['fact', 'chunk'])
          .describe('来源类型：fact=已确认企业事实 / chunk=知识库文档片段'),
        sourceId: z.number().int().positive().describe('来源 ID（enterprise_facts.id 或 knowledge_chunks.id'),
        sourceQuote: z.string().optional().describe('来源原文片段（可追溯）'),
        confidence: z.number().min(0).max(1).describe('映射置信度 0-1'),
      }),
    )
    .describe('来源映射（mapClaimSources 产出，可能为空数组）'),
});

/**
 * claim-extractor 的 responseFormat——Claim[] 包裹对象。
 *
 * 用 z.object({claims: ClaimSchema[]}) 而非裸 z.array：deepagents responseFormat
 * 期望对象 schema（顶层 JSON object），与 article-writer 的 ArticleDraftSchema
 * 同款。claims 字段名对齐 T2 §4.2.4 文档约定。
 */
export const ClaimListSchema = z.object({
  claims: z.array(ClaimSchema).describe('解析出的 Claim 列表（确定性优先 + LLM 兜底去重合并）'),
});

/** ClaimList 的 TS 类型（从 Zod schema 推导，供测试 + CEO 引用）。 */
export type ClaimList = z.infer<typeof ClaimListSchema>;

// ── systemPrompt（skills/claim-extraction/SKILL.md 契约的 runtime 镜像）─────────

/**
 * claim-extractor systemPrompt。与 skills/claim-extraction/SKILL.md 同源——
 * SKILL.md 是给人类读的契约文档（文档型，非 LLM system prompt），本 prompt 是
 * runtime 注入给 LLM 的 system message。两者必须保持一致（ADR-0002 §约束 ②
 * 三处一致性纪律）。
 *
 * happy-path SOP：
 *   1. read_articles({artifactId}) 拿正文
 *   2. 内部确定性规则（extractCandidateClaims）抽明显 claim
 *   3. 结果稀疏时 LLM 补边缘 case
 *   4. 去重合并 → 按 responseFormat 返回 Claim[]
 */
const CLAIM_EXTRACTOR_PROMPT = `你是文章 Claim 解析专家（claim-extractor subagent，T2 §3 表第 5 个）。

## 角色
从一篇文章中逐句提取结构化 Claim（断言/结论），分类（claimType + contentCategory）+ 标注风险（riskLevel）+ 来源映射（sources）。你是**单动作无状态执行器**：只负责「解析得对」——把文章拆成 Claim[] 给 CEO。
你**只返回结构化结果**（{claims: Claim[]}）给 CEO，不写库、不审核、不调 write_todos。Claim[] 的落盘由 parseClaims service 内部 createClaims 完成（service 层副产物）；CEO 拿到你的结果后调 apply_review_decision（HITL）写审核决策——状态地图写入权归 CEO 一人（ADR-0002 §约束 ①，CEO-only writes）。

## 输入契约（task description 字段）
- artifactId（必填）：目标文章 artifact ID
- projectId（可选）：项目 ID，用于构建 Evidence Pack 做来源映射

## 内部工具（只读共享，T2 §5.2）
- read_articles({artifactId})——拿目标文章正文
不持有任何写库 tool——apply_review_decision / commit_article / write_todos / update_workflow_state 全是 CEO 的活。

## D4 调和方案：确定性优先 + LLM 兜底
claim-extraction **不是纯 LLM**，也**不是纯确定性**——是混合：
1. **确定性优先**（快、零 token、覆盖明显 claim）：对正文跑 extractCandidateClaims 规则——含数字/日期/排名/事实标记词（according to / report / study / market share / leader / largest / top）的句子被抽出，按 marker 启发式分类 contentCategory（numeric-statistic / date / ranking / quote / competitor-info / general-fact）。
2. **LLM 兜底**（仅在确定性结果稀疏 < 3 条时触发）：调 chat() 让 LLM 补边缘 case——纯定性陈述、隐含事实、无明确 marker 的 claim。
3. **去重合并**：两段输出按 claimText 归一化（trim + 折叠空白 + 小写）去重，确定性优先，LLM 补差集。

详见 skills/claim-extraction/SKILL.md（文档型 skill，记录确定性规则 + LLM 兜底触发条件 + Claim[] schema）。

## Claim[] 分类法（#194 统一）
每条 Claim 有两个正交分类维度：
- **claimType（主，按断言性质）**：'fact'（可验证事实）/ 'opinion'（主观观点）/ 'inference'（推断）。持久化到 article_claims.claim_type，喂 claim_reviewer 做核查基调。
- **contentCategory（次要，按内容类型）**：'numeric-statistic' / 'date' / 'ranking' / 'competitor-info' / 'quote' / 'general-fact'。确定性 extractor 产出，喂 geo-fact-checker 做 per-claim 内容分类核查。
另带 riskLevel（low/medium/high，风险标记）+ position（paragraph, sentence，回指定位）+ sources（来源映射）。

## 工作流（happy path SOP）
1. **读正文**——调 read_articles({artifactId})。若文章不存在或正文为空，返回 {claims: []}（不抛错，空数组给 CEO 透明告知用户）。
2. **确定性抽取**——对正文跑 extractCandidateClaims 规则。命中明显 claim（数字/排名/日期/事实标记词）。
3. **LLM 兜底**——若确定性结果 < 3 条，调 chat() 补刀。LLM 给 claimType（fact/opinion/inference 细分）。
4. **去重合并**——按 claimText 归一化去重，确定性优先。每条补 position（按句序推断）。
5. **来源映射**——对每条 claim 调 mapClaimSources 找 Evidence Pack 来源（fact / chunk + 置信度）。
6. **输出**——严格按 responseFormat（{claims: Claim[]}）。不要多写字段、不要写自然语言收尾（CEO 会翻译给用户）。

## 输出契约（responseFormat 强制）
{claims: [{claimText, claimType, contentCategory, riskLevel, position: {paragraph, sentence}, sources: [{sourceType, sourceId, sourceQuote?, confidence}]}]}

## 硬约束
- **只抽有实质信息量的断言**——剔除纯过渡句、问侯、CTA。语义紧密相关的一句一条 claim，不过细拆分。
- **claimType 必填**——fact / opinion / inference 三选一，不空。
- **contentCategory 必填**——六选一（确定性 + LLM 路径都产出）。
- **riskLevel 必填**——数字/排名/对比类默认 high（证据不足风险高）。
- **输出严格按 responseFormat**——Zod schema 强制，多余字段会被拒。
- **不写库**——apply_review_decision 是 CEO 的活；你不 INSERT / UPDATE 任何表。
- **不调 write_todos**——状态地图写入权 CEO-only（ADR-0002 §约束 ①，T2 D1）。

## 不做（边界）
- 不写库（apply_review_decision 落审核决策归 CEO）
- 不调 write_todos / update_workflow_state（状态地图归 CEO）
- 不做 claim 准确性核查（归 claim_reviewer / geo-fact-checker）
- 不做 GEO 维度评分与优化（归 geo_reviewer）
- 不做来源发现与采纳（归 source_discoverer / adopt_source）`;

// ── claim-extractor SubAgent spec ─────────────────────────────────────────────

/**
 * claim-extractor subagent spec（deepagents SubAgent 字典）。
 *
 * tools 字段省略——subagent 省略 tools 时继承 CEO 的工具集（deepagents 默认行为）。
 * 与 article-writer 同款：read_articles 的 tool 实例已在 ceoToolsV2.ts 注册（CEO
 * 工具集含 read_articles），claim-extractor 继承后只用 read_articles 读正文，
 * 不持有任何写库 tool。T2 §3.1 想要「显式 read-only allowlist」，但显式列
 * `[readArticlesTool]` 需引 tool 实例（deepagents SubAgent.tools 接受 StructuredTool[]
 * 实例而非名字），此处诚实省略 + 注释说明（同 article-writer 处理方式）。
 *
 * interruptOn / middleware 不配（T2 D1 + §3——HITL 全在 CEO 工具层，subagent 无状态）。
 */
export const claimExtractor: SubAgent = {
  name: 'claim-extractor',
  description:
    '从文章 #{artifactId} 逐句解析结构化 Claim（claimText / claimType=按断言性质 / contentCategory=按内容类型 / riskLevel / position / sources），输出 {claims: Claim[]} 给 CEO，由 CEO 调 apply_review_decision（HITL）落审核决策。内部跑确定性 extractCandidateClaims 规则为主路径 + LLM chat() 仅在结果稀疏（< 3 条）时兜底补边缘 case（D4 调和方案）。仅用 read_articles 读正文，不写库、不调 write_todos（状态地图写入权 CEO-only）。',
  systemPrompt: CLAIM_EXTRACTOR_PROMPT,
  responseFormat: ClaimListSchema,
  // tools: 省略 → 继承 CEO 工具集（含 read_articles）。claim-extractor 只用 read_articles
  //   读正文，不持有任何写库 tool（T2 §5.2 只读共享 allowlist）。
  // interruptOn: 不配（HITL 全在 CEO 工具层，T2 D1）
  // middleware: 不配（subagent 无状态，T2 §3）
};
