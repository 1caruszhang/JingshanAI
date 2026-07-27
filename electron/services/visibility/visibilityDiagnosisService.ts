/**
 * visibilityDiagnosisService.ts
 *
 * 可见性维度诊断：对一条已完成（status='done'）的 visibility_check 做二次解读。
 *
 * visibility_checker.ts 只产布尔结论（mentioned/cited）+ 答案全文 + 引用 URL，
 * 不做维度评分。本 service 在那之上读 answer_text + citation_urls + brandConfig
 * .coreKeywords，调一次 LLM（role='visibility_check'，复用豆包路由）产出 4 维
 * 加权评分 + perKeyword 命中细节 + 可执行建议。
 *
 * 设计：
 *   - **不写库**。诊断是对源数据的临时解读，每次现算；避免污染 visibility_checks
 *     的 schema（已历经 v1.4.3 / T5 / status 三轮演进）。
 *   - 复用 chat() + Zod + safeParseJson 的成熟 LLM service 写法（参照
 *     geoReviewService.ts）。answer_text 为空时短路返回全 0 + riskWarning，不调
 *     LLM。
 *   - 报告 skill（/visibility-report）通过 IPC 实时调本 service 拿诊断渲染 HTML。
 */

import {z} from 'zod';
import {chat} from '../llmService.ts';
import {getDb} from '../../db/connection.ts';
import {safeParseJson} from '../../prompts/jsonUtils.ts';
import {getBrandConfig} from '../brandConfigService.ts';
import type {
  VisibilityDiagnosis,
  VisibilityKeywordDiagnosis,
  VisibilityKeywordPosition,
  VisibilitySentiment,
} from '@/types/domain';

/** visibility_checks 表行（仅取诊断需要的列）。 */
interface VisibilityCheckRow {
  id: number;
  project_id: number | null;
  answer_text: string | null;
  citation_urls_json: string | null;
  published_url: string | null;
  status: string | null;
}

const SYSTEM_PROMPT = `你是一名 AI 搜索可见性诊断助手。给定 AI 搜索引擎（豆包）针对某文章 URL 的搜索答案文本、引用 URL 列表、目标品牌词列表，从 4 个维度评估该文章 / 品牌在 AI 答案中的可见性表现。

评估维度：
1. 品牌词命中（mentionCoverage, 0-100）：coreKeywords 中有多少出现在 answerText 里，按命中率打分。
2. 品牌词位置（positionScore, 0-100）：命中的品牌词出现在答案的什么位置——前 100 字（满分）、前 300 字（高分）、全文其他位置（中等）。GEO 视角下 AI 引用倾向引用开头。
3. 上下文情感（sentimentScore, 0-100）：品牌词出现处的上下文是正面 / 中性 / 负面。正面得高分，负面扣分。
4. 引用质量（citationScore, 0-100）：citationUrls 是否包含项目发布链接（publishedUrl）、是否来自权威源。

perKeyword 数组：每个 coreKeyword 一条，记录 hit / position / contextSentiment / snippet（品牌词出现处上下文片段，≤ 80 字）。

overallScore = (mentionCoverage + positionScore + sentimentScore + citationScore) / 4，0-100。

只输出 JSON，不要其他文本。`;

const KeywordSchema = z.object({
  keyword: z.string(),
  hit: z.boolean(),
  position: z.enum(['first_100', 'first_300', 'full', 'none']),
  contextSentiment: z.enum(['positive', 'neutral', 'negative']),
  snippet: z.string(),
});

const OutputSchema = z.object({
  mentionCoverage: z.number().min(0).max(100),
  positionScore: z.number().min(0).max(100),
  sentimentScore: z.number().min(0).max(100),
  citationScore: z.number().min(0).max(100),
  perKeyword: z.array(KeywordSchema),
  suggestions: z.array(z.string()),
  riskWarnings: z.array(z.string()),
});

/** LLM 响应解析后的中间结构（不含 visibilityCheckId / overallScore）。 */
type ParsedDiagnosis = z.infer<typeof OutputSchema>;

function parseCitationUrls(json: string | null): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((u): u is string => typeof u === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * answer_text 为空时的短路诊断：全 0 评分 + 风险提示，不调 LLM。
 * 避免对空答案浪费 token，且让报告能展示"未产出答案"这一明确状态。
 */
function emptyDiagnosis(
  visibilityCheckId: number,
  coreKeywords: string[],
  reason: string,
): VisibilityDiagnosis {
  return {
    visibilityCheckId,
    overallScore: 0,
    mentionCoverage: 0,
    positionScore: 0,
    sentimentScore: 0,
    citationScore: 0,
    perKeyword: coreKeywords.map<VisibilityKeywordDiagnosis>((keyword) => ({
      keyword,
      hit: false,
      position: 'none',
      contextSentiment: 'neutral',
      snippet: '',
    })),
    suggestions: [],
    riskWarnings: [reason],
  };
}

function buildUserPrompt(
  coreKeywords: string[],
  answerText: string,
  citationUrls: string[],
  publishedUrl: string,
): string {
  return `品牌词列表：${coreKeywords.join('、') || '（未配置）'}

答案文本：
${answerText}

引用 URL：
${citationUrls.join('\n') || '（无）'}

发布链接：${publishedUrl || '（未知）'}

请按 4 个维度评估可见性，并为每个品牌词输出命中细节。输出 JSON：
{
  "mentionCoverage": 0-100,
  "positionScore": 0-100,
  "sentimentScore": 0-100,
  "citationScore": 0-100,
  "perKeyword": [
    {"keyword": "...", "hit": true|false, "position": "first_100|first_300|full|none", "contextSentiment": "positive|neutral|negative", "snippet": "..."}
  ],
  "suggestions": ["..."],
  "riskWarnings": ["..."]
}`;
}

function withOverallScore(
  visibilityCheckId: number,
  parsed: ParsedDiagnosis,
): VisibilityDiagnosis {
  const overallScore = Math.round(
    (parsed.mentionCoverage +
      parsed.positionScore +
      parsed.sentimentScore +
      parsed.citationScore) /
      4,
  );
  return {
    visibilityCheckId,
    overallScore,
    mentionCoverage: parsed.mentionCoverage,
    positionScore: parsed.positionScore,
    sentimentScore: parsed.sentimentScore,
    citationScore: parsed.citationScore,
    // z.infer 在非 strictNullChecks 下会把 z.object 属性推成 T | undefined，
    // 但 KeywordSchema 字段全必填、经 OutputSchema.parse 运行时校验保证存在。
    // 显式 map 到 VisibilityKeywordDiagnosis 收窄类型，避免领域类型赋值报错。
    perKeyword: parsed.perKeyword.map((k) => ({
      keyword: k.keyword,
      hit: k.hit,
      position: k.position,
      contextSentiment: k.contextSentiment,
      snippet: k.snippet,
    })) as VisibilityKeywordDiagnosis[],
    suggestions: parsed.suggestions,
    riskWarnings: parsed.riskWarnings,
  };
}

/**
 * 对一条 visibility_check 做维度诊断。
 *
 * @param checkId visibility_checks.id（应为 status='done' 的已完成行）
 * @returns 4 维评分 + perKeyword + 建议；answer_text 为空时短路返回全 0 + riskWarning
 * @throws 行不存在 / LLM 返回非合法 JSON / Zod 校验失败
 */
export async function diagnoseVisibility(checkId: number): Promise<VisibilityDiagnosis> {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT id, project_id, answer_text, citation_urls_json, published_url, status
       FROM visibility_checks WHERE id = ?`,
    )
    .get(checkId) as VisibilityCheckRow | undefined;

  if (!row) {
    throw new Error(`Visibility check ${checkId} not found`);
  }

  const coreKeywords = row.project_id
    ? getBrandConfig(row.project_id).coreKeywords
    : [];

  // 短路 1：answer_text 为空（检测失败 / 未产出答案）
  if (!row.answer_text || row.answer_text.trim().length === 0) {
    return emptyDiagnosis(
      checkId,
      coreKeywords,
      row.status === 'failed'
        ? '该检测执行失败（status=failed），未产出答案文本'
        : '该检测未产出答案文本（answer_text 为空）',
    );
  }

  // 短路 2：未配置品牌词——仍然调 LLM 评估整体可见性，但 perKeyword 为空
  const citationUrls = parseCitationUrls(row.citation_urls_json);
  const publishedUrl = row.published_url ?? '';

  const response = await chat(
    'visibility_check',
    [
      {role: 'system', content: SYSTEM_PROMPT},
      {role: 'user', content: buildUserPrompt(coreKeywords, row.answer_text, citationUrls, publishedUrl)},
    ],
    {responseFormat: 'json_object'},
  );

  const parsed = safeParseJson(response.content);
  if (parsed === null) {
    throw new Error(
      `可见性诊断失败：LLM 返回非合法 JSON（响应摘要：${response.content.slice(0, 200)}）`,
    );
  }

  const validated = OutputSchema.parse(parsed);
  return withOverallScore(checkId, validated);
}
