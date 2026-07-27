/**
 * articleWriter.ts
 *
 * #179/T4 (ADR-0002 约束 ②): v2 subagent 骨架——按 articleType 起草全文。
 *
 * 用 deepagents 原生 SubAgent 字典 spec（不自造 LangGraph graph）：
 *   - name / description / prompt / tools / responseFormat
 *   - 不配 interruptOn（HITL 全在 CEO 工具层，T2 D1）
 *   - 不配 middleware（subagent 无状态，T2 §3）
 *   - responseFormat 强制结构化输出（T2 D2 硬约束）
 *
 * CEO 通过 deepagents 原生 `task({subagent_type:'article-writer', description})` 派遣。
 * article_writer 内部读 read_facts / read_knowledge 拿上下文，按 articleType 生成草稿，
 * 返回 {title, content, confidence} 给 CEO——CEO 拿草稿调 commit_article（HITL）落盘。
 *
 * ⚠️ 骨架期（Phase A）：prompt 是简化版，内部 skills（ranking 4 步 / typed 1 步 +
 *    title-generation + geo-citation-writer + geo-structured-writer）在 Phase B 接入。
 *    responseFormat Zod schema 先立最小契约。
 *
 * 见 docs/wayfinder/175/T2-resolution.md §3（9 subagent 表）+ §4.1（沿用 skills）。
 */

import type {SubAgent} from 'deepagents';
import {z} from 'zod';

/**
 * ArticleDraft Zod schema——responseFormat 强制结构化输出。
 *
 * T2 §3 注：ranking 分支返回 {title, content, confidence, entries[]}（对齐现
 * ArticleSchema），typed 分支返回 {title, content, confidence, structuredFields}。
 * 骨架期先用 union 最小契约（title/content/confidence 必填，其余 optional），
 * Phase B 用 discriminatedUnion 精化。
 */
export const ArticleDraftSchema = z.object({
  title: z.string().min(1).describe('文章标题'),
  content: z.string().min(1).describe('文章正文（markdown，含引用结构与 schema 块）'),
  confidence: z.number().min(0).max(1).describe('生成置信度（0-1）'),
  /** ranking 分支：榜单条目。typed 分支省略。 */
  entries: z
    .array(
      z.object({
        company: z.string(),
        position: z.number().int().positive(),
        reasons: z.array(z.string()),
      }),
    )
    .optional()
    .describe('ranking 文章的榜单条目（仅 ranking 分支）'),
  /** typed 分支：结构化字段（7 字段详情页 schema 等）。ranking 分支省略。 */
  structuredFields: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('typed 文章的结构化字段（仅 news/review/consultation 分支）'),
});

/** 骨架期简化版 systemPrompt——Phase B 重写为完整 SOP（T2 §4.1 沿用 skills 加载）。 */
const ARTICLE_WRITER_PROMPT = `你是文章起草专家（article-writer subagent）。

## 角色
按 articleType 为项目起草全文。你只负责「写得对」——生成标题、正文、引用结构、schema 块。
你**不写库**——草稿返回给 CEO，CEO 调 commit_article（HITL）落盘。

## 工作流
1. 从 task description 读 articleType 与 projectId
2. 调 read_facts({projectId, status:'confirmed'}) 拿已确认事实
3. 调 read_knowledge({projectId}) 拿知识库 chunks
4. 按 articleType 起草：
   - ranking：4 步生成（theme → criteria → reason → article），含榜单 entries
   - news/review/consultation：typed 单步生成，含 structuredFields
5. 输出 {title, content, confidence, entries?, structuredFields?}

## 硬约束
- **只抽客观事实**，不抽主观评价（「最优秀」「领先」剔除）
- 每条 claim 必须能被已确认事实支撑
- 标题 ≤ 30 字，正文 1500-3000 字
- 输出严格按 responseFormat（Zod schema 强制）

## 你不做
- 不写库（commit_article 是 CEO 的活）
- 不调 write_todos（状态地图写入权 CEO-only）
- 不做审核（claim_reviewer / geo_reviewer 是独立 subagent）`;

/**
 * article-writer subagent spec（deepagents SubAgent 字典）。
 *
 * 骨架期 tools 省略（继承 CEO 的 read_* 工具）——Phase B 显式列 read_facts /
 * read_knowledge 确保 subagent 只读共享。
 */
export const articleWriter: SubAgent = {
  name: 'article-writer',
  description:
    '按 articleType（ranking/news/review/consultation）为项目起草全文。返回 {title, content, confidence, entries?, structuredFields?} 给 CEO，由 CEO 调 commit_article 落盘。',
  systemPrompt: ARTICLE_WRITER_PROMPT,
  responseFormat: ArticleDraftSchema,
  // tools: 省略 → 继承 CEO（含 read_facts/read_knowledge）。Phase B 显式列只读共享 tool。
  // interruptOn: 不配（HITL 全在 CEO 工具层，T2 D1）
  // middleware: 不配（subagent 无状态，T2 §3）
};
