/**
 * subagents/index.ts
 *
 * #183 (Phase B3 / ADR-0002 约束 ②): v2 CEO 的 8 个 subagent 汇总导出。
 *
 * 按 T3 §6.1 修正后的最终 8 subagent 列表（T2 §3 表 9 - publish_planner 退役）：
 *   1. fact_extractor      — Phase C 接通（fact-extraction skill）
 *   2. question_generator  — Phase C 接通（question-pool-generation skill）
 *   3. source_discoverer   — Phase C 接通（source-discovery skill）
 *   4. article_writer      — ✅ Phase B1 已落地（#181）
 *   5. claim_extractor     — Phase C 接通（确定性 parseClaims）
 *   6. claim_reviewer      — Phase C 接通（geo-fact-checker + claim-source-mapping）
 *   7. geo_reviewer        — Phase C 接通（content/sentiment/multilingual/local-optimizer）
 *   8. visibility_diagnoser — Phase D 接通（visibility-diagnosis skill）
 *
 * Phase B3 验收（#183）只要求 article 链路（CEO → article_writer → commit_article
 * HITL → DB → chat 流式）端到端跑通；其余 7 个 subagent 此处注册成**结构化占位**：
 *   - SubAgent 字典契约完整（name / description / prompt / responseFormat）
 *   - responseFormat 用 z.object({error: z.string(), phase: z.string()}) 让 LLM 收到
 *     "Phase C 接通中" 的结构化错误，CEO 拿到后透明告知用户「该能力 Phase C 上线」
 *   - description 含真实职责文本（不写 "stub"），让 CEO 意图识别仍能选对——只是执行
 *     阶段返回"未就绪"。这样 Phase C 接通时只需把 prompt + responseFormat 换成真实
 *     skill 契约，不动 CEO 调度逻辑。
 *
 * 见 docs/wayfinder/175/T2-resolution.md §3 + T3-resolution.md §0「8 subagent」。
 */

import type {SubAgent} from 'deepagents';
import {z} from 'zod';

import {articleWriter} from './articleWriter.ts';

// ── Phase C/D subagent 通用占位 schema ────────────────────────────────────────
//
// 让 LLM 知道这个 subagent 还没接通，返回结构化错误而不是瞎跑。

const NotReadySchema = z.object({
  error: z.string().describe('错误描述（subagent 尚未接通）'),
  phase: z.string().describe('计划接通的 Phase（如 "Phase C"）'),
  fallback: z
    .string()
    .optional()
    .describe('建议的回退路径（如"请用户手动操作 X"）'),
});

// ── Subagent prompt helpers ───────────────────────────────────────────────────

/**
 * 构造"未就绪"subagent 的 systemPrompt。
 *
 * 关键：让 subagent 立即返回结构化错误，**不**瞎跑 skill / 不调任何 tool——
 * Phase C 接通时把这段 prompt 替换成真实 skill 契约。
 */
function buildNotReadyPrompt(opts: {
  name: string;
  role: string;
  plannedPhase: string;
  fallbackHint: string;
}): string {
  return `你是 ${opts.name} subagent（${opts.role}）。

## ⚠️ 当前状态：${opts.plannedPhase} 接通中

本 subagent 的内部 skill 尚未在 runtime 注册。你**不调用任何工具、不执行任何业务逻辑**——
立即按 responseFormat 返回结构化错误：

{
  "error": "${opts.role}能力将在 ${opts.plannedPhase} 接通",
  "phase": "${opts.plannedPhase}",
  "fallback": "${opts.fallbackHint}"
}

CEO 拿到你的结构化错误后会透明告知用户，并按 fallback 引导用户。

## 输出契约（responseFormat 强制）
严格按 NotReadySchema——不要多写字段、不要写自然语言收尾。`;
}

// ── 1. fact_extractor（Phase C 接通）──────────────────────────────────────────

export const factExtractor: SubAgent = {
  name: 'fact-extractor',
  description:
    "从项目的企业资料（知识库 chunks）抽取结构化候选事实（公司全称、产品服务、核心优势、数据指标等），输出 Fact[] 供 CEO 调 review_fact（HITL）让用户确认后落盘。**Phase C 接通中——当前返回结构化错误，CEO 会告知用户「事实抽取能力升级中」。**",
  systemPrompt: buildNotReadyPrompt({
    name: 'fact-extractor',
    role: '从企业资料抽取候选事实',
    plannedPhase: 'Phase C',
    fallbackHint: '请在「知识库」中手动录入事实，或等待 Phase C 上线',
  }),
  responseFormat: NotReadySchema,
  // tools / interruptOn / middleware 全省略——subagent 无状态（T2 §3）
};

// ── 2. question_generator（Phase C 接通）──────────────────────────────────────

export const questionGenerator: SubAgent = {
  name: 'question-generator',
  description:
    "基于项目已确认事实生成目标问题池（含商业价值评分与适配文章类型建议），输出 Question[] 供 CEO 调 select_question（HITL）让用户选中后落盘 question_pools。**Phase C 接通中——当前返回结构化错误。**",
  systemPrompt: buildNotReadyPrompt({
    name: 'question-generator',
    role: '基于已确认事实生成目标问题池',
    plannedPhase: 'Phase C',
    fallbackHint: '请在 chat 中直接告诉 CEO 想写什么主题的文章',
  }),
  responseFormat: NotReadySchema,
};

// ── 3. source_discoverer（Phase C 接通）───────────────────────────────────────

export const sourceDiscoverer: SubAgent = {
  name: 'source-discoverer',
  description:
    "为项目选中问题发现权威信源并打分（authorityScore / recencyScore / citationWorthy），输出 SourceCandidate[] 供 CEO 调 adopt_source（HITL）让用户采纳。**Phase C 接通中——当前返回结构化错误。**",
  systemPrompt: buildNotReadyPrompt({
    name: 'source-discoverer',
    role: '为选中问题发现权威信源',
    plannedPhase: 'Phase C',
    fallbackHint: '可在文章生成时不带信源，article_writer 仍能基于已确认事实起草',
  }),
  responseFormat: NotReadySchema,
};

// ── 4. article_writer — ✅ Phase B1 已落地（import 自 articleWriter.ts）

// ── 5. claim_extractor（Phase C 接通）─────────────────────────────────────────

export const claimExtractor: SubAgent = {
  name: 'claim-extractor',
  description:
    "从文章解析 claim（确定性规则解析，调 parseClaims TS 函数——非 LLM），输出 Claim[] 供 claim_reviewer 后续审核。**Phase C 接通中——当前返回结构化错误。**",
  systemPrompt: buildNotReadyPrompt({
    name: 'claim-extractor',
    role: '从文章解析 claim',
    plannedPhase: 'Phase C',
    fallbackHint: 'Phase C 上线后会自动接入 parseClaims 确定性解析',
  }),
  responseFormat: NotReadySchema,
};

// ── 6. claim_reviewer（Phase C 接通）──────────────────────────────────────────

export const claimReviewer: SubAgent = {
  name: 'claim-reviewer',
  description:
    "审核文章 claim 准确性（事实核查 + 来源映射），输出 ReviewResult 供 CEO 调 apply_review_decision（HITL）落盘。**Phase C 接通中——当前返回结构化错误。**",
  systemPrompt: buildNotReadyPrompt({
    name: 'claim-reviewer',
    role: '审核文章 claim 准确性',
    plannedPhase: 'Phase C',
    fallbackHint: 'Phase C 上线后会自动审核 claim；当前 CEO 可直调 apply_review_decision 写人工审核',
  }),
  responseFormat: NotReadySchema,
};

// ── 7. geo_reviewer（Phase C 接通）────────────────────────────────────────────

export const geoReviewer: SubAgent = {
  name: 'geo-reviewer',
  description:
    "对文章做 GEO 维度审核（含条件性优化：content/sentiment/multilingual/local-optimizer），输出 GeoReviewResult 供 CEO 调 apply_review_decision（HITL）落盘。**Phase C 接通中——当前返回结构化错误。**",
  systemPrompt: buildNotReadyPrompt({
    name: 'geo-reviewer',
    role: 'GEO 维度审核（含条件性优化）',
    plannedPhase: 'Phase C',
    fallbackHint: 'Phase C 上线后会自动 GEO 评分；当前 CEO 可直调 apply_review_decision 写人工审核',
  }),
  responseFormat: NotReadySchema,
};

// ── 8. visibility_diagnoser（Phase D 接通）────────────────────────────────────

export const visibilityDiagnoser: SubAgent = {
  name: 'visibility-diagnoser',
  description:
    "对 visibility_check 做 4 维 LLM 评分（品牌提及覆盖/位置/情感/引用质量），输出 VisibilityDiagnosis。需先调 trigger_visibility_check（fire-and-forget 豆包检测）等 status=done 再派遣本 subagent。**Phase D 接通中——当前返回结构化错误。**",
  systemPrompt: buildNotReadyPrompt({
    name: 'visibility-diagnoser',
    role: '4 维 LLM 可见性诊断',
    plannedPhase: 'Phase D',
    fallbackHint: 'Phase D 上线后会自动 4 维评分；当前用户可在「可见性检测」面板查看原始检测结果',
  }),
  responseFormat: NotReadySchema,
};

// ── 汇总导出（8 个）──────────────────────────────────────────────────────────

/**
 * v2 CEO 全部 8 个 subagent。
 *
 * 顺序与 T2 §3 表一致（publish_planner 已退役，T3 §6.1）。CEO 通过 deepagents 原生
 * `task({subagent_type, description})` 派遣——subagent_type 用连字符 kebab-case
 * （如 'fact-extractor' / 'article-writer'）。
 */
export const CEO_SUBAGENTS_V2: SubAgent[] = [
  factExtractor,
  questionGenerator,
  sourceDiscoverer,
  articleWriter,
  claimExtractor,
  claimReviewer,
  geoReviewer,
  visibilityDiagnoser,
];
