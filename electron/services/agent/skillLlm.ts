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
import {extractTextContent} from './replyFilter.ts';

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

  // #147-finding / #151: DeepSeek thinking 模式（DEEPSEEK_DEEP_THINKING=true）下
  // LangChain ChatOpenAI 返回的 AIMessage.content 是 content blocks 数组
  // `[{type:'reasoning', reasoning:'...'}, {type:'text', text:'...'}]`，不是纯字符串。
  // 旧实现走 `typeof === 'string' ? : JSON.stringify(content)`，把整个 blocks 数组
  // stringify 喂给 safeParseJson —— news/review/consultation 拿到 obj.content===undefined
  // （空），ranking 主题被 Zod 判 `Expected object, received array`，#147 e2e 四类全挂。
  // 改走 extractTextContent（replyFilter.ts），与 geoAgentDeepAgentRuntime 一致——
  // 只拼接 {type:'text'} block 的 text 字段。
  const text = extractTextContent(response.content);
  return safeParseJson(text);
}
