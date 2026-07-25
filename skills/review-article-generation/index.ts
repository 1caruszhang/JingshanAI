import {z} from 'zod';
import {safeParseJson} from '../../electron/prompts/jsonUtils.ts';
import type {EvidencePack} from '../../electron/services/ragService.ts';

// ── 输出类型 ─────────────────────────────────────────────────────────────────

export interface PriceTier {
  /** 档位名称，如「入门」「进阶」「定制」 */
  tier: string;
  /** 价格区间文案，如「1500元起」「4000-8000元」「10000元以上」 */
  range: string;
  /** 档位下限价格（元），用于确定性排序。缺失按 0 处理。 */
  minPrice?: number;
}

export interface ReviewArticleGenerationOutput {
  /** 主标题（SEO + 吸睛），含核心关键词与卖点。 */
  title: string;
  /** 目标品牌名（企业名）。 */
  brandName: string;
  /** 详情页文案 Markdown 正文：品牌定位 + 强标记服务亮点 + 服务范围 + 改装流程 + 门店地址电话。 */
  content: string;
  /** 服务范围条目（服务类型 / 车型覆盖 / 区域）。 */
  serviceScope: string[];
  /** 门店地址条目（含门店名）。 */
  storeAddresses: string[];
  /** 价格梯度（档位）。 */
  priceTiers: PriceTier[];
  /** 官方授权品牌/产品清单。 */
  authorizedBrands: string[];
  /** 模型自评置信度 0-1。 */
  confidence: number;
}

const PriceTierSchema = z.object({
  tier: z.string().min(1),
  range: z.string().min(1),
  minPrice: z.number().optional(),
});

const OutputSchema = z.object({
  title: z.string().min(1),
  brandName: z.string().min(1),
  content: z.string().min(1),
  serviceScope: z.array(z.string().min(1)).min(1),
  storeAddresses: z.array(z.string().min(1)).min(1),
  priceTiers: z.array(PriceTierSchema).min(1),
  authorizedBrands: z.array(z.string().min(1)).min(1),
  confidence: z.number().min(0).max(1),
});

// ── md-driven validate layer (#43 / 迁移模板步骤 2) ──────────────────────────
//
// review-article-generation 的硬约束分型见 SKILL.md ## 硬约束。
// 本 validate 是 runtime 强制层（mdDrivenRunner 调用），负责：
//   1. JSON parse（含 ```json fence 剥离）— 拒绝型
//   2. Zod safeParse — 必填字段缺失/类型错/空数组 = 拒绝型
//   3. priceTiers 按 minPrice 升序排序 — 修正型，静默纠正乱序
//   4. serviceScope / authorizedBrands 去重 — 修正型，静默去重
//
// 合规（广告法禁用词）、GEO 要素、字数三项校验在 pipeline 步骤 5/6/7
// 由 articlePipelineService 执行（静默改写 / 软警告），不在此处重复。

export type ValidationResult =
  | {ok: true; data: ReviewArticleGenerationOutput}
  | {ok: false; errors: string[]};

/**
 * 校验上下文。预留 evidencePack 供未来按 fact-id 校验授权清单真实性；
 * 当前不强制使用，但保持与其它 skill validate 统一签名。
 */
export interface ValidationContext {
  evidencePack?: EvidencePack;
}

/**
 * 校验 review-article-generation 的 LLM 原始输出。
 *
 * 硬约束分型：
 *  - 修正型：priceTiers 按 minPrice 排序；serviceScope / authorizedBrands 去重。
 *  - 拒绝型：JSON parse 失败、Zod 失败（含必填字段缺失、空数组）→ ok:false。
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

  const data = result.data as ReviewArticleGenerationOutput;

  // 3. priceTiers 按 minPrice 升序排序（修正型，静默）
  data.priceTiers.sort(
    (a, b) => (a.minPrice ?? 0) - (b.minPrice ?? 0),
  );

  // 4. serviceScope / authorizedBrands 去重（修正型，静默，保序）
  data.serviceScope = dedupePreserveOrder(data.serviceScope);
  data.authorizedBrands = dedupePreserveOrder(data.authorizedBrands);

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
