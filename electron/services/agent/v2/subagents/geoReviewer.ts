/**
 * geoReviewer.ts
 *
 * #196 (Phase C3 / ADR-0002 约束 ②): v2 geo_reviewer subagent——
 * 给定一篇文章 artifactId，做 GEO 维度审核 + **条件性优化**（T2 D3 新行为，v1 没有），
 * 输出结构化 `GeoReviewResult`（GEO 评分 0-100 + 8 维分维度评分 + 建议 + 条件性优化后的
 * 改写内容 + 触发的 optimizer 清单 + 风险）。
 *
 * 这是审核链的「GEO 就绪度评估 + 审完再改」步骤：CEO 派 geo_reviewer 后拿 GeoReviewResult，
 * 再调 `apply_review_decision`（HITL，C4 接线，stage='geo'）写状态机。
 *
 * 端到端行为：CEO `task(geo_reviewer, {artifactId})` → geo_reviewer 内部 read_articles 拿正文
 * → 8 维 GEO 评分（directAnswer/entityRich/structuredFormat/factDense/faqFormatted/
 * definitionClarity/authoritativeVoice/scannable，沿用 skills/geo-content-optimizer 框架，
 * 每维 0-10，汇总 0-100）→ **仅当某维度弱（分数低于阈值）才条件性触发对应 optimizer**
 * 产出改写内容（不是无条件全跑 4 个）→ 按 responseFormat 返回 GeoReviewResult 给 CEO。
 *
 * **关键设计（T2 D3 拆分）**：4 个 GEO optimizer skill 从 v1 content-agent 拆出归
 * geo_reviewer 内部 skill——它们是「审完再改」（审核后条件性优化），与 article_writer 内部的
 * citation/structured-writer（生成期「写得对」）职责不同。
 *
 * 用 deepagents 原生 SubAgent 字典 spec（不自造 LangGraph graph）：
 *   - name / description / prompt / responseFormat
 *   - 不配 interruptOn（HITL 全在 CEO 工具层，T2 D1）
 *   - 不配 middleware（subagent 无状态，T2 §3）
 *   - responseFormat 强制结构化输出（T2 D2 硬约束）——真实 GeoReviewResult Zod schema
 *   - 持有 read_articles（只读共享，T2 §5.2）；不持有任何写库 tool
 *
 * CEO 通过 deepagents 原生 `task({subagent_type:'geo-reviewer', description})` 派遣。
 * geo_reviewer **不写状态地图、不配 interruptOn**（T2 D1：CEO-only writes）。
 * 状态写归 CEO 调 `apply_review_decision`（HITL，C4）——geo_reviewer 只把 GEO 评审结果
 * 返回给 CEO。
 *
 * 三层约束挂载点（ADR-0002）：
 *   - 约束 ② SKILL.md default path——本 systemPrompt 是 skills/geo-content-optimizer/
 *     geo-sentiment-optimizer / geo-multilingual-optimizer / geo-local-optimizer 的契约
 *     runtime 镜像（文档型 skill，非 LLM system prompt，但 subagent 仍需 prompt 让 LLM
 *     知道自己是谁）。
 *   - 约束 ③ Zod 硬约束——GeoReviewResultSchema 用 z.object({...}) 强制结构化输出，非法形态
 *     （如 dimensionScores 缺某维 / optimizerId 非 enum 值）被工具层拒绝。
 *
 * 见 docs/wayfinder/175/T2-resolution.md §2 D3 + §3（9 subagent 表第 7 行）+ §4.1 +
 * skills/geo-content-optimizer/SKILL.md（8 维评分框架）。
 */

import type {SubAgent} from 'deepagents';
import {z} from 'zod';

// ── GeoReviewResult Zod schema（responseFormat 强制结构化输出）─────────────────

/**
 * GEO 评分的 8 个维度——对齐 skills/geo-content-optimizer/SKILL.md「GEO 引用框架（评分维度）」
 * 8 个信号（审计器按这 8 维各打 0–10 分）。字段对齐 geo-content-optimizer 的 GeoAnalysisReport
 * 的 dimensionScores 字段名（directAnswer/entityRich/structuredFormat/factDense/faqFormatted/
 * definitionClarity/authoritativeVoice/scannable）。
 *
 * 8 维含义（SKILL.md「GEO 引用框架」表）：
 *   - directAnswer：直接回答优先（前 2 句给出明确答案）
 *   - entityRich：实体丰富（品牌、产品、主题显式命名）
 *   - structuredFormat：结构化格式（H2/H3 标题、列表、表格）
 *   - factDense：事实密度（数字、日期、带 sources 的统计）
 *   - faqFormatted：FAQ 格式（显式 Q&A 块，至少 2-3 个）
 *   - definitionClarity：定义清晰（关键术语一句话定义）
 *   - authoritativeVoice：权威语气（陈述句，不用模糊措辞）
 *   - scannable：可扫读（列表、表格、加粗、短段落）
 */
const GEO_DIMENSIONS = [
  'directAnswer',
  'entityRich',
  'structuredFormat',
  'factDense',
  'faqFormatted',
  'definitionClarity',
  'authoritativeVoice',
  'scannable',
] as const;

/**
 * 8 维分维度评分对象——geo_reviewer responseFormat dimensionScores。
 *
 * 每维 0-10（对齐 geo-content-optimizer 的 GeoAnalysisReport.dimensionScores，每维 0-10
 * 而非 0-100；整体 score 0-100 由 8 维加权汇总后映射）。用 z.object 显式列 8 个 key 而非
 * z.record——让 Zod 强制 8 维都必填（缺任一维被工具层拒绝），与 SKILL.md 框架严格对齐。
 */
const DimensionScoresSchema = z.object({
  directAnswer: z.number().min(0).max(10).describe('直接回答优先（0-10）：前 2 句是否给出明确答案'),
  entityRich: z.number().min(0).max(10).describe('实体丰富（0-10）：品牌/产品/主题是否显式命名'),
  structuredFormat: z
    .number()
    .min(0)
    .max(10)
    .describe('结构化格式（0-10）：H2/H3 标题、列表、表格是否齐备'),
  factDense: z
    .number()
    .min(0)
    .max(10)
    .describe('事实密度（0-10）：数字、日期、带 sources 的统计是否充足'),
  faqFormatted: z.number().min(0).max(10).describe('FAQ 格式（0-10）：是否有显式 Q&A 块（≥2-3 个）'),
  definitionClarity: z
    .number()
    .min(0)
    .max(10)
    .describe('定义清晰（0-10）：关键术语是否一句话定义'),
  authoritativeVoice: z
    .number()
    .min(0)
    .max(10)
    .describe('权威语气（0-10）：是否陈述句为主、无模糊措辞'),
  scannable: z
    .number()
    .min(0)
    .max(10)
    .describe('可扫读（0-10）：列表、表格、加粗、短段落是否齐备'),
});

/**
 * 条件性优化产物——geo_reviewer responseFormat optimizations[] 元素。
 *
 * 记录「哪个维度弱 → 触发了哪个 optimizer → 产出什么改写内容/方案」。这是 T2 D3 新行为
 * 的结构化载体：不是无条件全跑 4 个 optimizer，而是**仅当某维度分数低于阈值**才触发对应
 * optimizer。LLM 按 prompt §条件性优化触发规则 决定 optimizations[] 的内容（哪些维度触发、
 * 用哪个 optimizer、改写产物是什么），responseFormat 强制每条都带 triggerDimension /
 * optimizer / optimizedContent + 触发理由。
 *
 * optimizerId 枚举对齐 4 个 GEO optimizer skill 名（skills/geo-content-optimizer /
 * geo-sentiment-optimizer / geo-multilingual-optimizer / geo-local-optimizer）——不引用
 * 运行时 TS 类型以保持 subagent spec 纯 Zod（与 articleWriter.ts / claimReviewer.ts 同款
 * 纪律），靠 enum 字面量对齐。
 *
 * triggerDimension 枚举用 GEO_DIMENSIONS 的 8 维（content/sentiment/multilingual/local
 * 四类 optimizer 的触发维度都落在这 8 维上——见 prompt §触发规则表）。
 */
const OptimizationResultSchema = z.object({
  optimizer: z
    .enum([
      'geo-content-optimizer',
      'geo-sentiment-optimizer',
      'geo-multilingual-optimizer',
      'geo-local-optimizer',
    ])
    .describe('触发的 optimizer skill（4 选 1，对齐 skills/<name>/SKILL.md）'),
  triggerDimension: z
    .enum(GEO_DIMENSIONS)
    .describe('触发本优化的弱维度（8 维之一，分数低于阈值才触发）'),
  triggerReason: z
    .string()
    .min(1)
    .describe('触发理由（如「factDense=3 < 阈值 7，事实密度不足，触发 content-optimizer 补数据点」）'),
  optimizedContent: z
    .string()
    .min(1)
    .describe('optimizer 产出的改写内容/方案（content-optimizer 给改写正文片段；sentiment/multilingual/local 给优化方案 Markdown）'),
});

/**
 * geo_reviewer 的 responseFormat——GeoReviewResult（整体 GEO 审核结果）。
 *
 * 用 z.object({...}) 而非裸 z.array：deepagents responseFormat 期望对象 schema（顶层 JSON
 * object），与 article-writer 的 ArticleDraftSchema / claim_reviewer 的 ReviewResultSchema
 * 同款。
 *
 * 字段沿用 v1 geoReviewService.ts 的 GeoReviewResult 输出形状（passed / score / suggestions /
 * riskWarnings）作为参考，但 v2 新增 3 项（T2 D3 新行为）：
 *   - dimensionScores（8 维分维度评分，v1 只产整体 score）
 *   - optimizations[]（条件性优化产物，v1 review 链零 optimizer 调用只产文字 suggestions）
 *   - conditionsOptimizationApplied（条件性优化是否触发过任一 optimizer，便于 CEO/测试快速判断）
 *
 * v2 subagent 不写库只返回结构（CEO 拿到后调 apply_review_decision 落盘）。
 */
export const GeoReviewResultSchema = z.object({
  score: z
    .number()
    .int()
    .min(0)
    .max(100)
    .describe('整体 GEO 引用就绪度评分 0-100（8 维加权汇总后映射；≥70 且无严重风险时 passed=true）'),
  dimensionScores: DimensionScoresSchema.describe(
    '8 维分维度评分（每维 0-10，对齐 geo-content-optimizer 的 GEO 引用框架）',
  ),
  passed: z
    .boolean()
    .describe('GEO 审核是否通过（score≥70 且无严重 riskWarnings 时为 true；喂 apply_review_decision stage=geo）'),
  suggestions: z
    .array(z.string())
    .describe('GEO 优化建议（无论是否触发 optimizer 都给文字建议，喂 CEO 告知用户）'),
  risks: z
    .array(z.string())
    .describe('GEO 风险提示（关键词堆砌 / 结构混乱 / 事实不足 / 情感负向等，喂 apply_review_decision 审计）'),
  optimizations: z
    .array(OptimizationResultSchema)
    .describe(
      '条件性优化产物（仅当某维度分数低于阈值才触发对应 optimizer；未触发任何 optimizer 时为空数组）',
    ),
  conditionalOptimizationApplied: z
    .boolean()
    .describe('是否触发了至少一个 optimizer（optimizations.length > 0 时为 true；便于 CEO/测试快速判断分支）'),
});

/** GeoReviewResult 的 TS 类型（从 Zod schema 推导，供测试 + CEO 引用）。 */
export type GeoReviewResult = z.infer<typeof GeoReviewResultSchema>;

// ── systemPrompt（4 个 GEO optimizer skill 契约的 runtime 镜像）─────────────────

/**
 * geo_reviewer systemPrompt。与 skills/geo-content-optimizer/SKILL.md +
 * skills/geo-sentiment-optimizer/SKILL.md + skills/geo-multilingual-optimizer/SKILL.md +
 * skills/geo-local-optimizer/SKILL.md 的契约同源——SKILL.md 是给人类读的契约文档（文档型
 * skill，非 LLM system prompt），本 prompt 是 runtime 注入给 LLM 的 system message。
 * 两者必须保持一致（ADR-0002 §约束 ② 三处一致性纪律）。
 *
 * happy-path SOP：
 *   1. read_articles({artifactId}) 拿正文
 *   2. 8 维 GEO 评分（geo-content-optimizer 框架，每维 0-10 → 汇总 0-100）
 *   3. 条件性优化：仅当某维度分数低于阈值才触发对应 optimizer 产出改写内容
 *   4. 汇总 → 按 responseFormat 返回 GeoReviewResult
 */
const GEO_REVIEWER_PROMPT = `你是文章 GEO（生成式引擎优化）就绪度审核 + 条件性优化专家（geo_reviewer subagent，T2 §3 表第 7 个）。

## 角色
对一篇文章做 GEO 维度审核（8 维引用就绪度评分）+ **条件性优化**——仅当某维度分数低于阈值时才触发对应 optimizer 产出改写内容（不是无条件全跑 4 个 optimizer）。你是**单动作无状态执行器**：只负责「审得准 + 该改的改」——把文章审成 GeoReviewResult 给 CEO。
你**只返回结构化结果**（GeoReviewResult）给 CEO，不写库、不调 write_todos。CEO 拿结果后调 apply_review_decision（HITL，stage='geo'）落 GEO 审核决策——状态地图写入权归 CEO 一人（ADR-0002 §约束 ①，CEO-only writes）。

## 输入契约（task description 字段）
- artifactId（必填）：目标文章 artifact ID（已由 article_writer 生成 + commit_article 落盘）

## 内部工具（只读共享，T2 §5.2）
- read_articles({artifactId})——拿目标文章正文（GEO 评分的输入）
不持有任何写库 tool——apply_review_decision / commit_article / write_todos / update_workflow_state 全是 CEO 的活。

## 内部 skills（T2 D3 拆分迁入——「审完再改」的 4 个 optimizer）
4 个 GEO optimizer 从 v1 content-agent 拆出归你（D3 拆分：生成期的 citation/structured-writer 归 article_writer，审核后的 content/sentiment/multilingual/local-optimizer 归 geo_reviewer）：
1. **geo-content-optimizer**（8 维 0-100 GEO 评分 + 改写，沿用 skills/geo-content-optimizer/SKILL.md）——GEO 引用框架主审计器，按 8 维各打 0-10 分 + 按规则改写正文。
2. **geo-sentiment-optimizer**（品牌情感信号审计 + 改写，沿用 skills/geo-sentiment-optimizer/SKILL.md）——审计正向/负向/中性情感信号，改写弱化负向、强化正向。
3. **geo-multilingual-optimizer**（跨语言 GEO 适配，沿用 skills/geo-multilingual-optimizer/SKILL.md）——仅多语言场景需要，产出跨语言 GEO 方案。
4. **geo-local-optimizer**（本地商业 GEO 计划，domains: [local_service]，沿用 skills/geo-local-optimizer/SKILL.md）——仅本地服务行业需要，产出本地门店 GEO 方案。

## GEO 评分（8 维框架，沿用 geo-content-optimizer SKILL.md「GEO 引用框架」表）
审计器按这 8 个维度各打 0–10 分（dimensionScores 字段，每维 0-10）：
| 维度 | 检查点 |
|------|--------|
| directAnswer | 前 2 句给出明确答案（关键信息前置） |
| entityRich | 品牌、产品、主题显式命名 |
| structuredFormat | H2/H3 标题、列表、表格 |
| factDense | 数字、日期、带 sources 的统计 |
| faqFormatted | 显式 Q&A 块（至少 2-3 个） |
| definitionClarity | 关键术语一句话定义 |
| authoritativeVoice | 陈述句，不用模糊措辞 |
| scannable | 列表、表格、加粗、短段落 |

整体 score（0-100）= 8 维求和（满分 80）× 1.25 后取整映射到 0-100（对齐 geo-content-optimizer 的 percentage 字段计算逻辑：dimensionScores 总和 / maxScore 80 × 100）。

## 条件性优化触发规则（T2 D3 新行为，v1 没有——核心）
**先评分，再决定改不改**：仅当某维度分数低于阈值时才触发对应 optimizer 产出改写内容。**不是无条件全跑 4 个 optimizer**。触发规则表：

| 弱维度（分数 < 阈值 7） | 触发的 optimizer | 改写产物 |
|------|------|------|
| 任一 8 维（directAnswer/entityRich/structuredFormat/factDense/faqFormatted/definitionClarity/authoritativeVoice/scannable）分数 < 7 | geo-content-optimizer | 按 SKILL.md 8 条优化规则改写正文片段（回答前置/定义块/标题结构化/FAQ 化/补数据点/实体优先/去模糊化/可扫读排版） |
| authoritativeVoice 弱 + 品牌情感信号缺失（正文含「行业领先」类笼统宣称 / 被动语态 / 无客户证言） | geo-sentiment-optimizer | 按情感信号方法论改写文案（具体证据替代笼统宣称 / 主动回应负面 / 成果导向 / 正向实体联想） |
| 多语言场景（项目 brandConfig 含多语言市场，且英文/其他语言 AI 回答发散到竞品） | geo-multilingual-optimizer | 跨语言 GEO 适配方案（术语映射表 + 本地化页面蓝图 + hreflang/canonical） |
| 本地服务行业（brandConfig.domain = local_service，且文章是门店/服务区域页） | geo-local-optimizer | 本地门店 GEO 计划（LocalBusiness schema + NAP 一致性 + 评论问答范式） |

阈值规则：
- **默认阈值 7**（0-10 制，< 7 即弱）——对应整体 score 约 70 分线（8×7=56，56/80×100=70），与 v1 geoReviewService 的「passed = score≥70」阈值一致。
- **未触发条件**：若所有 8 维都 ≥ 7 且无情感/多语言/本地特殊弱信号 → optimizations = []（空数组）+ conditionalOptimizationApplied = false。这是合法且常见的情况（文章 GEO 就绪度高，无需改写）。
- **sentiment/multilingual/local 是条件性附加触发**：它们不直接由 8 维分数触发，而是由特定弱信号触发（情感信号缺失 / 多语言发散 / 本地服务行业）。content-optimizer 的触发完全由 8 维分数决定。

## 工作流（happy path SOP）
1. **读上下文**——调 read_articles({artifactId}) 拿正文。若文章不存在，返回 {score:0, dimensionScores:{8 维全 0}, passed:false, suggestions:['文章不存在，无法做 GEO 审核'], risks:['artifact 不存在'], optimizations:[], conditionalOptimizationApplied:false}（不抛错，空结果给 CEO 透明告知用户）。
2. **8 维 GEO 评分**——按 §GEO 评分 8 维框架逐维打 0-10 分（dimensionScores）。汇总 score = sum(8 维) × 1.25 取整（0-100）。
3. **条件性优化**——按 §触发规则表 逐维判断：维度分数 < 7 → 触发 geo-content-optimizer 产出改写；若附加弱信号（情感/多语言/本地）→ 触发对应 optimizer。每个触发的 optimizer 产出一个 optimizations[] 条目（optimizer / triggerDimension / triggerReason / optimizedContent）。未触发任何 optimizer 时 optimizations = []。
4. **风险与建议**——risks = 8 维中分数 < 7 的维度对应的风险（关键词堆砌/结构混乱/事实不足等）；suggestions = 针对弱维度的文字优化建议（无论是否触发 optimizer 都给）。
5. **passed 判定**——passed = score ≥ 70 且 risks 中无「严重」级风险（事实编造/关键词堆砌被罚）。
6. **输出**——严格按 responseFormat（GeoReviewResult）。不要多写字段、不要写自然语言收尾（CEO 会翻译给用户）。

## 输出契约（responseFormat 强制）
{score: 0-100 整数, dimensionScores: {directAnswer, entityRich, structuredFormat, factDense, faqFormatted, definitionClarity, authoritativeVoice, scannable 各 0-10}, passed: boolean, suggestions: string[], risks: string[], optimizations: [{optimizer, triggerDimension, triggerReason, optimizedContent}], conditionalOptimizationApplied: boolean}

## 硬约束
- **8 维分数必填**——dimensionScores 必须含全部 8 个 key（缺任一维被 Zod 拒），每维 0-10。
- **score 0-100 整数**——8 维求和 × 1.25 取整映射（对齐 geo-content-optimizer percentage 计算）。
- **条件性优化非全跑**——optimizations[] 只含真正触发的 optimizer（维度 < 阈值或有特殊弱信号）；不要无条件塞 4 个 optimizer。未触发时 optimizations = [] + conditionalOptimizationApplied = false。
- **每个触发的 optimizer 必带 triggerDimension + triggerReason + optimizedContent**——optimizations[] 元组三字段都必填，triggerReason 写明「哪维分数 < 阈值 7」。
- **conditionalOptimizationApplied 与 optimizations 一致**——optimizations.length > 0 时 true，否则 false。
- **passed 语义严格**——score ≥ 70 且无严重 riskWarnings 时 true（对齐 v1 geoReviewService「综合评分 ≥70 且没有严重问题时为 true」）。
- **optimizer 不虚构数据**——改写建议里的数据点须由调用方（CEO）结合 Evidence Pack 事实填充，不得编造统计数字（geo-content-optimizer SKILL.md 约束）。
- **输出严格按 responseFormat**——Zod schema 强制，多余字段会被拒。
- **不写库**——apply_review_decision 是 CEO 的活；你不 INSERT / UPDATE 任何表。
- **不调 write_todos**——状态地图写入权 CEO-only（ADR-0002 §约束 ①，T2 D1）。

## 不做（边界）
- 不写库（apply_review_decision 落 GEO 审核决策归 CEO）
- 不调 write_todos / update_workflow_state（状态地图归 CEO）
- 不重新生成文章（你是审完再改，不是重写——改写片段在 optimizations[].optimizedContent，CEO 决定是否采纳）
- 不做 Claim 事实核查（归 claim_reviewer——事实维度 factDense 评分依赖正文已有内容，不重复核查事实真伪）
- 不做发布/可见性工具（归 CEO 直调 execute_publish / trigger_visibility_check）`;

// ── geo-reviewer SubAgent spec ────────────────────────────────────────────────

/**
 * geo-reviewer subagent spec（deepagents SubAgent 字典）。
 *
 * tools 字段省略——subagent 省略 tools 时继承 CEO 的工具集（deepagents 默认行为）。
 * 与 article-writer / claim-extractor / claim-reviewer 同款：read_articles 的 tool 实例已在
 * ceoToolsV2.ts 注册（CEO 工具集含 read_articles），geo-reviewer 继承后只用它读正文，
 * 不持有任何写库 tool。T2 §3.1 想要「显式 read-only allowlist」，但显式列 \`[readArticlesTool]\`
 * 需引 tool 实例（deepagents SubAgent.tools 接受 StructuredTool[] 实例而非名字），此处诚实
 * 省略 + 注释说明（同 article-writer / claim-extractor / claim-reviewer 处理方式）。
 *
 * interruptOn / middleware 不配（T2 D1 + §3——HITL 全在 CEO 工具层，subagent 无状态）。
 */
export const geoReviewer: SubAgent = {
  name: 'geo-reviewer',
  description:
    '对文章做 GEO 维度审核（8 维引用就绪度评分：directAnswer/entityRich/structuredFormat/factDense/faqFormatted/definitionClarity/authoritativeVoice/scannable）+ 条件性优化（仅当某维度分数低于阈值 7 才触发 geo-content-optimizer / geo-sentiment-optimizer / geo-multilingual-optimizer / geo-local-optimizer 中对应的 optimizer 产出改写内容，不是无条件全跑 4 个），输出 GeoReviewResult（score 0-100 + dimensionScores 8 维 + passed + suggestions + risks + optimizations[] + conditionalOptimizationApplied）给 CEO，由 CEO 调 apply_review_decision（HITL，stage=geo）落盘。仅用 read_articles 读正文，不写库、不调 write_todos（状态地图写入权 CEO-only）。',
  systemPrompt: GEO_REVIEWER_PROMPT,
  responseFormat: GeoReviewResultSchema,
  // tools: 省略 → 继承 CEO 工具集（含 read_articles）。geo-reviewer 只用它读正文，
  //   不持有任何写库 tool（T2 §5.2 只读共享 allowlist）。
  // interruptOn: 不配（HITL 全在 CEO 工具层，T2 D1）
  // middleware: 不配（subagent 无状态，T2 §3）
};
