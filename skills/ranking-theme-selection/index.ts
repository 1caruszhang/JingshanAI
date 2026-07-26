import {z} from 'zod';
import {chat} from '../../electron/services/llmService.ts';
import type {EvidencePack} from '../../electron/services/ragService.ts';

export interface RankingThemeSelectionInput {
  projectName: string;
  targetQuestion: string;
  evidencePack: EvidencePack;
}

export interface RankingThemeSelectionOutput {
  theme: string;
  competitorCount: number;
  rankingDimensions: string[];
}

const OutputSchema = z.object({
  theme: z.string().min(1),
  // competitorCount 区间由 validate 层 clamp 到 [2,10]（修正型），故 Zod 只校验
  // 是正整数（min 1），把 >10 的越界值留给 validate 静默修正而非拒绝。
  competitorCount: z.number().int().min(1),
  rankingDimensions: z.array(z.string().min(1)).min(2),
});

/**
 * 修正型：LLM 偶尔把主题对象包成单元素数组返回（如
 * `[{theme, competitorCount, rankingDimensions}]`），导致 `z.object` 直接判
 * `Expected object, received array`（#147-finding）。本 helper 在 Zod 解析前
 * 把这种单元素数组解包成裸对象，对齐 schema 与 LLM 实际输出格式。
 *
 * 适配规则（保守，不静默吞垃圾）：
 *  - 裸对象（非数组）→ 原样返回（fast-path）。
 *  - 长度=1 的数组，且其首元素是含 `theme` 字段的对象 → 返回该首元素。
 *  - 其余（空数组、≥2 元素、首元素非对象/无 theme）→ 原样返回，交给 Zod
 *    以清晰错误拒绝（不静默 accept）。
 */
export function normalizeThemeOutput(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  if (raw.length !== 1) return raw;
  const first = raw[0];
  if (
    first !== null &&
    typeof first === 'object' &&
    'theme' in (first as Record<string, unknown>)
  ) {
    return first;
  }
  return raw;
}

const SYSTEM_PROMPT = `你是企业 GEO 排行榜内容策划师。基于目标问题与企业信息，确定最合适的排行榜主题与评选维度。

要求：
1. theme：排行榜的核心主题，简洁有力（如"国内 TOP 5 数字营销服务商"），需贴合目标问题的搜索意图。
2. competitorCount：建议上榜企业数量（含目标企业），2-10 个。
3. rankingDimensions：3-5 个核心评选维度名称（如"服务能力"、"客户案例"、"价格竞争力"等）。
4. 以 JSON 格式输出。`;

function formatEvidence(evidence: EvidencePack): string {
  const factPart =
    evidence.facts.length > 0
      ? evidence.facts
          .slice(0, 8)
          .map((f) => `· ${f.factType}：${f.factKey} = ${f.factValue ?? ''}`)
          .join('\n')
      : '（暂无企业事实）';
  return `企业核心事实：\n${factPart}`;
}

export async function selectRankingTheme(
  input: RankingThemeSelectionInput,
): Promise<RankingThemeSelectionOutput> {
  const userPrompt = `项目（目标企业）：${input.projectName}
目标问题：${input.targetQuestion}

${formatEvidence(input.evidencePack)}

请确定排行榜主题，输出 JSON：
{
  "theme": "排行榜主题",
  "competitorCount": 5,
  "rankingDimensions": ["维度1", "维度2", "维度3"]
}`;

  const response = await chat(
    'ranking_theme_selection',
    [
      {role: 'system', content: SYSTEM_PROMPT},
      {role: 'user', content: userPrompt},
    ],
    {responseFormat: 'json_object'},
  );

  const parsed = safeParseJson(response.content);
  if (!parsed) {
    throw new Error('排行榜主题选择模型返回了非法 JSON');
  }

  // 修正型：LLM 偶尔返回 `[{theme,...}]`，normalize 后再过 Zod（#147-finding / #150）。
  return OutputSchema.parse(normalizeThemeOutput(parsed)) as RankingThemeSelectionOutput;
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
// ranking-theme-selection 的硬约束见 SKILL.md。本 validate 是 runtime 强制层
// （mdDrivenRunner 调用），负责：
//   1. JSON parse（含 ```json fence 剥离）— 拒绝型
//   2. Zod safeParse — theme 必填、competitorCount 2-10 整数、
//      rankingDimensions ≥2 条非空 = 拒绝型
//
// 修正型：competitorCount 越界 clamp 到 [2,10]（对齐 SKILL.md outputSchema 区间）。
//
// 与 ranking-article-generation / review / consultation 的 validate 范式 1:1 对齐
// （T11 统一 4 类文章 skill 形态）。本 skill 是 T3a 确定性子序列的中间类型
// （第 1 步：主题选择），不是 self-contained 文章 skill，故无 scripts/references——
// 只补 validate 层。

export type ValidationResult =
  | {ok: true; data: RankingThemeSelectionOutput}
  | {ok: false; errors: string[]};

export interface ValidationContext {
  evidencePack?: EvidencePack;
}

/**
 * 校验 ranking-theme-selection 的 LLM 原始输出。
 *
 * 硬约束分型：
 *  - 修正型：competitorCount 越界静默 clamp 到 [2,10]。
 *  - 拒绝型：JSON parse 失败、Zod 失败（theme 缺失、competitorCount 非整数、
 *    rankingDimensions <2 条）→ ok:false。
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

  // 修正型：LLM 偶尔返回 `[{theme,...}]`，normalize 后再过 Zod（#147-finding / #150）。
  const result = OutputSchema.safeParse(normalizeThemeOutput(parsed));
  if (!result.success) {
    return {
      ok: false,
      errors: result.error.issues.map(
        (i) => `${i.path.join('.')}: ${i.message}`,
      ),
    };
  }

  const data = result.data as RankingThemeSelectionOutput;

  // competitorCount 越界 clamp（修正型，静默）——Zod 已限 [2,10]，此处幂等保险。
  if (data.competitorCount < 2) data.competitorCount = 2;
  else if (data.competitorCount > 10) data.competitorCount = 10;

  return {ok: true, data};
}
