import {z} from 'zod';
import {chat} from '../../electron/services/llmService.ts';
import type {EvidencePack} from '../../electron/services/ragService.ts';

export interface RankingCriteriaGenerationInput {
  theme: string;
  evidencePack: EvidencePack;
}

export interface RankingCriterion {
  name: string;
  weight: number;
  description: string;
}

export interface RankingCriteriaGenerationOutput {
  criteria: RankingCriterion[];
}

const CriterionSchema = z.object({
  name: z.string().min(1),
  weight: z.number().min(0).max(1),
  description: z.string().min(1),
});

const OutputSchema = z.object({
  criteria: z.array(CriterionSchema).min(2).max(8),
});

const SYSTEM_PROMPT = `你是企业 GEO 排行榜评选标准设计师。你的任务是为给定的排行榜主题生成客观、可量化的评选标准。

要求：
1. 生成 3-6 个评选维度，每个维度包含名称（name）、权重（weight，所有维度权重之和为 1.0）、描述（description）。
2. 评选标准必须客观中性，不能带有倾向性或对特定企业有利。
3. 标准应可从公开信息或企业事实中验证。
4. 以 JSON 格式输出。`;

function formatEvidenceSummary(evidence: EvidencePack): string {
  return evidence.facts.length > 0
    ? `可用企业事实类型：${[...new Set(evidence.facts.map((f) => f.factType))].join('、')}`
    : '（暂无企业事实）';
}

export async function generateRankingCriteria(
  input: RankingCriteriaGenerationInput,
): Promise<RankingCriteriaGenerationOutput> {
  const userPrompt = `排行榜主题：${input.theme}

${formatEvidenceSummary(input.evidencePack)}

请生成评选标准，输出 JSON：
{
  "criteria": [
    {"name": "标准名称", "weight": 0.3, "description": "评选说明"}
  ]
}
注意：所有 weight 值之和必须等于 1.0`;

  const response = await chat(
    'ranking_article_generation',
    [
      {role: 'system', content: SYSTEM_PROMPT},
      {role: 'user', content: userPrompt},
    ],
    {responseFormat: 'json_object'},
  );

  const parsed = safeParseJson(response.content);
  if (!parsed) {
    throw new Error('排行榜评选标准生成模型返回了非法 JSON');
  }

  return OutputSchema.parse(parsed) as RankingCriteriaGenerationOutput;
}

function safeParseJson(text: string): unknown {
  const cleaned = text.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '');
  try {
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

// ── md-driven validate layer (T11 / #140) ───────────────────────────────────
//
// ranking-criteria-generation 的硬约束见 SKILL.md。本 validate 是 runtime 强制层
// （mdDrivenRunner 调用），负责：
//   1. JSON parse（含 ```json fence 剥离）— 拒绝型
//   2. Zod safeParse — criteria 2-8 条、每条 name/weight/description 非空、
//      weight ∈ [0,1] = 拒绝型
//
// 修正型：
//   - criteria 按 weight 降序排序（高权重优先，便于评审阅读）
//   - weight 总和归一化到 1.0（SYSTEM_PROMPT 要求之和=1.0；LLM 偶有漂移时静默纠正）
//
// 与 ranking-article-generation / review / consultation 的 validate 范式 1:1 对齐
// （T11 统一 4 类文章 skill 形态）。本 skill 是 T3a 确定性子序列的中间类型
// （第 2 步：评选标准），不是 self-contained 文章 skill，故无 scripts/references——
// 只补 validate 层。

export type ValidationResult =
  | {ok: true; data: RankingCriteriaGenerationOutput}
  | {ok: false; errors: string[]};

export interface ValidationContext {
  evidencePack?: EvidencePack;
}

/**
 * 校验 ranking-criteria-generation 的 LLM 原始输出。
 *
 * 硬约束分型：
 *  - 修正型：criteria 按 weight 降序；weight 总和归一化到 1.0（漂移容忍）。
 *  - 拒绝型：JSON parse 失败、Zod 失败（criteria <2 或 >8、weight 越界、字段空）→ ok:false。
 *
 * 接受 JSON 字符串（含 ```json fence）、或已解析对象。
 */
export async function validate(
  rawOutput: string | unknown,
  _ctx?: ValidationContext,
): Promise<ValidationResult> {
  let parsed: unknown = rawOutput;
  if (typeof rawOutput === 'string') {
    parsed = safeParseJson(rawOutput);
    if (parsed === null) {
      return {ok: false, errors: ['JSON parse failed: invalid JSON']};
    }
  }

  const result = OutputSchema.safeParse(parsed);
  if (!result.success) {
    return {
      ok: false,
      errors: result.error.issues.map(
        (i) => `${i.path.join('.')}: ${i.message}`,
      ),
    };
  }

  const data = result.data as RankingCriteriaGenerationOutput;

  // 修正型 1：criteria 按 weight 降序（高权重优先）
  data.criteria.sort((a, b) => b.weight - a.weight);

  // 修正型 2：weight 总和归一化到 1.0（LLM 漂移容忍，禁 0 除）
  const sum = data.criteria.reduce((acc, c) => acc + c.weight, 0);
  if (sum > 0 && Math.abs(sum - 1) > 1e-6) {
    for (const c of data.criteria) {
      c.weight = Math.round((c.weight / sum) * 1e6) / 1e6;
    }
  }

  return {ok: true, data};
}
