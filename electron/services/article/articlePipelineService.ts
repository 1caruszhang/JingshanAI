/**
 * articlePipelineService.ts
 *
 * #135/T3c: 类型驱动的文章生成确定性 pipeline（A3 第 1 层骨架，T3a 设计落地）。
 *
 * 参考 GEOFlow 的确定性 pipeline 风格：service 写死 8 步顺序，**只有步骤 4「类型
 * 分流生成」调 LLM**，其余步骤是纯代码（上下文装配 / 品牌配置 / 占位创建 / 合规
 * 校验 / GEO 校验 / 字数控制 / 写库）。副作用工具（createArticle / finalize /
 * parseClaims / saveRankingEntries）从 LLM 手里收回，由 pipeline 代码强制执行——
 * 彻底消除「卡 generating」。
 *
 * 8 步（T3a resolution #123）：
 *   1. 装配上下文（getProject + guardConfirmedFacts + buildEvidencePack）
 *   2. 装配品牌配置（assembleBrandConfig，T3b #131 seam）
 *   3. 创建占位 artifact（createArticle status='generating'）
 *   4. 类型分流生成（唯一 LLM）—— generateByType(articleType, ctx)
 *   5. 合规校验（checkCompliance，扫 forbiddenWords → 静默改写，不阻断）
 *   6. GEO 要素校验（checkGeoSignals，H2/关键词密度/问答 → 软警告，不阻断）
 *   7. 字数控制（countWords → 软警告，不截断）
 *   8. 写库（transitionArticle→draft + finalize + rankingEntries? + parseClaims）
 *   失败：safeTransition(→failed, trigger='pipeline_error') 后重抛
 *
 * 设计权威：https://github.com/1caruszhang/jingshanAI/issues/123#issuecomment-5077152411
 */

import {buildEvidencePack} from '../ragService.ts';
import {getDb} from '../../db/connection.ts';
import {getProject} from '../projectService.ts';
import {assembleBrandConfig} from '../brandConfigService.ts';
import {callSkillLlm} from '../agent/skillLlm.ts';
import {
  createArticle,
  countConfirmedFacts,
  getClaimsByArtifactId,
  getArticleMetaByArtifactId,
  getArtifactById,
  createRankingArticleItems,
  saveSourceRecommendation,
} from './articleRepository.ts';
import {finalizeArticleAfterGeneration, setArticleMetaStatus} from './articleRepository.ts';
import {parseClaims} from './claimParsingService.ts';
import {transitionArticle, safeTransition} from './articleWorkflowService.ts';
import {generateRankingSequence, type RankingSequenceResult} from './rankingSequence.ts';
import type {ArticleType, BrandConfig} from '@/types/domain';
import type {AgentArtifact, ArticleArtifactMeta, ArticleClaim, SourceRecommendation} from '@/types/domain';
import type {EvidencePack} from '../ragService.ts';
// GEOFlow 风险闸（Phase B.3）：scan + 落 article_risk_scans + blocked 决策。
import {scanAndRecord} from '../geoflow/risk/riskGate.ts';
import {loadSensitiveRules} from '../geoflow/risk/sensitiveWords.ts';
import type {RiskScanSnapshot} from '../geoflow/risk/riskGate.ts';
// GEOFlow normalizeState（Phase B.4）：钳制 transitionArticle 的目标态。
import {normalizeState as normalizeGeoflowState} from '../geoflow/workflow/articleWorkflow.ts';
import {startHeartbeat} from '../agent/heartbeat.ts';

/** pipeline 入参。articleType 类型层面必填；调用方三层 fallback 见 resolveArticleType。 */
export interface ExecuteArticlePipelineInput {
  projectId: number;
  /** 文章类型（ranking/news/review/consultation）。必填——调用方负责 fallback。 */
  articleType: ArticleType;
  /** 目标问题（驱动 evidence pack 检索 + 文章主题）。 */
  targetQuestion: string;
  /** 可选预设标题；不传则由生成步骤产出。 */
  title?: string;
  /** 可选竞品名单（ranking 类用；其余类型从 brandConfig 读）。 */
  competitors?: string[];
  /** 可选 news 事件摘要（news 类用）。 */
  eventSummary?: string;
  /** SourceDiscoveryView 用户采纳的信源，写 article_artifacts_meta.source_recommendation。 */
  adoptedSources?: SourceRecommendation[];
  /**
   * #142/T2-a: 复用既存 agent_tasks.id（origin='agent' 的 CEO 派发任务）。
   * 不传 → pipeline step 0 自建一行（origin='ipc', status='running'），
   * 使 IPC 路径生成的文章在任务面板可见。
   */
  taskId?: number;
}

/** pipeline 输出，与旧 generateArticle/generateRankingArticleEntry 对齐。 */
export interface GenerateArticleResult {
  artifact: AgentArtifact;
  meta: ArticleArtifactMeta;
  claims: ArticleClaim[];
}

/** 步骤 4 类型分流的统一产出。各类型富字段在写库时落 metadata_json。 */
export interface TypeGenerationResult {
  title: string;
  content: string;
  confidence: number;
  /** ranking 专属：上榜企业条目。其余类型为 undefined。 */
  rankingEntries?: RankingSequenceResult['entries'];
  /** review/consultation 等类型的结构化富字段，原样写 metadata_json。 */
  structuredFields?: Record<string, unknown>;
}

const MIN_CONFIRMED_FACTS = 1;

/** GEO/字数软警告阈值。超限只记录 warning，不阻断不重生成。 */
const GEO_MIN_H2 = 2;
const WORD_COUNT_HARD_MAX = 2000;

/**
 * 解析 articleType 三层 fallback（T3a 决策点 2）：
 * 显式传 → brandConfig.articleTypes[0]（项目默认）→ 全局默认 'ranking'。
 *
 * 注：ExecuteArticlePipelineInput.articleType 类型层面必填（防漏传），本函数供
 * IPC handler / CEO 派发层在调用 pipeline 前补默认值。
 */
export function resolveArticleType(
  explicit: ArticleType | undefined,
  brandConfig: BrandConfig,
): ArticleType {
  if (explicit) return explicit;
  if (brandConfig.articleTypes.length > 0) return brandConfig.articleTypes[0];
  return 'ranking';
}

// ── 步骤 5：合规校验（静默改写，不阻断）──────────────────────────────────────

/**
 * 合规替换表：精确匹配禁用词 → 安全替代。无替代的禁用词在改写时直接删除。
 *
 * 只收「广告法绝对化词」（最/唯一类），不收领域结构性词（第一/排行/TOP）——后者在
 * 排行榜类文章里是合法的结构标记（「TOP 6 深度评测」「排行榜标题」），全局盲改会
 * 破坏标题与 H2。项目若要更严，用 brandConfig.forbiddenWords 显式声明（精确匹配，
 * 命中即删）。中文 LLM 常默认带「最」类词，统一在此收敛。
 */
const COMPLIANCE_REPLACEMENTS: Record<string, string> = {
  最快: '较快',
  最好: '较好',
  最大: '较大',
  最优: '较优',
  最强: '较强',
  最低: '较低',
  最高: '较高',
  最先进: '较先进',
  唯一: '少见',
  首选: '优选',
  头部: '知名',
  靠谱: '可靠',
  权威: '专业',
};

/**
 * 步骤 5：合规校验。扫 forbiddenWords（brandConfig + 全局替换表），命中即静默改写。
 * 改写规则：精确匹配 → 查替换表 → 无替换则删除该词。返回改写后的 content + 命中清单。
 * **不阻断 pipeline**——T3a 决策：合规失败 = failed 会频繁阻断中文 LLM 输出。
 */
export function checkCompliance(
  content: string,
  forbiddenWords: string[],
): {content: string; rewritten: Array<{from: string; to: string}>} {
  const rewritten: Array<{from: string; to: string}> = [];
  let result = content;
  const allForbidden = Array.from(new Set([...forbiddenWords, ...Object.keys(COMPLIANCE_REPLACEMENTS)]));
  for (const word of allForbidden) {
    if (!word || !result.includes(word)) continue;
    const replacement = COMPLIANCE_REPLACEMENTS[word];
    if (replacement) {
      result = result.split(word).join(replacement);
      rewritten.push({from: word, to: replacement});
    } else {
      // 无安全替代：删除该词（保留语句通顺性的最小破坏）
      result = result.split(word).join('');
      rewritten.push({from: word, to: '(删除)'});
    }
  }
  return {content: result, rewritten};
}

// ── 步骤 6/7：GEO 校验 + 字数（软警告）─────────────────────────────────────────

/** GEO 软警告。启发式：H2 计数、关键词密度、问答格式。只记录不阻断。 */
export function checkGeoSignals(
  content: string,
  coreKeywords: string[] = [],
): string[] {
  const warnings: string[] = [];
  const h2Count = (content.match(/^##\s/gm) ?? []).length;
  if (h2Count < GEO_MIN_H2) {
    warnings.push(`GEO: H2 分段不足（${h2Count} < ${GEO_MIN_H2}）`);
  }
  if (coreKeywords.length > 0) {
    const contentLen = content.length || 1;
    for (const kw of coreKeywords) {
      const occurrences = content.split(kw).length - 1;
      const density = (occurrences * kw.length) / contentLen;
      if (density < 0.002 && occurrences === 0) {
        warnings.push(`GEO: 核心关键词「${kw}」未出现`);
      }
    }
  }
  if (!/问.*?[:：]|##\s*FAQ|常见问题/.test(content)) {
    warnings.push('GEO: 未检测到问答格式（建议加 FAQ 段）');
  }
  return warnings;
}

/** 步骤 7：字数统计。中文按非空白字符计，超 WORD_COUNT_HARD_MAX 记 warning 不截断。 */
export function countWords(content: string): {count: number; warning?: string} {
  // 去 Markdown 语法符号后按非空白字符计（中文为主场景，换行/空格不计字数）
  const stripped = content
    .replace(/^#{1,6}\s/gm, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\[.*?\]\(.*?\)/g, '')
    .replace(/\s/g, '');
  const count = stripped.length;
  if (count > WORD_COUNT_HARD_MAX) {
    return {count, warning: `字数超限（${count} > ${WORD_COUNT_HARD_MAX}），未截断`};
  }
  return {count};
}

// ── 步骤 5b：GEOFlow 风险闸（Phase B.3）──────────────────────────────────────────
//
// 在合规改写之后、GEO/字数校验之前插入。用 geoflow/risk 模块扫敏感词字典，
// 落 article_risk_scans 行（与 GEOFlow ArticleRiskScanner.record 对齐）。
//
// 决策：
//   - clean → 放行，无 warning
//   - warning → 放行，但把命中清单加入 pipelineWarnings（前端可见）
//   - blocked → 抛 RiskBlockedError，pipeline catch 走 safeTransition(→failed)
//
// 与 riskGate.check 的区别：pipeline 生成阶段是首次扫描，不需要 cache 新鲜度判断
// 和 override CAS（那些是"多次审核同一篇"场景用的）。这里直接 scanAndRecord。
// override 流程留给后续人工审核 IPC（draft:review 等）接入 riskGate.check。

/** 风险闸阻断时抛出。pipeline catch 识别此错误类型决定回退状态。 */
export class RiskBlockedError extends Error {
  constructor(
    message: string,
    readonly scan: RiskScanSnapshot,
  ) {
    super(message);
    this.name = 'RiskBlockedError';
  }
}

/**
 * 步骤 5b：跑风险扫描并落记录。
 *
 * @param artifactId agent_artifacts.id（占位行已建好，此处 scan 它的 title/content）
 * @param title 扫描用的标题（占位行 title 可能是"生成中..."，这里传生成后的真实标题）
 * @param content 扫描用的正文（合规改写后的）
 * @param trigger 触发源标签，默认 'worker_generation'
 * @param dbOverride 可选 db 注入（test 用）
 * @param scanFnOverride 可选 scanAndRecord 注入（test 用，绕过真实 DB）
 * @returns 扫描快照 + 是否阻断 + 要追加到 warnings 的文案列表
 */
export function runPipelineRiskScan(
  artifactId: number,
  title: string,
  content: string,
  trigger = 'worker_generation',
  dbOverride?: ReturnType<typeof getDb>,
  scanFnOverride?: typeof scanAndRecord,
): {scan: RiskScanSnapshot; blocked: boolean; warnings: string[]} {
  const db = dbOverride ?? getDb();
  const scanFn = scanFnOverride ?? scanAndRecord;
  const loader = () => ({title, content});

  const scan = scanFn(artifactId, trigger, db, loader);

  const warnings: string[] = [];
  if (scan.status === 'warning') {
    warnings.push(
      `风险扫描 warning：命中 ${scan.matchCount} 处敏感词（${scan.matches
        .slice(0, 3)
        .map((m) => m.word)
        .join('、')}${scan.matches.length > 3 ? '…' : ''}）`,
    );
  }

  return {
    scan,
    blocked: scan.status === 'blocked',
    warnings,
  };
}

/**
 * 把风险扫描结果转成 pipeline catch 可识别的明确错误。
 * blocked 时调用方应 `throw buildRiskBlockedError(scan)` 让 catch 走 failed 分支。
 */
export function buildRiskBlockedError(scan: RiskScanSnapshot): RiskBlockedError {
  const words = scan.matches.slice(0, 5).map((m) => m.word).join('、');
  return new RiskBlockedError(
    `风险闸阻断：文章命中 blocked 级敏感词（共 ${scan.matchCount} 处：${words}${scan.matches.length > 5 ? '…' : ''}）`,
    scan,
  );
}

/** 触发敏感词字典加载（test 用，确认迁移后表可读）。 */
export function _loadRulesForTest() {
  return loadSensitiveRules(getDb());
}

// ── 步骤 4：类型分流 ────────────────────────────────────────────────────────────

/**
 * 步骤 4：类型分流生成（pipeline 唯一调 LLM 的步骤）。
 *
 * 按 articleType 路由到确定性子序列函数：
 *   - ranking: generateRankingSequence（4 次顺序 LLM：主题→标准→理由→正文）
 *   - news/review/consultation: 单次 callSkillLlm 调对应 skill（子序列形态待 T8/T9/T10
 *     各自的确定性骨架接入；当前 news/review/consultation skill 本身已是单步生成）
 *
 * 每条子序列是固定顺序的 LLM 调用，**不是 tool_call 循环**（T3a 核心决策）。
 */
async function generateByType(
  articleType: ArticleType,
  ctx: {
    projectId: number;
    projectName: string;
    targetQuestion: string;
    title?: string;
    competitors?: string[];
    eventSummary?: string;
    evidence: EvidencePack;
    brandConfig: BrandConfig;
  },
): Promise<TypeGenerationResult> {
  if (articleType === 'ranking') {
    const ranking = await generateRankingSequence(ctx);
    return {
      title: ranking.title,
      content: ranking.content,
      confidence: ranking.confidence,
      rankingEntries: ranking.entries,
    };
  }

  // news / review / consultation：带空 content 兜底重试（#147-finding / #150）。
  return generateTypedArticleWithRetry(articleType, ctx, {llmFn: callSkillLlm});
}

/**
 * news/review/consultation 的单次 callSkillLlm + 空 content 兜底重试（#147-finding / #150）。
 *
 * 之前 pipeline 在三类生成返回空 content 时直接 `throw new Error('content 为空')`，
 * 静默失败且无上下文。现改为：
 *  - attempt 1：标准 prompt 调用。content 非空 → 返回。
 *  - attempt 2（仅当 attempt 1 返回 null / 非 JSON / content 为空/纯空白时触发）：
 *    在 systemPromptExtra 显式告知 LLM 上次返回了空 content，必须产出非空 content
 *    的合法 JSON。
 *  - attempt 2 仍空 → 抛带上下文的明确错误（含最后一次响应摘要），不静默 failed。
 *
 * ranking 不走本路径（它有自己的 4 步子序列与各自的 Zod 报错）。
 *
 * @param opts.llmFn 可注入的 LLM 调用函数（默认 callSkillLlm），便于单测 stub。
 */
export async function generateTypedArticleWithRetry(
  articleType: 'news' | 'review' | 'consultation',
  ctx: {
    projectName: string;
    targetQuestion: string;
    title?: string;
    eventSummary?: string;
    evidence: EvidencePack;
    brandConfig: BrandConfig;
  },
  opts: {
    llmFn?: typeof callSkillLlm;
    maxAttempts?: number;
  } = {},
): Promise<TypeGenerationResult> {
  const llmFn = opts.llmFn ?? callSkillLlm;
  const maxAttempts = opts.maxAttempts ?? 2;
  const skillDir = `${articleType}-article-generation`;
  const userPrompt = buildTypedUserPrompt(articleType, ctx);

  let lastParsed: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const systemPromptExtra =
      attempt === 1
        ? undefined
        : `【重要】你上一次调用返回了空的 content 字段。本次必须输出合法 JSON，且 content 字段必须是完整的 Markdown 正文（不得为空字符串或纯空白）。请确保输出包含 title、content（非空）、confidence 三个必需字段。`;

    const parsed = await llmFn({skillDir, userPrompt, systemPromptExtra});
    lastParsed = parsed;

    if (!parsed || typeof parsed !== 'object') {
      // 非法 JSON：继续下一次重试（若有额度）
      continue;
    }
    const obj = parsed as Record<string, unknown>;
    const title = typeof obj.title === 'string' ? obj.title : ctx.title?.trim() || ctx.targetQuestion;
    const content = typeof obj.content === 'string' ? obj.content : '';
    const confidence = typeof obj.confidence === 'number' ? obj.confidence : 0.5;
    if (content.trim()) {
      // 非空 content → 返回（含 attempt 1 命中的 fast-path）
      const structuredFields: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (k !== 'title' && k !== 'content' && k !== 'confidence') structuredFields[k] = v;
      }
      return {title, content, confidence, structuredFields};
    }
    // content 为空/纯空白：继续下一次重试（若有额度）
  }

  // maxAttempts 全部失败 → 带上下文的明确报错（不静默 failed）
  const lastResponseSnippet = JSON.stringify(lastParsed).slice(0, 200);
  throw new Error(
    `${articleType} 生成失败：LLM ${maxAttempts} 次调用均返回空 content（attempts=${maxAttempts}, lastResponse=${lastResponseSnippet}）`,
  );
}

/** 构造 news/review/consultation 的 user prompt（注入品牌配置 + evidence）。 */
function buildTypedUserPrompt(
  articleType: ArticleType,
  ctx: {
    projectName: string;
    targetQuestion: string;
    eventSummary?: string;
    evidence: EvidencePack;
    brandConfig: BrandConfig;
  },
): string {
  const bc = ctx.brandConfig;
  const factsText = ctx.evidence.facts
    .map((f) => `[id=${f.factId}] ${f.factType} · ${f.factKey}：${f.factValue ?? ''}`)
    .join('\n');
  const chunksText = ctx.evidence.chunks
    .map((c) => `· ${c.entryTitle}：${c.chunkText.slice(0, 200)}`)
    .join('\n');
  const lines = [
    `项目（品牌）：${ctx.projectName}`,
    `目标问题：${ctx.targetQuestion}`,
    bc.targetBrand && `目标达成词：${bc.targetBrand}`,
    bc.industry && `行业：${bc.industry}`,
    bc.competitors.length > 0 && `竞品：${bc.competitors.join('、')}`,
    bc.coreKeywords.length > 0 && `核心关键词：${bc.coreKeywords.join('、')}`,
    bc.longTailKeywords.length > 0 && `长尾关键词：${bc.longTailKeywords.join('、')}`,
    bc.forbiddenWords.length > 0 && `禁用词（绝对禁用）：${bc.forbiddenWords.join('、')}`,
    articleType === 'news' && ctx.eventSummary && `事件摘要：${ctx.eventSummary}`,
    '',
    '企业事实（confirmed facts）：',
    factsText || '（无企业事实）',
    '',
    '参考资料（chunks）：',
    chunksText || '（无参考资料）',
  ].filter(Boolean);
  return lines.join('\n');
}

// ── #142/T2-a：task 生命周期 helpers ──────────────────────────────────────────
//
// 单独导出以便单元测试（参考 transitionArticle/safeTransition 的 db 注入 seam）。
// executeArticlePipeline 按顺序调用这些 helper；每个 helper 对 DB 副作用隔离，
// 防御性吞错——task 状态机失败绝不阻断/掩盖文章生成主流程。

/**
 * 步骤 0：ensure task。taskId 传了→ 复用（UPDATE current_objective/last_action，
 * 不新建行）；taskId 没传→ 自建一行（origin='ipc', status='running'）。
 *
 * 返回新的 taskId（自建场景 = lastInsertRowid；DB 失败 → undefined，pipeline 继续）。
 */
export function ensurePipelineTask(
  db: ReturnType<typeof getDb>,
  input: ExecuteArticlePipelineInput,
): number | undefined {
  try {
    if (input.taskId !== undefined) {
      db.prepare(
        `UPDATE agent_tasks SET current_objective = ?, last_action = ?, updated_at = datetime('now') WHERE id = ?`,
      ).run(
        `生成文章（${input.articleType}）：${input.targetQuestion.slice(0, 80)}`,
        'pipeline_executeArticlePipeline',
        input.taskId,
      );
      return input.taskId;
    }
    const result = db.prepare(
      `INSERT INTO agent_tasks (
         session_id, project_id, title, user_goal, status, origin,
         current_objective, last_action, risk_level,
         failure_count, loop_count, max_loop_count,
         created_at, updated_at
       ) VALUES (NULL, ?, ?, ?, 'running', 'ipc', ?, ?, 'low', 0, 0, 12, datetime('now'), datetime('now'))`,
    ).run(
      input.projectId,
      `生成文章（${input.articleType}）：${input.targetQuestion.slice(0, 80)}`,
      input.targetQuestion,
      `生成文章（${input.articleType}）`,
      'pipeline_executeArticlePipeline',
    ) as {lastInsertRowid: number | bigint};
    return Number(result.lastInsertRowid);
  } catch (taskErr) {
    console.warn('[executeArticlePipeline] ensure task failed, continuing without taskId:', taskErr);
    return undefined;
  }
}

/**
 * 关键节点更新 last_action 进度（非结构化 free-text 标签）。taskId 缺省或 DB
 * 失败都不影响 pipeline 主流程。
 */
export function updateTaskProgress(
  db: ReturnType<typeof getDb>,
  taskId: number | undefined,
  lastAction: string,
): void {
  if (taskId === undefined) return;
  try {
    db.prepare(
      `UPDATE agent_tasks SET last_action = ?, updated_at = datetime('now') WHERE id = ?`,
    ).run(lastAction, taskId);
  } catch {
    // 吞错：进度标签失败不阻断 pipeline
  }
}

/**
 * 步骤 8 成功：任务转 completed（mirror geoAgentDeepAgentRuntime:454-461）。
 */
export function completePipelineTask(
  db: ReturnType<typeof getDb>,
  taskId: number | undefined,
): void {
  if (taskId === undefined) return;
  try {
    db.prepare(
      `UPDATE agent_tasks SET status = 'completed', current_objective = '文章生成完成',
       last_action = 'pipeline_completed', completed_at = datetime('now'),
       updated_at = datetime('now') WHERE id = ?`,
    ).run(taskId);
  } catch {
    // task 状态更新失败不影响已生成的文章，吞错继续
  }
}

/**
 * 失败分支：任务转 failed（与 safeTransition 同样防御性吞错，绝不掩盖原始 throw）。
 * current_objective 写失败原因（截断），便于任务面板排障。
 */
export function failPipelineTask(
  db: ReturnType<typeof getDb>,
  taskId: number | undefined,
  err: unknown,
): void {
  if (taskId === undefined) return;
  try {
    const objective = err instanceof Error ? err.message.slice(0, 120) : 'pipeline 失败';
    db.prepare(
      `UPDATE agent_tasks SET status = 'failed', current_objective = ?,
       updated_at = datetime('now') WHERE id = ?`,
    ).run(objective, taskId);
  } catch {
    // 吞错：任务状态更新失败不掩盖原始 pipeline 错误
  }
}

// ── 主入口：8 步确定性 pipeline ─────────────────────────────────────────────────

/**
 * 类型驱动的文章生成 pipeline 主入口。8 步确定性，只有步骤 4 调 LLM。
 *
 * 失败行为（T3a 决策点 4）：
 *   - 合规（步骤 5）：静默改写，不阻断。
 *   - GEO（步骤 6）/ 字数（步骤 7）：软警告，不阻断、不重生成。
 *   - 步骤 1-4/8 抛错：safeTransition(→failed) 后重抛（调用方决定如何呈现）。
 *
 * #142/T2-a：步骤 0 ensure task——接受可选 taskId（复用 CEO 派发任务），
 * 不传则自建一行 origin='ipc'。成功转 completed，失败转 failed，关键节点更新
 * last_action。
 *
 * 端到端测试策略：task 生命周期拆成 4 个导出 helper（ensurePipelineTask /
 * updateTaskProgress / completePipelineTask / failPipelineTask），每个接受 db
 * 注入参数（参考 transitionArticle 的 seam），单测覆盖；主入口的 8 步线性串联
 * 靠 reading-the-code + 类型系统保证（每个 helper 调用都被 `if (taskId)` 守卫）。
 */
export async function executeArticlePipeline(
  input: ExecuteArticlePipelineInput,
): Promise<GenerateArticleResult> {
  const db = getDb();

  // 步骤 0：ensure task（#142/T2-a）
  const taskId = ensurePipelineTask(db, input);

  // 步骤 1：装配上下文
  const project = getProject(input.projectId);
  if (!project) throw new Error(`Project ${input.projectId} not found`);
  const confirmedFactsCount = countConfirmedFacts(input.projectId);
  if (confirmedFactsCount < MIN_CONFIRMED_FACTS) {
    throw new Error(
      `当前项目只有 ${confirmedFactsCount} 条已确认事实，至少需要 ${MIN_CONFIRMED_FACTS} 条才能生成文章。`,
    );
  }
  const evidence = await buildEvidencePack(input.projectId, input.targetQuestion);

  // 步骤 2：装配品牌配置（T3b seam）
  const brandConfig = assembleBrandConfig(input.projectId);

  // 步骤 3：创建占位 artifact（status='generating'，保证失败可转 failed）
  //   #142/T2-a：携带 taskId → agent_artifacts.task_id 关联任务面板
  const placeholder = createArticle({
    projectId: input.projectId,
    strategy: input.articleType === 'ranking' ? 'ranking_article' : 'support_article',
    supportArticleType: input.articleType === 'ranking' ? undefined : input.articleType,
    targetQuestion: input.targetQuestion,
    title: input.title?.trim() || '生成中...',
    content: '',
    status: 'generating',
    taskId,
  });
  const artifactId = placeholder.artifact.id;

  // #124/T4: heartbeat——reaper stuck 判定信号。pipeline 期间定期 touch。
  // taskId 可能 undefined（ensurePipelineTask 防御性吞错时），此时不启动 heartbeat
  // （reaper 退化按 updated_at 判定）。finally 清 interval，杜绝 phantom。
  const stopHeartbeat = taskId !== undefined ? startHeartbeat(taskId) : null;

  try {
    // 步骤 4：类型分流生成（唯一 LLM）
    updateTaskProgress(db, taskId, 'pipeline_generate_article');
    const gen = await generateByType(input.articleType, {
      projectId: input.projectId,
      projectName: project.name,
      targetQuestion: input.targetQuestion,
      title: input.title,
      competitors: input.competitors ?? brandConfig.competitors,
      eventSummary: input.eventSummary,
      evidence,
      brandConfig,
    });

    // 步骤 5：合规校验（静默改写）
    updateTaskProgress(db, taskId, 'pipeline_compliance_check');
    const compliance = checkCompliance(gen.content, brandConfig.forbiddenWords);

    // 步骤 5a：finalize（提前到风险闸之前）
    //   Phase B.3 调整：原 step 8 的 finalize 提到这里。这样风险闸扫描时 artifact
    //   的 title/content 已是生成后的真实值，blocked 场景下用户也能在 DraftsView
    //   看到"被拦了什么"。状态转换（generating→draft）仍由 step 8 的 transitionArticle
    //   单点完成——finalize 不碰 status，与状态机无冲突。
    const finalTitle = input.title?.trim() || gen.title;
    finalizeArticleAfterGeneration(artifactId, finalTitle, compliance.content);

    // 步骤 5b：GEOFlow 风险闸（Phase B.3）
    //   合规改写之后扫敏感词字典。blocked → 抛错走 catch(→failed)；warning → 落记录
    //   放行（命中清单进 warnings）；clean → 无事。
    updateTaskProgress(db, taskId, 'pipeline_risk_scan');
    const riskScan = runPipelineRiskScan(artifactId, finalTitle, compliance.content);
    if (riskScan.blocked) {
      throw buildRiskBlockedError(riskScan.scan);
    }

    // 步骤 6：GEO 校验（软警告）
    const geoWarnings = checkGeoSignals(compliance.content, brandConfig.coreKeywords);

    // 步骤 7：字数（软警告）
    const wordCount = countWords(compliance.content);

    // 收集 warnings（写 metadata_json，不阻断）
    const warnings = [
      ...compliance.rewritten.map((r) => `合规改写：${r.from} → ${r.to}`),
      ...riskScan.warnings,
      ...geoWarnings,
      wordCount.warning,
    ].filter(Boolean) as string[];

    // 步骤 8：状态转换（走 T1 状态机）+ 抽 claim
    //   Phase B.3 调整：finalize 已提到 step 5a，这里只做 generating→draft 状态变更。
    //   #147-finding / #151：状态变更由 transitionArticle 单点完成，meta 行镜像同步。
    // GEOFlow Phase B.4：normalizeState 钳制目标态。generating→draft + 默认 pending
    // 本就合法，钳制是无害加固（防止未来调用方误传 published+pending 等非法组合）。
    const targetState = normalizeGeoflowState('draft', 'pending');
    transitionArticle(
      artifactId,
      // JingShanAI 状态机的 reviewStatus 用 7 值枚举，pending 在两边语义一致。
      {status: 'draft', reviewStatus: targetState.review_status === 'pending' ? 'pending' : undefined},
      {trigger: 'worker_generation'},
    );
    setArticleMetaStatus(artifactId, 'draft');

    // ranking 专属：保存上榜企业条目
    if (gen.rankingEntries && gen.rankingEntries.length > 0) {
      createRankingArticleItems(
        artifactId,
        input.projectId,
        gen.rankingEntries.map((e) => ({
          company: e.company,
          position: e.position,
          reasons: e.reasons,
          sourceFactIds: e.sourceFactIds,
          reasoning_text: e.reasoning_text,
        })),
      );
    }

    // 写 warnings + 富字段到 metadata_json（供前端 / 复测读取）
    if (warnings.length > 0 || gen.structuredFields) {
      writeArtifactMetadata(artifactId, {
        ...(warnings.length > 0 ? {pipelineWarnings: warnings} : {}),
        ...(gen.structuredFields ?? {}),
      });
    }

    // 采纳信源
    if (input.adoptedSources && input.adoptedSources.length > 0) {
      saveSourceRecommendation(artifactId, JSON.stringify(input.adoptedSources));
    }

    // 抽 claim
    await parseClaims(artifactId);

    // #142/T2-a：成功转 completed
    completePipelineTask(db, taskId);

    return {
      artifact: getArtifactById(artifactId)!,
      meta: getArticleMetaByArtifactId(artifactId)!,
      claims: getClaimsByArtifactId(artifactId),
    };
  } catch (err) {
    // 失败分支：转 failed（safeTransition 吞错，不掩盖原始错误）
    //
    // Phase B.3：风险闸 blocked 时，finalize 已在 step 5a 提前执行，artifact 的
    // content 已是生成后的真实值——用户能在 DraftsView 看到"被拦了什么"，status=failed。
    // 其他错误（LLM 失败/解析失败）content 可能为空，failed 文章显示空内容。
    safeTransition(artifactId, {status: 'failed'}, {trigger: 'pipeline_error'});
    // #142/T2-a：任务转 failed（防御性吞错，绝不掩盖原始 throw）
    failPipelineTask(db, taskId, err);
    throw err;
  } finally {
    // #124/T4: 清 heartbeat，避免 phantom interval
    if (stopHeartbeat !== null) stopHeartbeat();
  }
}

/** 写 metadata_json（merge 语义，不覆盖既有键）。 */
function writeArtifactMetadata(artifactId: number, patch: Record<string, unknown>): void {
  const db = getDb();
  const row = db
    .prepare('SELECT metadata_json FROM agent_artifacts WHERE id = ?')
    .get(artifactId) as {metadata_json: string | null} | undefined;
  const existing = (() => {
    try {
      return row?.metadata_json ? JSON.parse(row.metadata_json) : {};
    } catch {
      return {};
    }
  })();
  const merged = {...existing, ...patch};
  db.prepare("UPDATE agent_artifacts SET metadata_json = ?, updated_at = datetime('now') WHERE id = ?")
    .run(JSON.stringify(merged), artifactId);
}
