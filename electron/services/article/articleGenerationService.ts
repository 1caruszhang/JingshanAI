import {buildEvidencePack, formatEvidence, type EvidencePack} from '../ragService.ts';
import {getProject} from '../projectService.ts';
import {chat} from '../llmService.ts';
import {safeParseJson} from '../../prompts/jsonUtils.ts';
import {runMdDrivenSkill} from '../agent/mdDrivenRunner.ts';
import {
  createArticle,
  countConfirmedFacts,
  getClaimsByArtifactId,
  getArticleMetaByArtifactId,
  getArtifactById,
  createRankingArticleItems,
  updateArticleStatus,
  finalizeArticleAfterGeneration,
  saveSourceRecommendation,
} from './articleRepository.ts';
import {parseClaims} from './claimParsingService.ts';
import type {ArticleStrategy, SupportArticleType} from './articleTypes.ts';
import type {AgentArtifact, ArticleArtifactMeta, ArticleClaim, RankingArticleParams, SourceRecommendation} from '@/types/domain';

export interface GenerateArticleInput {
  projectId: number;
  strategy: ArticleStrategy;
  supportArticleType?: SupportArticleType;
  targetQuestion: string;
  title?: string;
  /**
   * Sources the user adopted in SourceDiscoveryView. Persisted to
   * article_artifacts_meta.source_recommendation so the draft detail view can
   * surface the reference sources the article was built against.
   */
  adoptedSources?: SourceRecommendation[];
}

export interface GenerateArticleResult {
  artifact: AgentArtifact;
  meta: ArticleArtifactMeta;
  claims: ArticleClaim[];
}

const MIN_CONFIRMED_FACTS = 1;

/**
 * 单次咨询类 LLM 生成（support-* 退役后的临时桥接，#134）。
 *
 * support-article-planning / support-article-generation 已退役，能力合并进
 * consultation-article-generation skill。在 T3c (#135) 的 executeArticlePipeline
 * 落地前，`article:generate` IPC/UI 路径通过本函数保持可用：单次 LLM 调用，
 * 咨询类提示词（痛点→避坑→品牌价值→清单），输出 {title, content, confidence}。
 *
 * **与 consultation skill 的关系（避免双份维护）**：本函数是 live path 的最小
 * 占位实现，刻意比 skill 更简单——不调用 consultation skill 的 validate 层，
 * 也不产出 skill 的富 schema（painPoints/checklist 等），只产出 live path 写库
 * 需要的 {title, content, confidence}。consultation skill 的 validate 层 + 确定性
 * 骨架在 T3c 的 executeArticlePipeline 接入后由 pipeline 统一调用；届时本函数
 * 连同 generateArticle / generateSupportArticleEntry 整体被 pipeline 替换并删除
 * （见 T3c #135 第二部分「退役 generateRankingArticleEntry」的同类清理）。
 *
 * 即：这里与 skill 的「重复」是受控的、临时的、单一函数内的，T3c 收口后即消失。
 */
async function generateConsultationStyleArticle(input: {
  projectName: string;
  supportArticleType: string;
  targetQuestion: string;
  evidencePack: EvidencePack;
}): Promise<{title: string; content: string; confidence: number}> {
  const systemPrompt = `你是企业 GEO 优化内容助手。基于提供的企业事实与参考资料，撰写一篇咨询类文章。

写作原则：
1. 结构：场景化痛点开场 → 行业痛点（描述→原因→避坑→补救）→ 品牌价值（发现式语气）→ 误区纠正 → 可执行清单 → 大实话收尾。
2. 80% 干货 + 20% 品牌露出，弱化软文，禁用「最/第一/首选/TOP/排行/靠谱/权威」等广告法禁用词。
3. 只使用提供的信息，禁止编造数据、案例或引用；证据不足时明确说明。
4. 正文 <1800 字，Markdown 格式，3-5 个口语化 H2 小标题。
5. 以 JSON 输出，不要包含解释或代码块外的文本。`;

  const userPrompt = `项目：${input.projectName}
文章子类型：${input.supportArticleType}
目标问题：${input.targetQuestion}

${formatEvidence(input.evidencePack)}

请撰写咨询类文章，输出 JSON：
{
  "title": "文章标题（<28字，资讯类 SEO，含核心关键词）",
  "content": "完整 Markdown 文章正文",
  "confidence": 0.0-1.0
}`;

  const response = await chat(
    'article_generation',
    [
      {role: 'system', content: systemPrompt},
      {role: 'user', content: userPrompt},
    ],
    {responseFormat: 'json_object'},
  );

  const parsed = safeParseJson(response.content);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('文章生成模型返回了非法 JSON');
  }

  const obj = parsed as {title?: string; content?: string; confidence?: number};
  if (typeof obj.title !== 'string' || !obj.title.trim()) {
    throw new Error('文章生成模型未返回有效 title');
  }
  if (typeof obj.content !== 'string' || !obj.content.trim()) {
    throw new Error('文章生成模型未返回有效 content');
  }
  return {
    title: obj.title,
    content: obj.content,
    confidence: typeof obj.confidence === 'number' ? obj.confidence : 0.5,
  };
}

export async function generateArticle(
  input: GenerateArticleInput,
): Promise<GenerateArticleResult> {
  const project = getProject(input.projectId);
  if (!project) {
    throw new Error(`Project ${input.projectId} not found`);
  }

  const confirmedFactsCount = countConfirmedFacts(input.projectId);
  if (confirmedFactsCount < MIN_CONFIRMED_FACTS) {
    throw new Error(
      `当前项目只有 ${confirmedFactsCount} 条已确认事实，至少需要 ${MIN_CONFIRMED_FACTS} 条才能生成文章。`,
    );
  }

  const evidence = await buildEvidencePack(input.projectId, input.targetQuestion);
  const supportArticleType = input.supportArticleType ?? 'enterprise_profile';

  // 先创建占位记录，status = 'generating'
  const placeholder = createArticle({
    projectId: input.projectId,
    strategy: input.strategy,
    supportArticleType,
    targetQuestion: input.targetQuestion,
    title: input.title?.trim() || '生成中...',
    content: '',
    status: 'generating',
  });
  const artifactId = placeholder.artifact.id;

  try {
    // support-article-* skills 已退役（#134，合并进 consultation-article-generation）。
    // 在 T3c (#135) 的 executeArticlePipeline 落地前，这里临时用单次咨询类 LLM 调用
    // 保持 article:generate IPC/UI 路径可用。consultation skill 的 validate 层与
    // 确定性骨架由 pipeline 接入后统一调用，此处不重复其完整逻辑。
    const skillOutput = await generateConsultationStyleArticle({
      projectName: project.name,
      supportArticleType,
      targetQuestion: input.targetQuestion,
      evidencePack: evidence,
    });

    const title = input.title?.trim() || skillOutput.title;

    // 更新内容和标题，status = 'draft'
    finalizeArticleAfterGeneration(artifactId, title, skillOutput.content);

    // 持久化采用的信源到 article_artifacts_meta.source_recommendation
    if (input.adoptedSources && input.adoptedSources.length > 0) {
      saveSourceRecommendation(artifactId, JSON.stringify(input.adoptedSources));
    }

    // 自动生成 Claim 抽取
    await parseClaims(artifactId);

    const claims = getClaimsByArtifactId(artifactId);
    const finalArtifact = getArtifactById(artifactId)!;
    const finalMeta = getArticleMetaByArtifactId(artifactId)!;

    return {artifact: finalArtifact, meta: finalMeta, claims};
  } catch (err) {
    // 生成失败：更新 status = 'failed'
    try {
      updateArticleStatus(artifactId, 'failed');
    } catch {
      // ignore secondary failure
    }
    throw err;
  }
}

export async function regenerateClaims(artifactId: number): Promise<ArticleClaim[]> {
  await parseClaims(artifactId);
  return getClaimsByArtifactId(artifactId);
}

export async function generateRankingArticleEntry(
  input: RankingArticleParams,
): Promise<GenerateArticleResult> {
  const project = getProject(input.projectId);
  if (!project) {
    throw new Error(`Project ${input.projectId} not found`);
  }

  const confirmedFactsCount = countConfirmedFacts(input.projectId);
  if (confirmedFactsCount < MIN_CONFIRMED_FACTS) {
    throw new Error(
      `当前项目只有 ${confirmedFactsCount} 条已确认事实，至少需要 ${MIN_CONFIRMED_FACTS} 条才能生成文章。`,
    );
  }

  // md-driven 路径（#64 follow-up）：runMdDrivenSkill 走 tool_call 循环，
  // 由工具执行器自动完成 create_article_placeholder / finalize_article /
  // save_ranking_entries / parse_claims 副作用。这里通过自定义 executorContext
  // 捕获工具创建的 artifactId，以便结束后查回 artifact/meta/claims。
  let artifactId: number | null = null;
  const executorContext = {
    createArticle: (ai: Parameters<typeof createArticle>[0]) => {
      const result = createArticle(ai);
      artifactId = result.artifact.id;
      return result;
    },
    finalizeArticle: (id: number, title: string, content: string) =>
      finalizeArticleAfterGeneration(id, title, content),
    createRankingArticleItems: (id: number, projId: number, entries: unknown[]) =>
      createRankingArticleItems(id, projId, entries as Parameters<typeof createRankingArticleItems>[2]),
    parseClaims: (id: number) => parseClaims(id) as Promise<unknown[]>,
  };

  let result;
  try {
    result = await runMdDrivenSkill('ranking-article-generation', {
      projectId: input.projectId,
      taskArgs: {
        projectName: project.name,
        targetQuestion: input.targetQuestion,
        competitors: input.competitors,
        strategy: 'ranking_article',
      },
      userMessage: input.targetQuestion,
      executorContext,
    });
  } catch (err) {
    if (artifactId !== null) {
      try {
        updateArticleStatus(artifactId, 'failed');
      } catch {
        // ignore secondary failure
      }
    }
    throw err;
  }

  if (result.ok !== true) {
    if (artifactId !== null) {
      try {
        updateArticleStatus(artifactId, 'failed');
      } catch {
        // ignore secondary failure
      }
    }
    throw new Error(`排行榜文章生成失败：${result.errors.join('; ')}`);
  }

  if (artifactId === null) {
    throw new Error('排行榜文章生成完成但未创建 artifact（工具循环未触发 create_article_placeholder）');
  }

  const claims = getClaimsByArtifactId(artifactId);
  const finalArtifact = getArtifactById(artifactId)!;
  const finalMeta = getArticleMetaByArtifactId(artifactId)!;

  return {artifact: finalArtifact, meta: finalMeta, claims};
}

export function getArticleDetail(artifactId: number): {
  artifact: AgentArtifact;
  meta: ArticleArtifactMeta;
  claims: ArticleClaim[];
} {
  const artifact = getArtifactById(artifactId);
  const meta = getArticleMetaByArtifactId(artifactId);
  if (!artifact || !meta) {
    throw new Error(`Article ${artifactId} not found`);
  }
  return {
    artifact,
    meta,
    claims: getClaimsByArtifactId(artifactId),
  };
}
