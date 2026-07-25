import {z} from 'zod';
import {chat} from '../../electron/services/llmService.ts';
import type {RankingEntry} from '../ranking-reason-generation/index.ts';

export interface RankingArticlePlanningInput {
  theme: string;
  entries: RankingEntry[];
  targetQuestion: string;
}

export interface RankingArticlePlanningOutput {
  outline: string;
  structure: string[];
}

const OutputSchema = z.object({
  outline: z.string().min(1),
  structure: z.array(z.string().min(1)).min(2),
});

const SYSTEM_PROMPT = `你是企业 GEO 排行榜文章规划师。基于已生成的排行榜数据，设计一篇适合生成式引擎摘要的排行榜文章结构。

要求：
1. outline：详细的 Markdown 大纲，包含完整标题层级和每节要点。
2. structure：文章各节的标题列表（顶层章节）。
3. 文章结构应符合 GEO 优化原则：开门见山、结论前置、使用列表与表格。
4. 以 JSON 格式输出。`;

export async function planRankingArticle(
  input: RankingArticlePlanningInput,
): Promise<RankingArticlePlanningOutput> {
  const entriesSummary = input.entries
    .map(
      (e) =>
        `第 ${e.position} 名：${e.company}（${e.reasons.slice(0, 2).join('、')}）`,
    )
    .join('\n');

  const userPrompt = `排行榜主题：${input.theme}
目标问题：${input.targetQuestion}

排行榜数据摘要：
${entriesSummary}

请设计文章结构，输出 JSON：
{
  "outline": "# 标题\\n## 引言\\n## TOP N 排行榜\\n### 第 1 名...",
  "structure": ["引言", "排行榜概览", "详细评析", "总结建议"]
}`;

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
    throw new Error('排行榜文章规划模型返回了非法 JSON');
  }

  return OutputSchema.parse(parsed) as RankingArticlePlanningOutput;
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
// ranking-article-planning 的硬约束见 SKILL.md。本 validate 是 runtime 强制层
// （mdDrivenRunner 调用），负责：
//   1. JSON parse（含 ```json fence 剥离）— 拒绝型
//   2. Zod safeParse — outline 必填、structure ≥2 项非空 = 拒绝型
//
// 修正型：structure 去重保序（LLM 偶发重复章节标题时静默去重）。
//
// 与 ranking-article-generation / review / consultation 的 validate 范式 1:1 对齐
// （T11 统一 4 类文章 skill 形态）。本 skill 是 T3a 确定性子序列的中间类型
// （第 4 步前置：大纲规划），不是 self-contained 文章 skill，故无 scripts/references——
// 只补 validate 层。

export type ValidationResult =
  | {ok: true; data: RankingArticlePlanningOutput}
  | {ok: false; errors: string[]};

export interface ValidationContext {
  evidencePack?: never;
}

/**
 * 校验 ranking-article-planning 的 LLM 原始输出。
 *
 * 硬约束分型：
 *  - 修正型：structure 去重保序（重复章节标题静默合并）。
 *  - 拒绝型：JSON parse 失败、Zod 失败（outline 缺失、structure <2 项）→ ok:false。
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

  const data = result.data as RankingArticlePlanningOutput;

  // 修正型：structure 去重保序
  data.structure = dedupePreserveOrder(data.structure);

  return {ok: true, data};
}

/** 去重并保留首次出现顺序。 */
function dedupePreserveOrder(arr: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of arr) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}
