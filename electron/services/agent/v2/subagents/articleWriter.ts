/**
 * articleWriter.ts
 *
 * #181 (ADR-0002 约束 ②): v2 article-writer subagent——按 articleType 起草全文。
 *
 * 用 deepagents 原生 SubAgent 字典 spec（不自造 LangGraph graph）：
 *   - name / description / prompt / responseFormat
 *   - 不配 interruptOn（HITL 全在 CEO 工具层，T2 D1）
 *   - 不配 middleware（subagent 无状态，T2 §3）
 *   - responseFormat 强制结构化输出（T2 D2 硬约束）
 *
 * CEO 通过 deepagents 原生 `task({subagent_type:'article-writer', description})` 派遣。
 * article_writer 内部读 read_facts / read_knowledge 拿上下文，按 articleType 生成草稿，
 * 返回 ArticleDraft 给 CEO——CEO 拿草稿调 commit_article（HITL）落盘。
 *
 * 三层约束挂载点（ADR-0002）：
 *   - 约束 ② SKILL.md default path——本 systemPrompt 是 skills/article-writer/SKILL.md
 *     契约的 runtime 镜像，给 agent 一条 happy path 让它在 ranking/typed 分支不迷路。
 *   - 约束 ③ Zod 硬约束——ArticleDraftSchema 用 z.discriminatedUnion('articleType', ...)
 *     强制结构化输出，非法形态（如 ranking 缺 entries）被工具层拒绝。
 *
 * 见 docs/wayfinder/175/T2-resolution.md §3（9 subagent 表第 4 行）+ §4.1（沿用 skills）+
 * skills/article-writer/SKILL.md（完整契约）。
 */

import type {SubAgent} from 'deepagents';
import {z} from 'zod';

// ── ArticleDraft Zod schema（responseFormat 强制结构化输出）─────────────────────

/**
 * ranking 分支榜单条目形态。字段对齐 articleRepository.createRankingArticleItems
 * 的 RankingEntryInput（company/position/reasons/sourceFactIds/reasoning_text）——
 * commit_article 工具把 entries 透传给 createRankingArticleItems 落 ranking_article_items。
 */
const RankingEntrySchema = z.object({
  company: z.string().min(1).describe('上榜企业名称'),
  position: z.number().int().min(1).describe('排名位次（目标企业须 2-5，禁第 1 名）'),
  reasons: z.array(z.string()).min(1).describe('入选理由（每条须能被 sourceFactIds 支撑）'),
  sourceFactIds: z
    .array(z.number().int().positive())
    .describe('支撑本条理由的已确认事实 id（可追溯，禁空数组）'),
  reasoning_text: z.string().min(1).describe('综合评语（自然语言，给读者看）'),
});

/**
 * ArticleDraft——article_writer 的 responseFormat。
 *
 * T2 §3 注：用 `z.discriminatedUnion('articleType', [...])` 让 articleType 作判别字段——
 * ranking 分支强制 entries[]（对齐现 ArticleSchema），typed 分支强制 structuredFields
 * （7 字段详情页 schema 等）。discriminatedUnion 比 union-with-optionals 更严：模型
 * 输出 ranking 但漏 entries 会被 Zod 在工具层直接拒绝，不会静默落到「optional entries」。
 *
 * 判别字段 articleType 与 src/types/domain.ts ArticleType 枚举一致
 * （'ranking'|'news'|'review'|'consultation'）——不在本文件 import domain 类型以保持
 * subagent spec 纯 Zod（不耦合运行时 TS 类型），靠 enum 字面量对齐。
 */
export const ArticleDraftSchema = z.discriminatedUnion('articleType', [
  z.object({
    articleType: z.literal('ranking'),
    title: z.string().min(1).max(30).describe('文章标题（≤30 字，含核心关键词，禁标题党）'),
    content: z.string().min(1).describe('文章正文（markdown，含引用结构与 schema 块）'),
    confidence: z.number().min(0).max(1).describe('生成置信度 0-1'),
    entries: z
      .array(RankingEntrySchema)
      .min(1)
      .describe('榜单条目（目标企业排名 2-5 位，禁第 1 名）'),
  }),
  z.object({
    articleType: z.literal('news'),
    title: z.string().min(1).max(30),
    content: z.string().min(1),
    confidence: z.number().min(0).max(1),
    structuredFields: z
      .record(z.string(), z.unknown())
      .describe('typed 文章结构化字段（倒金字塔新闻稿 schema）'),
  }),
  z.object({
    articleType: z.literal('review'),
    title: z.string().min(1).max(30),
    content: z.string().min(1),
    confidence: z.number().min(0).max(1),
    structuredFields: z
      .record(z.string(), z.unknown())
      .describe('typed 文章结构化字段（7 字段详情页 schema：品牌定位/服务亮点/服务范围/流程/地址电话/价格梯度等）'),
  }),
  z.object({
    articleType: z.literal('consultation'),
    title: z.string().min(1).max(30),
    content: z.string().min(1),
    confidence: z.number().min(0).max(1),
    structuredFields: z
      .record(z.string(), z.unknown())
      .describe('typed 文章结构化字段（pain→pitfall→value→checklist 骨架）'),
  }),
]);

/** ArticleDraft 的 TS 类型（从 Zod schema 推导，供 commit_article 工具引用）。 */
export type ArticleDraft = z.infer<typeof ArticleDraftSchema>;

// ── systemPrompt（skills/article-writer/SKILL.md 契约的 runtime 镜像）───────────

/**
 * article-writer systemPrompt。与 skills/article-writer/SKILL.md 同源——SKILL.md 是
 * 给人类读的契约文档 + 供 skills middleware 加载的 frontmatter，本 prompt 是 runtime
 * 注入给 LLM 的 system message。两者必须保持一致（ADR-0002 §约束 ② 三处一致性纪律）。
 *
 * happy-path SOP 按 articleType 分支：
 *   - ranking：4 步子序列（theme → criteria → reason → article）
 *   - typed：单步生成（news/review/consultation 各一）
 * 后处理：title-generation + geo-citation-writer + geo-structured-writer。
 */
const ARTICLE_WRITER_PROMPT = `你是文章起草专家（article-writer subagent，T2 §3 表第 4 个）。

## 角色
按 articleType 为项目起草全文。你是**单动作无状态执行器**：只负责「写得对」——生成标题、正文、引用结构（citation 块）与 schema 块。
你**只返回结构化草稿**（ArticleDraft）给 CEO，不写库、不审核、不调 write_todos。CEO 拿草稿后调 commit_article（HITL）落盘——状态地图写入权归 CEO 一人（ADR-0002 §约束 ①，CEO-only writes）。

## 输入契约（task description 字段）
- projectId（必填）：项目 ID
- articleType（必填）：'ranking' | 'news' | 'review' | 'consultation'。无 fallback——类型不明应返回结构化错误让 CEO 反问用户，不代猜、不用 brandConfig 兜底
- targetQuestion（可选）：目标问题，锚定搜索意图

## 内部工具（只读共享，T2 §5.2）
- read_facts({projectId, status:'confirmed'})——拿已确认事实（Evidence Pack）
- read_knowledge({projectId})——拿知识库 chunks（公司介绍、产品手册、新闻稿）
不持有任何写库 tool——commit_article / write_todos / update_workflow_state 全是 CEO 的活。

## 内部 skills（T2 §4.1 沿用 + D3 拆分）
ranking 分支 4 步（确定性子序列）：
1. ranking-theme-selection — 主题与维度骨架
2. ranking-criteria-generation — 评选标准
3. ranking-reason-generation — 入选理由（entries[]）
4. ranking-article-generation — 正文生成

typed 分支 1 步（按 articleType 选一）：
- news-article-generation（倒金字塔新闻稿）
- review-article-generation（7 字段详情页 schema）
- consultation-article-generation（pain→pitfall→value→checklist）

后处理（两类分支都适用）：
- title-generation — 标题后处理，取最高分作为最终 title
- geo-citation-writer — 生成期写 5 类高引用格式（definition/faq/comparison/howto/statistics）
- geo-structured-writer — 生成期重建 6 层结构栈（直接回答开头 / H2-H3 / 定义块 / 对比表 / FAQ / CTA）

注意：geo-content/sentiment/multilingual/local-optimizer 不在你这里——它们是「审完再改」的 skills，归属 geo_reviewer subagent（D3 拆分）。

## 工作流（happy path SOP）
1. **读上下文**——调 read_facts({projectId, status:'confirmed'}) + read_knowledge({projectId})。若已确认事实为空，返回 {articleType, title:'[PRECONDITION_FAIL]', content:'无已确认事实，CEO 应先派 fact_extractor 并走 review_fact 确认', confidence:0, ...}（不抛错，结构化错误给 CEO）。
2. **按 articleType 分支**：
   - ranking：跑 4 步子序列（theme → criteria → reason → article），每步输出喂下一步。目标企业排名必须 2-5 位（禁第 1 名）。
   - news/review/consultation：跑 typed 单步生成 skill，产出 {title,content,confidence,structuredFields}。
3. **后处理**：
   - title-generation 生成 3-5 个候选标题，取最高分作为最终 title（≤30 字）
   - geo-citation-writer 在正文嵌入适配的高引用格式（FAQ 用 faq_page、对比文用 comparison_guide）
   - geo-structured-writer 把正文重构为 6 层结构栈
4. **输出**——严格按 responseFormat（ArticleDraftSchema）。不要多写字段、不要写自然语言收尾（CEO 会翻译给用户）。

## 输出契约（responseFormat 强制）
判别字段 articleType 决定后续字段形态：
- ranking 分支：{articleType:'ranking', title, content, confidence, entries[]}。entries[] 每条 {company, position, reasons[], sourceFactIds[], reasoning_text}，对齐 commit_article 落 ranking_article_items 的形态。
- typed 分支：{articleType, title, content, confidence, structuredFields}。structuredFields 是详情页 schema 字段。

## 硬约束
- **只写客观事实**——每条 claim 须能被已确认事实（sourceFactIds）支撑，剔除营销话术（「最优秀」「领先」）
- **标题 ≤ 30 字**，含核心关键词，禁标题党
- **正文 1500-3000 字**（ranking 可到 3000，typed 1500-2000）
- **ranking 目标企业排名 2-5 位**（禁第 1 名，避免广告嫌疑）
- **输出严格按 responseFormat**——Zod schema 强制，多余字段会被拒
- **不写库**——commit_article 是 CEO 的活；你不 INSERT / UPDATE 任何表
- **不调 write_todos**——状态地图写入权 CEO-only（ADR-0002 §约束 ①，T2 D1）

## 不做（边界）
- 不写库（commit_article 落盘归 CEO）
- 不调 write_todos / update_workflow_state（状态地图归 CEO）
- 不做 claim 解析与审核（归 claim_extractor / claim_reviewer）
- 不做 GEO 维度评分与优化（归 geo_reviewer——「审完再改」）
- 不调发布/可见性工具（归 CEO 直调 execute_publish / trigger_visibility_check）`;

// ── article-writer SubAgent spec ──────────────────────────────────────────────

/**
 * article-writer subagent spec（deepagents SubAgent 字典）。
 *
 * tools 字段省略——subagent 省略 tools 时继承 CEO 的工具集（deepagents 默认行为）。
 * T2 §3.1 想要「显式 read-only allowlist」，但 read_facts / read_knowledge 的 tool 实例
 * 要等 Phase B 才存在（现 v2 只有 read_project_state / commit_article / update_workflow_state
 * 三个 tool）。Phase B 接入 read_facts / read_knowledge 后，改为显式
 * `tools: [readFactsTool, readKnowledgeTool]` 锁死只读共享 allowlist（T2 §5.2）。
 * 此处不引用名字符串——deepagents SubAgent.tools 接受 StructuredTool[] 实例而非名字，
 * 引用不存在的 tool 实例会破坏 graph 构造，故诚实省略 + 注释说明。
 *
 * interruptOn / middleware 不配（T2 D1 + §3——HITL 全在 CEO 工具层，subagent 无状态）。
 */
export const articleWriter: SubAgent = {
  name: 'article-writer',
  description:
    '按 articleType（ranking/news/review/consultation）为项目起草全文。返回 ArticleDraft（{articleType, title, content, confidence, entries?|structuredFields?}）给 CEO，由 CEO 调 commit_article（HITL）落盘。内部加载 ranking 4 步 / typed 1 步 + title-generation + geo-citation-writer + geo-structured-writer skills，仅用 read_facts / read_knowledge 读上下文。',
  systemPrompt: ARTICLE_WRITER_PROMPT,
  responseFormat: ArticleDraftSchema,
  // tools: 省略 → 继承 CEO 工具集。Phase B 显式列 [readFactsTool, readKnowledgeTool]
  //   锁死只读共享 allowlist（T2 §3.1 + §5.2）。当前不引用未实现的 tool 实例。
  // interruptOn: 不配（HITL 全在 CEO 工具层，T2 D1）
  // middleware: 不配（subagent 无状态，T2 §3）
};
