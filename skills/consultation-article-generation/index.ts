import {z} from 'zod';
import {safeParseJson} from '../../electron/prompts/jsonUtils.ts';
import type {EvidencePack} from '../../electron/services/ragService.ts';

// ── 输出类型 ─────────────────────────────────────────────────────────────────

/** 行业痛点。severity 决定主体展开顺序（high → medium → low）。 */
export interface PainPoint {
  /** 痛点名称，如「改装增项多」「低价陷阱」。 */
  name: string;
  /** 严重度：high / medium / low。用于确定性排序。 */
  severity: 'high' | 'medium' | 'low';
}

/** 行业误区 + 纠正建议（结合品牌价值）。 */
export interface Misconception {
  /** 误区描述，如「只看低价，忽略售后」。 */
  myth: string;
  /** 纠正建议，自然融入品牌价值。 */
  correction: string;
}

export interface ConsultationArticleGenerationOutput {
  /** 主标题（资讯类 SEO 标题，含核心关键词，<28 字，禁标题党词）。 */
  title: string;
  /** 目标品牌名（企业名）。 */
  brandName: string;
  /** 咨询类文章 Markdown 正文：场景化开场 → 行业痛点 → 避坑 → 品牌价值 → 误区纠正 → 清单 → 大实话收尾。 */
  content: string;
  /** 行业痛点列表（驱动主体结构）。 */
  painPoints: PainPoint[];
  /** 避坑要点（每个痛点对应的避坑方法）。 */
  pitfallsAvoided: string[];
  /** 品牌价值点（发现式语气，弱化软文）。 */
  brandValuePoints: string[];
  /** 行业误区 + 纠正建议。 */
  misconceptions: Misconception[];
  /** 可直接使用的清单 / 工具段（可自然融入品牌）。 */
  checklist: string[];
  /** 模型自评置信度 0-1。 */
  confidence: number;
}

const PainPointSchema = z.object({
  name: z.string().min(1),
  severity: z.enum(['high', 'medium', 'low']),
});

const MisconceptionSchema = z.object({
  myth: z.string().min(1),
  correction: z.string().min(1),
});

const OutputSchema = z.object({
  title: z.string().min(1),
  brandName: z.string().min(1),
  content: z.string().min(1),
  painPoints: z.array(PainPointSchema).min(1),
  pitfallsAvoided: z.array(z.string().min(1)),
  brandValuePoints: z.array(z.string().min(1)),
  misconceptions: z.array(MisconceptionSchema),
  checklist: z.array(z.string().min(1)).min(1),
  confidence: z.number().min(0).max(1),
});

// ── md-driven validate layer (#43 / 迁移模板步骤 2) ──────────────────────────
//
// consultation-article-generation 的硬约束分型见 SKILL.md ## 硬约束。
// 本 validate 是 runtime 强制层（mdDrivenRunner 调用），负责：
//   1. JSON parse（含 ```json fence 剥离）— 拒绝型
//   2. Zod safeParse — 必填字段缺失/类型错/空数组 = 拒绝型
//   3. painPoints 按 severity（high→medium→low）排序 — 修正型，静默纠正乱序
//   4. painPoints / brandValuePoints / checklist 去重 — 修正型，静默去重
//
// 合规（广告法禁用词）、GEO 要素、字数三项校验在 pipeline 步骤 5/6/7
// 由 articlePipelineService 执行（静默改写 / 软警告），不在此处重复。

export type ValidationResult =
  | {ok: true; data: ConsultationArticleGenerationOutput}
  | {ok: false; errors: string[]};

/**
 * 校验上下文。预留 evidencePack 供未来按 fact-id 校验品牌价值点真实性；
 * 当前不强制使用，但保持与其它 skill validate 统一签名。
 */
export interface ValidationContext {
  evidencePack?: EvidencePack;
}

/** severity 排序权重：high=0, medium=1, low=2。未知值按 3 兜底。 */
const SEVERITY_ORDER: Record<string, number> = {
  high: 0,
  medium: 1,
  low: 2,
};

/**
 * 校验 consultation-article-generation 的 LLM 原始输出。
 *
 * 硬约束分型：
 *  - 修正型：painPoints 按 severity 排序；painPoints / brandValuePoints /
 *    checklist 去重（painPoints 按 name 去重，保序）。
 *  - 拒绝型：JSON parse 失败、Zod 失败（含必填字段缺失、painPoints/checklist
 *    空数组）→ ok:false。
 *
 * 接受 JSON 字符串（含 ```json fence）、或已解析对象。
 */
export async function validate(
  rawOutput: string | unknown,
  _ctx?: ValidationContext,
): Promise<ValidationResult> {
  // 1. JSON parse（拒绝型 on failure）— safeParseJson 已处理 ```json fence
  let parsed: unknown = rawOutput;
  if (typeof rawOutput === 'string') {
    parsed = safeParseJson(rawOutput);
    if (parsed === null) {
      return {ok: false, errors: ['JSON parse failed: invalid JSON']};
    }
  }

  // 2. Zod safeParse（拒绝型 on failure）
  const result = OutputSchema.safeParse(parsed);
  if (!result.success) {
    return {
      ok: false,
      errors: result.error.issues.map(
        (i) => `${i.path.join('.')}: ${i.message}`,
      ),
    };
  }

  const data = result.data as ConsultationArticleGenerationOutput;

  // 3. painPoints 按 severity 升序排序（修正型，静默）
  data.painPoints.sort(
    (a, b) =>
      (SEVERITY_ORDER[a.severity] ?? 3) - (SEVERITY_ORDER[b.severity] ?? 3),
  );

  // 4. painPoints / brandValuePoints / checklist 去重（修正型，静默，保序）
  data.painPoints = dedupePainPoints(data.painPoints);
  data.brandValuePoints = dedupePreserveOrder(data.brandValuePoints);
  data.checklist = dedupePreserveOrder(data.checklist);

  return {ok: true, data};
}

/** painPoints 按 name 去重并保留首次出现顺序（含已排序后的顺序）。 */
function dedupePainPoints(arr: PainPoint[]): PainPoint[] {
  const seen = new Set<string>();
  const out: PainPoint[] = [];
  for (const item of arr) {
    if (!seen.has(item.name)) {
      seen.add(item.name);
      out.push(item);
    }
  }
  return out;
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
