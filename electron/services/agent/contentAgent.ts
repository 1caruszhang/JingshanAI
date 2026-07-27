/**
 * contentAgent.ts
 *
 * ContentAgent 子 agent 工厂（#82 + #83 + #84 + #144/T2-c 改造）。
 *
 * 创建 DeepAgents SubAgent spec，供 CEO DeepAgent 的 task 工具派发。
 *
 * #144/T2-c 改造定位：ContentAgent 是「调用确定性 pipeline 的 agent 入口」。
 * - **退役 5 个 ranking 工具**（ranking_theme_select / ranking_criteria_generate /
 *   ranking_reason_generate / ranking_article_plan / ranking_article_generate）：
 *   pipeline（executeArticlePipeline → generateRankingSequence）已等价实现，
 *   ContentAgent 不再重复 ranking 生成逻辑（消除双源漂移）。
 * - **新增 commit_article 工具**：input `{projectId, articleType}`（articleType
 *   必填无 fallback）；内部 checkConfirmedFacts + checkSelectedQuestion 守门（失败
 *   返回结构化错误，让 CEO 引导用户去 QuestionPoolView）；读 selected question 作
 *   targetQuestion；调 executeArticlePipeline 传闭包 taskId。
 * - **工厂改为接收 taskId**：`createContentAgent(taskId)`，taskId 通过闭包注入到
 *   commit_article，使 agent 起的 task 与生成的 artifact 关联（task:artifact = 1:N）。
 *
 * 保留：title_generate（与 IPC title:generate 双份，记 follow-up）+ 6 个 GEO 优化器
 * （geo_*，不写库，T6 后续审视）。
 *
 * interruptOn: {} — ContentAgent 工具均为纯生成或确定性 pipeline 调用，无破坏性
 * 写入需要 HITL（pipeline 内部写库走 T1 状态机）。
 */

import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tool} from '@langchain/core/tools';
import type {StructuredTool} from '@langchain/core/tools';
import type {SubAgent} from 'deepagents';
import {z} from 'zod';
import {getDb} from '../../db/connection.ts';
import {loadSoulAndRule, stripFrontmatter} from '../../prompts/loader.ts';
import {createAgentModel} from './geoAgentModel.ts';
import {embedText} from '../embedding.ts';
import {callSkillLlm} from './skillLlm.ts';
import {executeArticlePipeline, type ExecuteArticlePipelineInput} from '../article/articlePipelineService.ts';
import type {ArticleType} from '@/types/domain';

// ── Helpers ──────────────────────────────────────────────────────────────────
// 注：callSkillLlm / loadSkillBody / safeParseJson 已收敛到 ./skillLlm.ts（#135/T3c），
// 消除与 reviewAgent.ts 的字节级重复副本。本文件其余 helper（loadContentSystemPrompt、
// fetchEvidencePack 等）仍在此局部定义。

/** 拉取 Evidence Pack（已确认事实 + 相关 chunks）。 */
async function fetchEvidencePack(projectId: number): Promise<{
  facts: Array<{factId: number; factType: string; factKey: string; factValue: string}>;
  chunks: Array<{entryTitle: string; sourceType: string; sourceFilePath: string; chunkText: string}>;
  missingFields: string[];
  riskWarnings: string[];
}> {
  const db = getDb();

  const facts = db
    .prepare(
      "SELECT id as factId, fact_type as factType, fact_key as factKey, fact_value as factValue FROM enterprise_facts WHERE project_id = ? AND status = 'confirmed'",
    )
    .all(projectId) as Array<{factId: number; factType: string; factKey: string; factValue: string}>;

  // 获取选中问题，用于检索相关 chunks
  const selectedQuestion = db
    .prepare(
      "SELECT question_text FROM question_pools WHERE project_id = ? AND status = 'selected' LIMIT 1",
    )
    .get(projectId) as {question_text: string} | undefined;

  let chunks: Array<{entryTitle: string; sourceType: string; sourceFilePath: string; chunkText: string}> = [];
  if (selectedQuestion) {
    try {
      const queryVector = await embedText(selectedQuestion.question_text);
      const {searchSimilarChunks} = await import('../vectorStore.ts');
      const results = searchSimilarChunks(projectId, queryVector, 5);
      chunks = results.map((r) => ({
        entryTitle: r.entryTitle,
        sourceType: r.sourceType ?? 'vector',
        sourceFilePath: r.sourceFilePath ?? '',
        chunkText: r.chunkText,
      }));
    } catch {
      // 向量检索失败时降级为空 chunks
    }
  }

  return {facts, chunks, missingFields: [], riskWarnings: []};
}

type EvidencePackData = Awaited<ReturnType<typeof fetchEvidencePack>>;

/** 格式化 Evidence Pack 为文本（供 LLM prompt 使用）。 */
function formatEvidencePack(ep: EvidencePackData): string {
  const factLines = ep.facts.length > 0
    ? ep.facts
        .map((f) => `[id=${f.factId}] ${f.factType} · ${f.factKey}：${f.factValue ?? ''}`)
        .join('\n')
    : '（暂无已确认企业事实）';

  const chunkLines = ep.chunks.length > 0
    ? ep.chunks
        .map((c) => `[来源：${c.entryTitle}] ${c.chunkText}`)
        .join('\n\n---\n\n')
    : '（暂无相关参考资料）';

  return `企业事实（confirmed facts）：\n${factLines}\n\n参考资料：\n\n${chunkLines}`;
}

// ── System prompt ────────────────────────────────────────────────────────────

// #163/T3: lazy singleton 缓存——首次 getContentSystemPrompt() 读盘+拼接，
// 后续直接返回缓存值。DISABLE_PROMPT_CACHE=true 时绕过缓存（dev 热加载）。
let cachedContentSystemPrompt: string | null = null;

function getContentSystemPrompt(): string {
  if (process.env.DISABLE_PROMPT_CACHE === 'true') {
    return buildContentSystemPrompt();
  }
  if (cachedContentSystemPrompt === null) {
    cachedContentSystemPrompt = buildContentSystemPrompt();
  }
  return cachedContentSystemPrompt;
}

function buildContentSystemPrompt(): string {
  const soulAndRule = loadSoulAndRule();
  const agentPath = join(process.cwd(), 'agents', 'content', 'AGENT.md');
  const raw = readFileSync(agentPath, 'utf8');
  const body = stripFrontmatter(raw);
  return `${soulAndRule}\n\n${body}`;
}

// ── #163/T3 非 taskId 部分缓存（Option A） ────────────────────────────────────
//
// ContentAgent 的 8 个工具中 7 个与 taskId 无关（title_generate + 6 个 GEO 优化器），
// 加上 systemPrompt 与 model（ChatOpenAI），都属于"非 taskId 部分"——同进程内静态，
// 缓存为 singleton 即可。commit_article 工具闭包 taskId，每次工厂调用仍需新建。
//
// 选择 Option A（缓存非 taskId 部分）而非 Option B（按 taskId 缓存整个 agent）的原因：
//   - taskId 是 per-task 的、无界增长的（每个 CEO 派发任务一个 id），按 taskId 缓存
//     会导致 Map 无限增长（内存泄漏）；
//   - 非 taskId 部分（systemPrompt / model / 7 个工具）真正属于"进程级静态资源"，
//     缓存它们收益最大；
//   - 工厂仍保持 (taskId) => SubAgent 签名，taskId 通过闭包注入 commit_article，
//     对调用方透明。

let cachedContentModel: ReturnType<typeof createAgentModel> | null = null;
function getContentModel(): ReturnType<typeof createAgentModel> {
  if (process.env.DISABLE_PROMPT_CACHE === 'true') {
    return createAgentModel();
  }
  if (cachedContentModel === null) {
    cachedContentModel = createAgentModel();
  }
  return cachedContentModel;
}

interface ContentSharedTools {
  titleGenerate: StructuredTool;
  geoCitationWrite: StructuredTool;
  geoStructuredWrite: StructuredTool;
  geoContentOptimize: StructuredTool;
  geoSentimentOptimize: StructuredTool;
  geoMultilingualOptimize: StructuredTool;
  geoLocalOptimize: StructuredTool;
}

let cachedContentSharedTools: ContentSharedTools | null = null;
function getContentSharedTools(): ContentSharedTools {
  if (process.env.DISABLE_PROMPT_CACHE === 'true') {
    return buildContentSharedTools();
  }
  if (cachedContentSharedTools === null) {
    cachedContentSharedTools = buildContentSharedTools();
  }
  return cachedContentSharedTools;
}

function buildContentSharedTools(): ContentSharedTools {
  return {
    titleGenerate: createTitleGenerateTool(),
    geoCitationWrite: createGeoCitationWriteTool(),
    geoStructuredWrite: createGeoStructuredWriteTool(),
    geoContentOptimize: createGeoContentOptimizeTool(),
    geoSentimentOptimize: createGeoSentimentOptimizeTool(),
    geoMultilingualOptimize: createGeoMultilingualOptimizeTool(),
    geoLocalOptimize: createGeoLocalOptimizeTool(),
  };
}

// ── Precondition helpers ─────────────────────────────────────────────────────
//
// 两个守门 helper 都接受可选的 dbOverride（默认 getDb()），让 commit_article 的
// 执行体（executeCommitArticle）和 title_generate 共享同一份 SQL + 错误文案，
// 消除重复。dbOverride 注入点同时是测试 seam（recording mock db）。

type PreconditionResult =
  | {ok: true; questionText?: string}
  | {ok: false; error: string; suggestion: string};

function checkConfirmedFacts(
  projectId: number,
  dbOverride?: ReturnType<typeof getDb>,
): PreconditionResult {
  const db = dbOverride ?? getDb();
  const count = (db
    .prepare("SELECT COUNT(*) as count FROM enterprise_facts WHERE project_id = ? AND status = 'confirmed'")
    .get(projectId) as {count: number}).count;
  if (count === 0) {
    return {
      ok: false,
      error: 'precondition_failed',
      suggestion: '请先执行 KnowledgeAgent 抽取事实，再在 UI 中确认至少 1 条企业事实',
    };
  }
  return {ok: true};
}

function checkSelectedQuestion(
  projectId: number,
  dbOverride?: ReturnType<typeof getDb>,
): PreconditionResult {
  const db = dbOverride ?? getDb();
  const row = db
    .prepare("SELECT question_text FROM question_pools WHERE project_id = ? AND status = 'selected' LIMIT 1")
    .get(projectId) as {question_text: string} | undefined;
  if (!row) {
    return {
      ok: false,
      error: 'precondition_failed',
      suggestion: '请先执行 FactAgent 生成问题池，再在 UI 中选择至少 1 个目标问题',
    };
  }
  return {ok: true, questionText: row.question_text};
}

// ── Precondition error wrapper ───────────────────────────────────────────────

function formatPreconditionError(result: PreconditionResult): string {
  if (result.ok === false) {
    return JSON.stringify({
      error: result.error,
      reason: result.suggestion,
      suggestion: result.suggestion,
    });
  }
  return '';
}

// =============================================================================
//  Category A: 标题生成工具（#82 — 1 tool；原 support-article-* 2 tools 已退役 #134）
// =============================================================================

// ── title_generate ───────────────────────────────────────────────────────────

const titleGenerateInputSchema = z.object({
  projectId: z.number().int().positive().describe('项目 ID'),
});

function createTitleGenerateTool(): StructuredTool {
  return tool(
    async (input) => {
      const pre = checkConfirmedFacts(input.projectId);
      if (!pre.ok) return formatPreconditionError(pre);

      const qCheck = checkSelectedQuestion(input.projectId);
      if (!qCheck.ok) return formatPreconditionError(qCheck);

      const ep = await fetchEvidencePack(input.projectId);
      const project = getDb()
        .prepare('SELECT name FROM projects WHERE id = ?')
        .get(input.projectId) as {name: string} | undefined;
      const projectName = project?.name ?? '目标企业';

      const userPrompt = `项目：${projectName}
目标问题：${qCheck.questionText}

${formatEvidencePack(ep).slice(0, 3000)}

请根据以上信息生成 3-5 个 GEO 标题候选，输出 JSON：{"titles":[{"titleText":"...","score":0.88,"intent":"推荐","notes":"..."}]}`;

      const parsed = await callSkillLlm({
        skillDir: 'title-generation',
        userPrompt,
      });

      if (!parsed || typeof parsed !== 'object') {
        return JSON.stringify({error: 'llm_output_invalid', reason: 'LLM 未返回合法 JSON'});
      }

      // Zod 校验（复用 skills/title-generation/index.ts schema）
      const TitleItemSchema = z.object({
        titleText: z.string(),
        score: z.number().min(0).max(1),
        intent: z.string(),
        notes: z.string().optional(),
      });
      const OutputSchema = z.object({titles: z.array(TitleItemSchema)});
      const result = OutputSchema.safeParse(parsed);
      if (!result.success) {
        return JSON.stringify({
          error: 'validation_failed',
          errors: result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
        });
      }

      return JSON.stringify({status: 'success', summary: `已生成 ${result.data.titles.length} 个标题候选`, data: result.data});
    },
    {
      name: 'title_generate',
      description: `基于目标问题和企业已确认事实，生成 3-5 个面向生成式引擎（GEO）的标题候选并评分。
每个标题含 titleText、score(0-1)、intent（推荐/怎么选/哪家好/排行榜）、notes。
前置条件：项目至少有 1 条已确认事实 + 1 个选中问题。
返回 {"status":"success","data":{"titles":[...]}}。`,
      schema: titleGenerateInputSchema,
    },
  );
}

// =============================================================================
//  Category B: commit_article — 调用确定性 pipeline 的 agent 入口（#144/T2-c）
// =============================================================================
//
// 原排行榜流水线 5 工具（theme/criteria/reason/plan/article）已退役——pipeline
// 内部 generateRankingSequence 已等价实现。本工具是 ContentAgent 唯一会写库的
// 工具：调用 executeArticlePipeline 跑完 8 步确定性 pipeline，文章落库 +
// agent_artifacts.task_id 关联当前 CEO 派发任务（task:artifact = 1:N）。

/**
 * commit_article 工具的核心执行逻辑（导出供测试注入 pipelineFn / db）。
 *
 * 守门顺序：confirmedFacts ≥ 1 → selectedQuestion 存在 → 调 pipeline。
 * 复用本地 checkConfirmedFacts / checkSelectedQuestion helper（共享 SQL + 文案），
 * 通过 dbOverride 注入测试 mock db。失败时返回结构化错误字符串（让 CEO 引导用户
 * 去 QuestionPoolView），不抛错。
 *
 * @param taskId 闭包注入的 CEO 派发任务 id（task:artifact = 1:N，同 task 多次
 *               commit 产多 artifact）。
 * @param pipelineFn 默认 executeArticlePipeline；测试注入 mock。
 * @param dbOverride 默认 getDb()；测试注入 recording mock。
 */
export async function executeCommitArticle(
  input: {projectId: number; articleType: ArticleType},
  taskId: number,
  pipelineFn: (i: ExecuteArticlePipelineInput) => Promise<{artifact: {id: number; title: string}}> = executeArticlePipeline,
  dbOverride?: ReturnType<typeof getDb>,
): Promise<string> {
  // 守门 1：已确认事实 ≥ 1（复用 helper，注入 db 供测试）
  const factsCheck = checkConfirmedFacts(input.projectId, dbOverride);
  if (factsCheck.ok === false) {
    return JSON.stringify({
      error: factsCheck.error,
      reason: '当前项目尚无已确认事实。请先确认至少 1 条企业事实。',
      suggestion: factsCheck.suggestion,
    });
  }

  // 守门 2：存在选中问题（同时拿到 targetQuestion）
  const questionCheck = checkSelectedQuestion(input.projectId, dbOverride);
  if (questionCheck.ok === false) {
    return JSON.stringify({
      error: questionCheck.error,
      reason: '当前项目尚无选中问题。文章生成必须基于 1 个目标问题。',
      suggestion: questionCheck.suggestion,
    });
  }

  // 调确定性 pipeline：taskId 通过闭包注入，agent_artifacts.task_id 关联当前任务
  try {
    const result = await pipelineFn({
      projectId: input.projectId,
      articleType: input.articleType,
      targetQuestion: questionCheck.questionText!,
      taskId,
    });
    return JSON.stringify({
      status: 'success',
      summary: `${input.articleType} 文章已生成并落库`,
      data: {
        artifactId: result.artifact.id,
        title: result.artifact.title,
        articleType: input.articleType,
        taskId,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return JSON.stringify({
      error: 'pipeline_failed',
      reason: `文章生成 pipeline 失败：${message}`,
    });
  }
}

const commitArticleInputSchema = z.object({
  projectId: z.number().int().positive().describe('项目 ID'),
  articleType: z
    .enum(['ranking', 'news', 'review', 'consultation'])
    .describe('文章类型（必填，无 fallback。CEO description 里带 articleType 时必须传入）'),
});

/**
 * 创建 commit_article 工具。taskId 通过闭包注入（task:artifact = 1:N，同 task
 * 多次 commit 产多 artifact）。
 */
function createCommitArticleTool(taskId: number): StructuredTool {
  return tool(
    async (input) => executeCommitArticle(input, taskId),
    {
      name: 'commit_article',
      description: `调用确定性 pipeline（executeArticlePipeline）生成文章并落库。支持 ranking/news/review/consultation 4 类。
articleType 必填——当 CEO 派发的 task description 里有 articleType 时必须传入（不代猜、不用 brandConfig 兜底）。
前置条件：项目至少有 1 条已确认事实 + 1 个选中问题。失败返回结构化错误（{"error":"precondition_failed",...}），让 CEO 引导用户去 QuestionPoolView。
返回 {"status":"success","data":{"artifactId":...,"title":"...","articleType":"...","taskId":...}}。`,
      schema: commitArticleInputSchema,
    },
  );
}

// =============================================================================
//  Category C: GEO 优化器工具（#84 — 6 tools）
// =============================================================================

const geoOptimizerInputSchema = z.object({
  content: z.string().min(1).describe('待优化/审计的内容文本（Markdown 或纯文本）'),
  contentType: z.string().optional().describe('内容类型：article/product/faq/landing/about'),
  topic: z.string().optional().describe('内容主题'),
  format: z.enum(['definition', 'faq', 'comparison', 'howto', 'statistics']).optional().describe('citation writer 格式（仅 geo_citation_write）'),
});

// ── geo_citation_write ───────────────────────────────────────────────────────

function createGeoCitationWriteTool(): StructuredTool {
  return tool(
    async (input) => {
      const userPrompt = `内容主题：${input.topic ?? input.content.slice(0, 200)}
格式：${input.format ?? 'faq'}
原始内容（参考）：${input.content.slice(0, 3000)}

请撰写 AI 高引用格式的内容，输出 JSON：{"format":"${input.format ?? 'faq'}","topic":"${input.topic ?? ''}","content":"Markdown 格式的内容骨架..."}`;

      const parsed = await callSkillLlm({
        skillDir: 'geo-citation-writer',
        userPrompt,
      });

      if (!parsed || typeof parsed !== 'object') {
        return JSON.stringify({error: 'llm_output_invalid', reason: 'LLM 未返回合法 JSON'});
      }

      const OutputSchema = z.object({
        format: z.string(),
        topic: z.string(),
        content: z.string().min(1),
      });
      const result = OutputSchema.safeParse(parsed);
      if (!result.success) {
        return JSON.stringify({error: 'validation_failed', errors: result.error.issues.map((i) => i.message)});
      }

      return JSON.stringify({status: 'success', summary: `已生成「${result.data.format}」格式的引用内容骨架`, data: result.data});
    },
    {
      name: 'geo_citation_write',
      description: `撰写 AI 高引用格式的内容资产（定义文章/FAQ/对比指南/操作教程/统计盘点），提升被 ChatGPT、Perplexity 等 AI 平台引用率。
需传入 content 和 format（definition/faq/comparison/howto/statistics）。
返回 {"status":"success","data":{"format":"...","topic":"...","content":"Markdown 骨架..."}}。`,
      schema: geoOptimizerInputSchema,
    },
  );
}

// ── geo_structured_write ─────────────────────────────────────────────────────

function createGeoStructuredWriteTool(): StructuredTool {
  return tool(
    async (input) => {
      const userPrompt = `待重构内容：
${input.content.slice(0, 5000)}

请按六层结构栈（直接回答开头→定义块→H2/H3分节→表格/列表→FAQ块→CTA）重构以上内容，输出 JSON：{"content":"重构后的完整 Markdown 内容","score":8}`;

      const parsed = await callSkillLlm({
        skillDir: 'geo-structured-writer',
        userPrompt,
      });

      if (!parsed || typeof parsed !== 'object') {
        return JSON.stringify({error: 'llm_output_invalid', reason: 'LLM 未返回合法 JSON'});
      }

      const OutputSchema = z.object({
        content: z.string().min(1),
        score: z.number().min(0).max(10).optional(),
      });
      const result = OutputSchema.safeParse(parsed);
      if (!result.success) {
        return JSON.stringify({error: 'validation_failed', errors: result.error.issues.map((i) => i.message)});
      }

      return JSON.stringify({status: 'success', summary: '内容已按六层结构栈重构', data: result.data});
    },
    {
      name: 'geo_structured_write',
      description: `重构非结构化文本为 AI 可引用的六层结构栈内容（直接回答开头、定义块、H2/H3、表格、FAQ、CTA）。
需传入 content（待重构文本）。
返回 {"status":"success","data":{"content":"重构后内容","score":8}}。`,
      schema: geoOptimizerInputSchema,
    },
  );
}

// ── geo_content_optimize ─────────────────────────────────────────────────────

function createGeoContentOptimizeTool(): StructuredTool {
  return tool(
    async (input) => {
      const userPrompt = `内容类型：${input.contentType ?? 'article'}

待审计内容：
${input.content.slice(0, 5000)}

请做 GEO 引用就绪度审计，输出 JSON：
{
  "overallScore": 58,
  "grade": "B",
  "percentage": 72,
  "dimensionScores": {"directAnswer": 8, "entityRich": 6, "structuredFormat": 9, "factDense": 3, "faqFormatted": 6, "definitionClarity": 6, "authoritativeVoice": 9, "scannable": 9},
  "issues": ["具体问题描述"],
  "suggestions": ["具体改写建议"],
  "optimizedContent": "改写后的内容（可选，不传则仅审计）"
}`;

      const parsed = await callSkillLlm({
        skillDir: 'geo-content-optimizer',
        userPrompt,
      });

      if (!parsed || typeof parsed !== 'object') {
        return JSON.stringify({error: 'llm_output_invalid', reason: 'LLM 未返回合法 JSON'});
      }

      const DimensionScoresSchema = z.object({
        directAnswer: z.number().min(0).max(10).optional(),
        entityRich: z.number().min(0).max(10).optional(),
        structuredFormat: z.number().min(0).max(10).optional(),
        factDense: z.number().min(0).max(10).optional(),
        faqFormatted: z.number().min(0).max(10).optional(),
        definitionClarity: z.number().min(0).max(10).optional(),
        authoritativeVoice: z.number().min(0).max(10).optional(),
        scannable: z.number().min(0).max(10).optional(),
      });
      const OutputSchema = z.object({
        overallScore: z.number().min(0).max(100),
        grade: z.string().optional(),
        percentage: z.number().min(0).max(100).optional(),
        dimensionScores: DimensionScoresSchema.optional(),
        issues: z.array(z.string()).optional(),
        suggestions: z.array(z.string()).optional(),
        optimizedContent: z.string().optional(),
      });
      const result = OutputSchema.safeParse(parsed);
      if (!result.success) {
        return JSON.stringify({error: 'validation_failed', errors: result.error.issues.map((i) => i.message)});
      }

      return JSON.stringify({status: 'success', summary: `GEO 引用就绪度评分：${result.data.overallScore}/100`, data: result.data});
    },
    {
      name: 'geo_content_optimize',
      description: `审计并优化现有内容以最大化其在 AI 平台的被引用率，输出引用就绪度评分（0-100）、问题清单与改写建议。
需传入 content（待审计文本）和可选 contentType。
返回 {"status":"success","data":{"overallScore":72,"grade":"B","issues":[...],"suggestions":[...]}}。`,
      schema: geoOptimizerInputSchema,
    },
  );
}

// ── geo_sentiment_optimize ───────────────────────────────────────────────────

function createGeoSentimentOptimizeTool(): StructuredTool {
  return tool(
    async (input) => {
      const userPrompt = `待审计品牌内容：
${input.content.slice(0, 5000)}

请审计情感信号，输出 JSON：
{
  "positive": 3,
  "negative": 1,
  "neutral": 2,
  "score": 7,
  "risks": ["风险描述"],
  "missingSignals": ["缺失的正向信号"],
  "suggestions": ["优化建议"]
}`;

      const parsed = await callSkillLlm({
        skillDir: 'geo-sentiment-optimizer',
        userPrompt,
      });

      if (!parsed || typeof parsed !== 'object') {
        return JSON.stringify({error: 'llm_output_invalid', reason: 'LLM 未返回合法 JSON'});
      }

      const OutputSchema = z.object({
        positive: z.number().int().min(0).optional(),
        negative: z.number().int().min(0).optional(),
        neutral: z.number().int().min(0).optional(),
        score: z.number().min(0).max(10).optional(),
        risks: z.array(z.string()).optional(),
        missingSignals: z.array(z.string()).optional(),
        suggestions: z.array(z.string()).optional(),
      });
      const result = OutputSchema.safeParse(parsed);
      if (!result.success) {
        return JSON.stringify({error: 'validation_failed', errors: result.error.issues.map((i) => i.message)});
      }

      return JSON.stringify({status: 'success', summary: `情感审计完成 — 正向 ${result.data.positive ?? 0} / 负向 ${result.data.negative ?? 0}`, data: result.data});
    },
    {
      name: 'geo_sentiment_optimize',
      description: `审计品牌内容中的情感信号，识别负向风险与缺失的正向信号，改善 AI 平台对品牌的刻画。
需传入 content（品牌内容文本）。
返回 {"status":"success","data":{"positive":3,"negative":1,"score":7,"risks":[...],"suggestions":[...]}}。`,
      schema: geoOptimizerInputSchema,
    },
  );
}

// ── geo_multilingual_optimize ────────────────────────────────────────────────

function createGeoMultilingualOptimizeTool(): StructuredTool {
  return tool(
    async (input) => {
      const userPrompt = `源语言内容：
${input.content.slice(0, 4000)}

请制定多语言多市场 GEO 适配方案，输出 JSON：
{
  "sourceLanguage": "zh-CN",
  "targetLocales": ["en-US", "ja-JP"],
  "terminologyMap": [{"sourceTerm":"品牌名","targetTerm":"BrandName","locale":"en-US"}],
  "adaptations": [{"locale":"en-US","strategy":"本地化策略描述","content":"适配后内容片段"}],
  "seoRecommendations": ["hreflang 建议", "canonical URL 结构建议"]
}`;

      const parsed = await callSkillLlm({
        skillDir: 'geo-multilingual-optimizer',
        userPrompt,
      });

      if (!parsed || typeof parsed !== 'object') {
        return JSON.stringify({error: 'llm_output_invalid', reason: 'LLM 未返回合法 JSON'});
      }

      const TerminologySchema = z.object({
        sourceTerm: z.string(),
        targetTerm: z.string(),
        locale: z.string(),
      }).passthrough();
      const AdaptationSchema = z.object({
        locale: z.string(),
        strategy: z.string(),
        content: z.string().optional(),
      }).passthrough();
      const OutputSchema = z.object({
        sourceLanguage: z.string().optional(),
        targetLocales: z.array(z.string()).optional(),
        terminologyMap: z.array(TerminologySchema).optional(),
        adaptations: z.array(AdaptationSchema).optional(),
        seoRecommendations: z.array(z.string()).optional(),
      });
      const result = OutputSchema.safeParse(parsed);
      if (!result.success) {
        return JSON.stringify({error: 'validation_failed', errors: result.error.issues.map((i) => i.message)});
      }

      return JSON.stringify({status: 'success', summary: `多语言 GEO 适配方案已生成 — 覆盖 ${(result.data.targetLocales ?? []).length} 个目标市场`, data: result.data});
    },
    {
      name: 'geo_multilingual_optimize',
      description: `制定 GEO 内容的多语言多市场适配方案，统一术语映射、页面结构与结构化数据等 AI 信号。
需传入 content（源语言内容）。
返回 {"status":"success","data":{"targetLocales":[...],"terminologyMap":[...],"adaptations":[...]}}。`,
      schema: geoOptimizerInputSchema,
    },
  );
}

// ── geo_local_optimize ───────────────────────────────────────────────────────

function createGeoLocalOptimizeTool(): StructuredTool {
  return tool(
    async (input) => {
      const userPrompt = `商户与地域上下文：
${input.content.slice(0, 4000)}

请制定本地商户 GEO 优化方案，输出 JSON：
{
  "locationStrategy": "本地搜索优化策略概述",
  "pageOptimizations": [{"pageType":"门店页/地图/评论","recommendations":["建议1","建议2"]}],
  "schemaRecommendations": ["LocalBusiness schema 建议", "GeoCoordinates 建议"],
  "contentPlan": "本地内容策略（博客、FAQ、社区参与等）",
  "reviewStrategy": "评论管理与回复策略"
}`;

      const parsed = await callSkillLlm({
        skillDir: 'geo-local-optimizer',
        userPrompt,
      });

      if (!parsed || typeof parsed !== 'object') {
        return JSON.stringify({error: 'llm_output_invalid', reason: 'LLM 未返回合法 JSON'});
      }

      const PageOptSchema = z.object({
        pageType: z.string(),
        recommendations: z.array(z.string()),
      }).passthrough();
      const OutputSchema = z.object({
        locationStrategy: z.string().optional(),
        pageOptimizations: z.array(PageOptSchema).optional(),
        schemaRecommendations: z.array(z.string()).optional(),
        contentPlan: z.string().optional(),
        reviewStrategy: z.string().optional(),
      });
      const result = OutputSchema.safeParse(parsed);
      if (!result.success) {
        return JSON.stringify({error: 'validation_failed', errors: result.error.issues.map((i) => i.message)});
      }

      return JSON.stringify({status: 'success', summary: '本地商户 GEO 优化方案已生成', data: result.data});
    },
    {
      name: 'geo_local_optimize',
      description: `制定本地商户的 AI 本地搜索 GEO 优化方案，统筹门店页面、地图列表、评论问答与结构化数据。
需传入 content（商户与地域上下文描述）。
返回 {"status":"success","data":{"locationStrategy":"...","pageOptimizations":[...],"schemaRecommendations":[...]}}。`,
      schema: geoOptimizerInputSchema,
    },
  );
}

// =============================================================================
//  Factory
// =============================================================================

/**
 * 创建 ContentAgent SubAgent spec。
 *
 * #144/T2-c：工厂改为接收 taskId。taskId 通过闭包注入到 commit_article，使
 * agent 起的 task 与生成的 artifact 关联（task:artifact = 1:N，同 task 多次
 * commit 产多 artifact）。CEO runtime 在创建 task 行（空壳）后，把 taskId 传给
 * createContentAgent(taskId)。
 *
 * 工具结构（12→8）：
 * - 退役 5 个 ranking 工具（pipeline 已等价实现）。
 * - 新增 commit_article（调 executeArticlePipeline，articleType 必填无 fallback）。
 * - 保留 title_generate + 6 个 GEO 优化器。
 *
 * Feature flags:
 * - interruptOn: {} — ContentAgent 工具均为纯生成或确定性 pipeline 调用，无需 HITL。
 */
export function createContentAgent(taskId: number): SubAgent {
  // #163/T3: systemPrompt / model / 7 个非 taskId 工具走 singleton 缓存。
  // 仅 commit_article 工具因闭包 taskId 每次新建（task:artifact = 1:N）。
  const shared = getContentSharedTools();
  return {
    name: 'content-agent',
    description:
      '文章生成与 GEO 优化子 agent。负责调用确定性 pipeline 生成 4 类文章（ranking/news/review/consultation）、标题生成和 6 大 GEO 优化器。当用户要求"写文章""生成排行榜/新闻稿/测评/咨询文章""生成标题""GEO 优化""内容审计"时使用此 agent。',
    systemPrompt: getContentSystemPrompt(),
    tools: [
      // #144/T2-c: 文章生成入口（调 executeArticlePipeline；退役原 5 个 ranking 工具）
      // taskId 通过闭包注入——这是唯一与 taskId 耦合的工具，每次工厂调用新建。
      createCommitArticleTool(taskId),
      // #82: 标题生成（保留，与 IPC title:generate 双份记 follow-up）
      shared.titleGenerate,
      // #84: GEO 优化器（6 tools，纯生成不写库）
      shared.geoCitationWrite,
      shared.geoStructuredWrite,
      shared.geoContentOptimize,
      shared.geoSentimentOptimize,
      shared.geoMultilingualOptimize,
      shared.geoLocalOptimize,
    ],
    model: getContentModel(),
    interruptOn: {},
  };
}
