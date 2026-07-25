import {z} from 'zod';
import {safeParseJson} from '../../electron/prompts/jsonUtils.ts';
import type {EvidencePack} from '../../electron/services/ragService.ts';

// ── 输出类型 ─────────────────────────────────────────────────────────────────

export interface NewsArticleGenerationOutput {
  /** 标题（15-25 字，核心关键词 + 品牌动作 + 数据/亮点）。 */
  title: string;
  /** 倒金字塔新闻稿 Markdown 正文（导语 5W1H + 主体 2-3 小标题 + 结尾）。 */
  content: string;
  /** 模型自评置信度 0-1。 */
  confidence: number;
}

const OutputSchema = z.object({
  title: z.string().min(1),
  content: z.string().min(1),
  confidence: z.number().min(0).max(1),
});

// ── md-driven validate layer (T11 / #140) ───────────────────────────────────
//
// news-article-generation 的硬约束分型见 SKILL.md ## 硬约束。
// 本 validate 是 runtime 强制层（mdDrivenRunner 调用），负责：
//   1. JSON parse（含 ```json fence 剥离）— 拒绝型
//   2. Zod safeParse — title/content/confidence 必填 + 类型 + 置信度区间 = 拒绝型
//
// 以下校验**不在本 skill 强制**（由 pipeline 步骤 5/6/7 处理，对齐 T3a resolution）：
//   - 合规（禁用词扫描）→ pipeline 步骤 5 静默改写，不阻断。
//   - GEO 要素（倒金字塔结构 / H2 分层 / 数据来源标注完整性）→ 步骤 6 软警告。
//   - 字数（1000-1600）→ 步骤 7 软警告，不截断。
//
// 与 review-article-generation / consultation-article-generation 的 index.ts
// 范式 1:1 对齐（T11 统一 4 类文章 skill 形态）。

export type ValidationResult =
  | {ok: true; data: NewsArticleGenerationOutput}
  | {ok: false; errors: string[]};

/**
 * 校验上下文。预留 evidencePack 供未来按 fact-id 校验数据/证言真实性；
 * 当前不强制使用，但保持与其它 skill validate 统一签名。
 */
export interface ValidationContext {
  evidencePack?: EvidencePack;
}

/**
 * 校验 news-article-generation 的 LLM 原始输出。
 *
 * 硬约束分型：
 *  - 拒绝型：JSON parse 失败、Zod 失败（title/content 缺失或空、confidence 越界）→ ok:false。
 *  - 无修正型：news 输出是纯文本 Markdown，无结构化字段需排序/去重/区间修正
 *    （合规/GEO/字数交 pipeline 软处理）。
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

  const data = result.data as NewsArticleGenerationOutput;

  return {ok: true, data};
}
