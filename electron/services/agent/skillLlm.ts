/**
 * skillLlm.ts
 *
 * #135/T3c: 共享的「以 SKILL.md 为 system prompt 调 LLM」辅助。
 *
 * 抽出前，contentAgent.ts / reviewAgent.ts 各有一份字节级相同的 `callSkillLlm`
 * 副本（连同各自的 `loadSkillBody` / `safeParseJson` 本地副本）。本模块收敛为单一
 * 来源，供：
 *   - pipeline 的类型子序列（generateRankingSequence 等）逐步调用
 *   - contentAgent / reviewAgent 现有工具路径
 *   - 未来 T8/T9/T10 的子序列接入
 *
 * 复用既有 canonical utils：stripFrontmatter（prompts/loader）、safeParseJson
 * （prompts/jsonUtils），不再造第三份副本。
 */

import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {SystemMessage, HumanMessage} from '@langchain/core/messages';
import {createAgentModel} from './geoAgentModel.ts';
import {stripFrontmatter} from '../../prompts/loader.ts';
import {safeParseJson} from '../../prompts/jsonUtils.ts';

/** 读取技能 SKILL.md body（去除 YAML frontmatter）。 */
export function loadSkillBody(skillDir: string): string {
  const skillPath = join(process.cwd(), 'skills', skillDir, 'SKILL.md');
  const raw = readFileSync(skillPath, 'utf8');
  return stripFrontmatter(raw);
}

/**
 * 以技能 SKILL.md 作为 system prompt 调一次 LLM，返回 JSON parse 后的对象。
 *
 * system prompt = systemPromptExtra（可选，前置）+ SKILL.md body。返回值未做 Zod
 * 校验——调用方负责按 skill 的 outputSchema 校验（拒绝型/修正型硬约束）。
 *
 * @param args.skillDir skills/ 下的目录名（如 'ranking-theme-selection'）
 * @param args.systemPromptExtra 额外 system 文本，前置到 SKILL.md body 之前
 * @param args.userPrompt 用户消息（含 evidence pack / 品牌配置等上下文）
 * @returns 解析后的 JSON 对象，或 null（LLM 未返回合法 JSON）
 */
export async function callSkillLlm(args: {
  skillDir: string;
  systemPromptExtra?: string;
  userPrompt: string;
}): Promise<unknown> {
  const model = createAgentModel();
  const skillBody = loadSkillBody(args.skillDir);
  const systemText = args.systemPromptExtra
    ? `${args.systemPromptExtra}\n\n${skillBody}`
    : skillBody;

  const response = await model.invoke([
    new SystemMessage(systemText),
    new HumanMessage(args.userPrompt),
  ]);

  const text =
    typeof response.content === 'string'
      ? response.content
      : JSON.stringify(response.content);
  return safeParseJson(text);
}
