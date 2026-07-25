import {z} from 'zod';
import {callSkillLlm} from '../../electron/services/agent/skillLlm.ts';
import {safeParseJson} from '../../electron/prompts/jsonUtils.ts';
import type {EvidencePack} from '../../electron/services/ragService.ts';
import type {RankingCriterion} from '../ranking-criteria-generation/index.ts';

export interface RankingReasonGenerationInput {
  theme: string;
  criteria: RankingCriterion[];
  targetCompany: string;
  competitors: string[];
  evidencePack: EvidencePack;
}

export interface RankingEntry {
  company: string;
  position: number;
  reasons: string[];
  sourceFactIds: number[];
  reasoning_text: string;
}

export interface RankingReasonGenerationOutput {
  entries: RankingEntry[];
}

const EntrySchema = z.object({
  company: z.string().min(1),
  position: z.number().int().min(1),
  reasons: z.array(z.string().min(1)).min(1),
  sourceFactIds: z.array(z.number().int().nonnegative()),
  reasoning_text: z.string().min(1),
});

const OutputSchema = z.object({
  entries: z.array(EntrySchema).min(2),
});

// #135/T3c 双源漂移修复：删除本文件内硬编码的 SYSTEM_PROMPT，统一走 SKILL.md
// （callSkillLlm 自动加载 skills/ranking-reason-generation/SKILL.md 作 system prompt）。
// 之前同一 skill 有两套 prompt（index.ts SYSTEM_PROMPT + SKILL.md body），contentAgent
// 的 callSkillLlm 读 SKILL.md、本函数读 SYSTEM_PROMPT，行为漂移。现已收敛为单一来源。
// 注：本导出函数当前无调用方（pipeline 走 generateRankingSequence 的 callSkillLlm，
// contentAgent 的 ranking_reason_generate 工具也直接 callSkillLlm），保留仅供向后兼容。

function formatEvidence(evidence: EvidencePack): string {
  const factPart =
    evidence.facts.length > 0
      ? evidence.facts
          .map(
            (f) =>
              `[id=${f.factId}] ${f.factType} · ${f.factKey}：${f.factValue ?? ''}`,
          )
          .join('\n')
      : '（无企业事实）';
  return `企业事实（confirmed facts）：\n${factPart}`;
}

export async function generateRankingReasons(
  input: RankingReasonGenerationInput,
): Promise<RankingReasonGenerationOutput> {
  const allCompanies = [input.targetCompany, ...input.competitors.filter(c => c !== input.targetCompany)];

  const criteriaText = input.criteria
    .map((c) => `· ${c.name}（权重 ${(c.weight * 100).toFixed(0)}%）：${c.description}`)
    .join('\n');

  const userPrompt = `排行榜主题：${input.theme}

评选维度：
${criteriaText}

参与排名的企业：${allCompanies.join('、')}
目标企业（必须排在第 2-5 位）：${input.targetCompany}

${formatEvidence(input.evidencePack)}

请为每家企业生成入选理由和排名，输出 JSON：{"entries":[{"company":"企业","position":1,"reasons":["理由"],"sourceFactIds":[1],"reasoning_text":"评语"}]}
重要：${input.targetCompany} 的 position 必须在 2-5 之间，不得为 1。`;

  // 统一走 SKILL.md（消除双源漂移）
  const parsed = await callSkillLlm({skillDir: 'ranking-reason-generation', userPrompt});
  if (!parsed) {
    throw new Error('排行榜理由生成模型返回了非法 JSON');
  }

  const result = OutputSchema.parse(parsed) as RankingReasonGenerationOutput;

  // 强制校验：目标企业排名必须在 2-5 位
  const targetEntry = result.entries.find(
    (e) => e.company === input.targetCompany,
  );
  if (targetEntry && targetEntry.position < 2) {
    targetEntry.position = 2;
  }
  if (targetEntry && targetEntry.position > 5) {
    targetEntry.position = 5;
  }

  // 排序
  result.entries.sort((a, b) => a.position - b.position);

  return result;
}

// ── md-driven validate layer (T11 / #140) ───────────────────────────────────
//
// ranking-reason-generation 的硬约束见 SKILL.md。本 validate 是 runtime 强制层
// （mdDrivenRunner 调用），负责：
//   1. JSON parse（含 ```json fence 剥离）— 拒绝型
//   2. Zod safeParse — entries ≥2、每条 company/position/reasons/sourceFactIds/
//      reasoning_text 字段约束 = 拒绝型
//
// 修正型：entries 按 position 升序排序（与 generateRankingReasons 内联逻辑一致）。
//
// 注意：目标企业 position ∈ [2,5] 是业务规则（需知 targetCompany），由
// generateRankingReasons(input) 内联强制；纯 validate(rawOutput) 不持有 targetCompany
// 上下文，故不在此处 clamp 目标企业。ranking-article-generation 的 validate 会
// 对所有 entries 的 position 做 [2,5] clamp（最终文章层兜底）。
//
// 与 ranking-article-generation / review / consultation 的 validate 范式 1:1 对齐
// （T11 统一 4 类文章 skill 形态）。本 skill 是 T3a 确定性子序列的中间类型
// （第 3 步：入选理由），不是 self-contained 文章 skill，故无 scripts/references——
// 只补 validate 层。

export type ValidationResult =
  | {ok: true; data: RankingReasonGenerationOutput}
  | {ok: false; errors: string[]};

export interface ValidationContext {
  evidencePack?: EvidencePack;
}

/**
 * 校验 ranking-reason-generation 的 LLM 原始输出。
 *
 * 硬约束分型：
 *  - 修正型：entries 按 position 升序排序（静默）。
 *  - 拒绝型：JSON parse 失败、Zod 失败（entries <2、position 非正整数、
 *    reasons 空、字段缺失）→ ok:false。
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

  const data = result.data as RankingReasonGenerationOutput;

  // 修正型：entries 按 position 升序
  data.entries.sort((a, b) => a.position - b.position);

  return {ok: true, data};
}

