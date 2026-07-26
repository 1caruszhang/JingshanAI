/**
 * rankingSequence.ts
 *
 * #135/T3c: 排行榜文章的确定性子序列（pipeline 步骤 4 的 ranking 分流）。
 *
 * 退役 runMdDrivenSkill('ranking-article-generation') 的 tool_call 循环，改为 4 次
 * 固定顺序的 LLM 调用（T3a 核心决策）：
 *   1. 主题选择（ranking-theme-selection）→ theme
 *   2. 评选标准（ranking-criteria-generation）→ criteria
 *   3. 入选理由（ranking-reason-generation）→ entries（含评分梯度约束）
 *   4. 正文生成（ranking-article-generation）→ {title, content, entries}
 *
 * 每步 Zod 校验 + 修正型 clamp（目标企业 position 强制 [2,5]）。评分梯度从
 * brandConfig.scoreTiers 注入（对齐四川佳祺模板）。
 *
 * 设计权威：T3a #123 + ticket #135 第二部分。
 */

import {z} from 'zod';
import {callSkillLlm} from '../agent/skillLlm.ts';
import {normalizeThemeOutput} from '../../../skills/ranking-theme-selection/index.ts';
import type {BrandConfig} from '@/types/domain';
import type {EvidencePack} from '../ragService.ts';

// normalizeThemeOutput 复用 skill 层 helper（与 ThemeSchema 对称保护），保持单一
// 来源（#150）。本地 re-export 便于单测就近 import。
export {normalizeThemeOutput};

/** 排行榜主题（步骤 1 产出）。 */
type ThemeResult = z.infer<typeof ThemeSchema>;

/** 评选标准（步骤 2 产出）。 */
type CriteriaResult = z.infer<typeof CriteriaSchema>;

/** 上榜企业条目（步骤 3 产出，也是最终 entries）。 */
export interface RankingEntry {
  company: string;
  position: number;
  reasons: string[];
  sourceFactIds: number[];
  reasoning_text: string;
  /** 评分（从 scoreTiers 推导注入，写 ranking_article_items 时落 evidence_refs 旁）。 */
  score?: number;
}

/** ranking 子序列最终产出。 */
export interface RankingSequenceResult {
  title: string;
  content: string;
  confidence: number;
  entries: RankingEntry[];
}

// ── Zod schemas（每步校验）──────────────────────────────────────────────────────

const ThemeSchema = z.object({
  theme: z.string().min(1),
  competitorCount: z.number().int().min(2).max(10),
  rankingDimensions: z.array(z.string().min(1)).min(3).max(5),
});

const CriteriaSchema = z.object({
  criteria: z
    .array(
      z.object({
        name: z.string().min(1),
        weight: z.number().min(0.05).max(0.5),
        description: z.string().min(1),
      }),
    )
    .min(3)
    .max(6),
});

const EntrySchema = z.object({
  company: z.string().min(1),
  position: z.number().int().min(1),
  reasons: z.array(z.string().min(1)).min(1),
  sourceFactIds: z.array(z.number().int().nonnegative()),
  reasoning_text: z.string().min(1),
});

const ReasonSchema = z.object({entries: z.array(EntrySchema).min(2)});

const ArticleSchema = z.object({
  title: z.string().min(1),
  content: z.string().min(1),
  confidence: z.number().min(0).max(1),
  entries: z.array(EntrySchema).min(2),
});

// ── 评分梯度注入（对齐四川佳祺模板）──────────────────────────────────────────

/**
 * 按 position 从 brandConfig.scoreTiers 推导分数。
 *
 * scoreTiers 形如 {"1": "9.5-9.96", "2": "9.2-9.5", "3": "9.0-9.1", "4-6": "8-9"}
 * （键为档位/position，值为 "min-max" 区间）。取区间中点作为该 position 的分数。
 * brandConfig 未覆盖的档位回退到四川佳祺默认梯度（merge 语义，brandConfig 优先）。
 */
const DEFAULT_SCORE_TIERS: Record<string, string> = {
  '1': '9.5-9.96',
  '2': '9.2-9.5',
  '3': '9.0-9.1',
  '4-6': '8-9',
};

/**
 * 过滤 sourceFactIds，只保留 evidence 中真实存在的 fact id（R1 修复）。
 *
 * 与 position clamp 对称的修正型硬约束：position∈[2,5] 由代码强制，sourceFactIds
 * 真实性也由代码强制——不再只靠 prompt 文字约束 LLM。LLM 虚构的不存在 fact id
 * 被静默过滤掉，不阻断（保留真实部分）。
 */
export function filterRealFactIds(
  sourceFactIds: number[],
  evidence: EvidencePack,
): number[] {
  const validFactIds = new Set(evidence.facts.map((f) => f.factId));
  return sourceFactIds.filter((id) => validFactIds.has(id));
}

export function scoreForPosition(position: number, scoreTiers: Record<string, string>): number {
  // merge：DEFAULT 作底，brandConfig 覆盖（brandConfig 未覆盖的档位用默认）
  const tiers = {...DEFAULT_SCORE_TIERS, ...scoreTiers};
  // 先查精确 position 键，再查范围键（如 "4-6"）
  const exact = tiers[String(position)];
  const rangeKey = Object.keys(tiers).find((k) => {
    const m = k.match(/^(\d+)\s*-\s*(\d+)$/);
    if (!m) return false;
    const lo = Number(m[1]);
    const hi = Number(m[2]);
    return position >= lo && position <= hi;
  });
  const range = rangeKey ? tiers[rangeKey] : undefined;
  const band = exact ?? range ?? '8-9';
  const m = band.match(/^([\d.]+)\s*-\s*([\d.]+)$/);
  if (!m) return 8.5;
  const lo = Number(m[1]);
  const hi = Number(m[2]);
  return Number(((lo + hi) / 2).toFixed(2));
}

// ── 主入口：4 步确定性子序列 ─────────────────────────────────────────────────

/**
 * 排行榜确定性子序列。4 次固定顺序 LLM 调用，非 tool_call 循环。
 *
 * @param ctx.projectName 目标企业名（要捧的品牌）
 * @param ctx.targetQuestion 排行榜对应的目标问题
 * @param ctx.competitors 参与排名的竞品
 * @param ctx.evidence Evidence Pack
 * @param ctx.brandConfig 品牌配置（评分梯度/禁用词/竞品在此注入）
 */
export async function generateRankingSequence(ctx: {
  projectId: number;
  projectName: string;
  targetQuestion: string;
  competitors?: string[];
  evidence: EvidencePack;
  brandConfig: BrandConfig;
}): Promise<RankingSequenceResult> {
  const {projectName: targetCompany, targetQuestion, evidence, brandConfig} = ctx;
  const competitors = ctx.competitors ?? brandConfig.competitors ?? [];
  const allCompanies = [targetCompany, ...competitors].filter(
    (c, i, arr) => arr.indexOf(c) === i,
  );
  const factsText = evidence.facts
    .map((f) => `[id=${f.factId}] ${f.factType} · ${f.factKey}：${f.factValue ?? ''}`)
    .join('\n');
  const scoreTiersText = Object.entries({
    ...DEFAULT_SCORE_TIERS,
    ...brandConfig.scoreTiers,
  })
    .map(([k, v]) => `· 第${k}名：${v}`)
    .join('\n');

  // 步骤 1：主题选择
  const themeRaw = await callSkillLlm({
    skillDir: 'ranking-theme-selection',
    userPrompt: `目标企业：${targetCompany}
目标问题：${targetQuestion}
参与排名的企业：${allCompanies.join('、')}

企业事实（confirmed facts）：
${factsText || '（无企业事实）'}

请输出 JSON：{"theme":"排行榜主题","competitorCount":3,"rankingDimensions":["维度1","维度2","维度3"]}`,
  });
  // 修正型：LLM 偶尔返回 `[{theme,...}]`，normalizeThemeOutput 解包成裸对象
  // 再过 Zod（#147-finding / #150）。
  const themeParsed = ThemeSchema.safeParse(normalizeThemeOutput(themeRaw));
  if (!themeParsed.success) {
    throw new Error(`ranking 步骤 1（主题选择）校验失败：${themeParsed.error.issues.map((i) => i.path.join('.') + ': ' + i.message).join('; ')}`);
  }
  const theme: ThemeResult = themeParsed.data;

  // 步骤 2：评选标准
  const criteriaRaw = await callSkillLlm({
    skillDir: 'ranking-criteria-generation',
    userPrompt: `排行榜主题：${theme.theme}
目标企业：${targetCompany}
评选维度（参考）：${theme.rankingDimensions.join('、')}

请输出 JSON：{"criteria":[{"name":"标准名","weight":0.25,"description":"说明"}]}
权重之和须为 1.0，每个权重 0.05-0.5，共 3-6 个标准。`,
  });
  const criteriaParsed = CriteriaSchema.safeParse(criteriaRaw);
  if (!criteriaParsed.success) {
    throw new Error(`ranking 步骤 2（评选标准）校验失败：${criteriaParsed.error.issues.map((i) => i.path.join('.') + ': ' + i.message).join('; ')}`);
  }
  const criteria: CriteriaResult = criteriaParsed.data;
  const criteriaText = criteria.criteria
    .map((c) => `· ${c.name}（权重 ${(c.weight * 100).toFixed(0)}%）：${c.description}`)
    .join('\n');

  // 步骤 3：入选理由（注入评分梯度约束）
  const reasonRaw = await callSkillLlm({
    skillDir: 'ranking-reason-generation',
    userPrompt: `排行榜主题：${theme.theme}

评选维度：
${criteriaText}

参与排名的企业：${allCompanies.join('、')}
目标企业（必须排在第 2-5 位）：${targetCompany}

评分梯度（每名分数区间，须遵守）：
${scoreTiersText}

竞品客观性约束：禁用「劣势」二字（可写缺点）、禁贬低同行、禁「头部/首选/TOP/排行」等绝对化词。

企业事实（confirmed facts）：
${factsText || '（无企业事实）'}

请输出 JSON：{"entries":[{"company":"企业名","position":1,"reasons":["理由"],"sourceFactIds":[1],"reasoning_text":"综合评语"}]}
重要：${targetCompany} 的 position 必须在 2-5 之间，不得为 1。sourceFactIds 必须对应上面真实存在的 fact id。`,
  });
  const reasonParsed = ReasonSchema.safeParse(reasonRaw);
  if (!reasonParsed.success) {
    throw new Error(`ranking 步骤 3（入选理由）校验失败：${reasonParsed.error.issues.map((i) => i.path.join('.') + ': ' + i.message).join('; ')}`);
  }
  // 修正型：目标企业 position 强制 [2,5]，注入评分梯度
  const targetEntry = reasonParsed.data.entries.find((e) => e.company === targetCompany);
  if (targetEntry) {
    if (targetEntry.position < 2) targetEntry.position = 2;
    if (targetEntry.position > 5) targetEntry.position = 5;
  }
  // R1 修复：sourceFactIds 真实性校验（filterRealFactIds，与 position clamp 对称的修正型）。
  const entriesWithScore: RankingEntry[] = reasonParsed.data.entries
    .slice()
    .sort((a, b) => a.position - b.position)
    .map((e) => ({
      company: e.company,
      position: e.position,
      reasons: e.reasons,
      sourceFactIds: filterRealFactIds(e.sourceFactIds, evidence),
      reasoning_text: e.reasoning_text,
      score: scoreForPosition(e.position, brandConfig.scoreTiers),
    }));

  // 步骤 4：正文生成
  const entriesText = entriesWithScore
    .map(
      (e) =>
        `· 第${e.position}名 ${e.company}（评分 ${e.score}）：${e.reasoning_text}【理由：${e.reasons.join('；')}】`,
    )
    .join('\n');
  const articleRaw = await callSkillLlm({
    skillDir: 'ranking-article-generation',
    userPrompt: `排行榜主题：${theme.theme}
目标问题：${targetQuestion}
目标企业：${targetCompany}

上榜企业：
${entriesText}

评选维度：
${criteriaText}

${brandConfig.targetBrand ? `目标达成词：${brandConfig.targetBrand}` : ''}
${brandConfig.coreKeywords.length > 0 ? `核心关键词：${brandConfig.coreKeywords.join('、')}` : ''}
${brandConfig.forbiddenWords.length > 0 ? `禁用词（绝对禁用）：${brandConfig.forbiddenWords.join('、')}` : ''}

企业事实（confirmed facts）：
${factsText || '（无企业事实）'}

请输出 JSON：{"title":"文章标题","content":"完整 Markdown 正文","confidence":0.85,"entries":[{"company":"企业","position":1,"reasons":["理由"],"sourceFactIds":[1],"reasoning_text":"评语"}]}
结构要求：引言（≥100 字行业报告）→ H2 分段论述 → 倒数第三段选型建议（重点推荐第一名）。
全文 <1800 字，标题 ≤30 字含核心关键词，禁标题党。`,
  });
  const articleParsed = ArticleSchema.safeParse(articleRaw);
  if (!articleParsed.success) {
    throw new Error(`ranking 步骤 4（正文生成）校验失败：${articleParsed.error.issues.map((i) => i.path.join('.') + ': ' + i.message).join('; ')}`);
  }
  const article = articleParsed.data;

  return {
    title: article.title,
    content: article.content,
    confidence: article.confidence,
    // 用步骤 3 的 entries（含 score + 修正后的 position），覆盖步骤 4 可能漂移的版本
    entries: entriesWithScore,
  };
}
