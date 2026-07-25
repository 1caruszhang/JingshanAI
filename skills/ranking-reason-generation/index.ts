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

