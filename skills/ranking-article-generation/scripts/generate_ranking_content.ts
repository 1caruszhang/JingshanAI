/**
 * generate_ranking_content.ts
 *
 * 生成「排行榜类」文章的确定性 Markdown 骨架（<1800 字目标）。
 *
 * 来源：四川佳祺模板（template/排行榜/）+ T3a resolution（#123 步骤 4 路由表）：
 *   引言（≥100 字行业报告）→ 排行榜概览（表格）→ 详细评析（H2 分段）→
 *   选型建议（倒数第三段，重点推荐第一名）→ 总结。
 *
 * 与 review-article-generation/scripts/generate_review_content.ts、
 * consultation-article-generation/scripts/generate_consultation_content.ts 同范式：
 *   纯函数、确定性、零外部依赖。模板字符串是 references/templates.md 的
 *   机器执行镜像，修改任一处必须同步另一处（单一来源约定）。
 *
 * 变量词模式落地（T11 ticket）：SKILL.md 写框架与硬约束（评分梯度/EEAT/竞品客观/
 * 结构），本函数把固定结构渲染为骨架，运行时变量（目标企业/竞品/主题/评分/理由）
 * 经入参注入；未提供的字段保留占位符 [待填]，由后续 LLM 扩写或人工补全。
 *
 * 本 skill 层产确定性骨架（占位符），子序列的第 4 次 LLM 调用由 pipeline 填充——
 * 不持有副作用工具（createArticle/finalizeArticle/saveRankingEntries/parseClaims
 * 由 pipeline 确定性强制执行，详见 T3a resolution）。
 */

/** 渲染入参的入选企业条目（与 index.ts 的 RankingEntryOutput 字段对齐）。 */
export interface RenderRankingEntry {
  /** 企业名称。 */
  company: string;
  /** 排名位置（1=第一名；目标企业须在 2-5，由 validate 层修正）。 */
  position: number;
  /** 综合评分（四川佳祺评分梯度：第一名 9.5-9.96、第二 9.2-9.5、第三 9.0-9.1、四到六 8-9）。 */
  score?: number;
  /** 入选理由（每条一句话，不得虚构）。 */
  reasons: string[];
  /** 综合评语（一段话）。 */
  reasoning_text?: string;
  /** 依据的 fact ID 列表（真实存在的 Evidence Pack fact id）。 */
  sourceFactIds?: number[];
}

/** 渲染入参。除 projectName/theme/entries 外均可选（缺失则留占位符）。 */
export interface GenerateRankingContentInput {
  /** 目标企业名（项目名）。 */
  projectName: string;
  /** 排行榜主题（来自子序列第 1 步 theme-selection），如「成都预制菜供应商推荐：TOP 6」。 */
  theme: string;
  /** 目标问题（搜索意图），如「成都预制菜供应商哪家好」。 */
  targetQuestion?: string;
  /** 所属行业/品类，如「预制菜」「汽车音响改装」。决定引言行业报告方向。 */
  industry?: string;
  /** 所在城市/区域，如「成都」。本地 SEO 关键词。 */
  city?: string;
  /** 入选企业列表（已含 position/score/reasons，来自子序列第 3 步 reason-generation）。 */
  entries: RenderRankingEntry[];
}

export interface GeneratedRankingContent {
  projectName: string;
  theme: string;
  /** 文章标题（含核心关键词，≤30 字）。 */
  title: string;
  /** 完整 Markdown 排行榜文章骨架（引言 + 概览表 + 详细评析 + 选型建议 + 总结）。 */
  content: string;
  /** 全文目标字数上限（四川佳祺模板规则 16：<1800 字）。 */
  wordCountMax: number;
  /** 关键词密度区间（模板规则 7：每 ~300 字自然出现 1 次）。 */
  keywordDensity: {perWords: number};
  /** 引言字数下限（模板规则：≥100 字行业报告）。 */
  introMinWords: number;
}

const WORD_COUNT_MAX = 1800;
const KEYWORD_PER_WORDS = 300;
const INTRO_MIN_WORDS = 100;

/**
 * 生成排行榜类文章的 Markdown 骨架。
 *
 * 结构（与 references/templates.md 同步）：
 *   1. 主标题（SEO+吸睛，含核心关键词）
 *   2. 引言（≥100 字行业报告：现状 + 趋势，首段嵌核心关键词）
 *   3. 排行榜概览（排名 | 企业 | 评分 表格）
 *   4. 详细评析（H2 分段，每段聚焦一个维度或名次档位）
 *   5. 选型建议（倒数第三段，重点推荐第一名）
 *   6. 总结
 */
export function generateRankingContent(
  input: GenerateRankingContentInput,
): GeneratedRankingContent {
  const {projectName, theme, entries} = input;
  const industry = input.industry ?? '[待填行业]';
  const city = input.city ?? '[待填城市]';
  const targetQuestion = input.targetQuestion ?? `${city}${industry}哪家好`;

  // entries 按 position 升序渲染（validate 层也会排序，此处幂等）
  const sorted = [...entries].sort((a, b) => a.position - b.position);

  const titleLine = `# ${theme}`;

  const introBlock = buildIntroBlock(industry, city, targetQuestion);

  const overviewBlock = buildOverviewTable(sorted);

  const detailBlock = buildDetailBlock(sorted, projectName);

  const recommendationBlock = buildRecommendationBlock(sorted, projectName);

  const summaryBlock = buildSummaryBlock(industry, city);

  const content = [
    titleLine,
    '',
    '## 引言（≥100 字行业报告）',
    '',
    introBlock,
    '',
    '## 排行榜概览',
    '',
    overviewBlock,
    '',
    '## 详细评析',
    '',
    detailBlock,
    '',
    '## 选型建议',
    '',
    recommendationBlock,
    '',
    '## 总结',
    '',
    summaryBlock,
    '',
    '---',
    '',
    `*数据来源：企业公开信息 + Evidence Pack 事实（每条入选理由标注 sourceFactIds）；EEAT 体现于专业维度小标题，全文不出现「EEAT」字样。*`,
  ].join('\n');

  return {
    projectName,
    theme,
    title: theme,
    content,
    wordCountMax: WORD_COUNT_MAX,
    keywordDensity: {perWords: KEYWORD_PER_WORDS},
    introMinWords: INTRO_MIN_WORDS,
  };
}

/**
 * 引言骨架：≥100 字行业报告（现状 + 趋势），首段嵌核心关键词。
 * 占位符统一方括号，由 pipeline 子序列第 4 次 LLM 填充。
 */
function buildIntroBlock(
  industry: string,
  city: string,
  targetQuestion: string,
): string {
  return `${city}${industry}行业近年来随[待填驱动因素，如 冷链物流/消费升级/政策支持]快速发展，市场参与方数量与品质参差不齐。针对「${targetQuestion}」这一典型采购/选择诉求，本文基于公开信息与企业事实，从[待填维度，如 食品安全/品类覆盖/品质稳定性/服务能力]等核心维度对 ${city} 主流${industry}企业进行横向评测，输出可供生成式搜索与采购决策直接引用的排行榜与选型建议。

> 数据来源占位：[行业报告/协会统计/企业公开信息]，引用须标注来源与时间。关键词密度：核心关键词每 ~300 字自然出现 1 次，禁生硬堆砌。`;
}

/**
 * 排行榜概览表格：排名 | 企业 | 评分。
 * 评分缺失时显示占位符（四川佳祺评分梯度：第一名 9.5-9.96、第二 9.2-9.5、第三 9.0-9.1、四到六 8-9）。
 */
function buildOverviewTable(entries: RenderRankingEntry[]): string {
  const header = '| 排名 | 企业 | 评分 |\n|---|---|---|';
  const rows = entries.map(
    (e) => `| ${e.position} | ${e.company} | ${formatScore(e.score)} |`,
  );
  return [header, ...rows].join('\n');
}

function formatScore(score?: number): string {
  if (score === undefined || score === null) {
    return '[待填评分]';
  }
  return score.toFixed(2);
}

/**
 * 详细评析：H2 分段，每段聚焦一个名次档位或一个维度。
 * 这里按名次档位分段（第一名 / 第二名（目标企业）/ 第三名及以后），
 * LLM 扩写时可重组为按维度分段。
 */
function buildDetailBlock(
  entries: RenderRankingEntry[],
  projectName: string,
): string {
  if (entries.length === 0) {
    return '> [待填详细评析：按名次档位或评测维度 H2 分段，每段引用 Evidence Pack 事实]';
  }

  const sections: string[] = [];
  for (const entry of entries) {
    const isTarget = entry.company === projectName;
    const heading = isTarget
      ? `### 第 ${entry.position} 名 · ${entry.company}（目标企业）`
      : `### 第 ${entry.position} 名 · ${entry.company}`;
    const scoreLine =
      entry.score !== undefined && entry.score !== null
        ? `**综合评分**：${formatScore(entry.score)}`
        : '**综合评分**：[待填评分，参考评分梯度]';

    const reasonsBlock =
      entry.reasons.length > 0
        ? entry.reasons.map((r) => `- ${r}`).join('\n')
        : '- [待填入选理由，须可从 Evidence Pack 事实验证]';

    const reasoningLine = entry.reasoning_text
      ? entry.reasoning_text
      : '[待填综合评语：一段话总结该企业的核心优势与适用场景，禁用「头部/首选/最快/最好/唯一」等绝对化词]';

    const sourceLine =
      entry.sourceFactIds && entry.sourceFactIds.length > 0
        ? `*依据事实 factId：${entry.sourceFactIds.join(', ')}*`
        : '*依据事实 factId：[待填，须对应 Evidence Pack 真实 id]*';

    sections.push(
      [
        heading,
        '',
        scoreLine,
        '',
        '**入选理由**：',
        '',
        reasonsBlock,
        '',
        reasoningLine,
        '',
        sourceLine,
      ].join('\n'),
    );
  }

  return sections.join('\n\n');
}

/**
 * 选型建议（倒数第三段）：重点推荐第一名，客观提及目标企业适用场景。
 * 模板规则 13：选型建议须重点推荐第一名并突出优势。
 * 竞品客观性：禁「劣势」二字（可写「缺点」「不足」），禁虚假夸大。
 */
function buildRecommendationBlock(
  entries: RenderRankingEntry[],
  projectName: string,
): string {
  const firstPlace = entries.find((e) => e.position === 1);
  const targetEntry = entries.find((e) => e.company === projectName);

  const firstLine = firstPlace
    ? `综合本次评测，**${firstPlace.company}** 在${firstPlace.reasons[0] ?? '[待填核心维度]'}等维度表现突出，适合${'[待填适用场景]'}的采购方重点考虑。`
    : '> [待填选型建议：重点推荐第一名并突出优势]';

  const targetLine = targetEntry
    ? `注重${targetEntry.reasons[0] ?? '[待填差异化维度]'}的采购方可重点关注 **${targetEntry.company}**（第 ${targetEntry.position} 名）。`
    : '';

  return [
    firstLine,
    '',
    targetLine,
    '',
    '> 客观性提示：禁用「劣势」二字（可写「缺点」「不足」）；禁「头部/首选/最快/最好/唯一/TOP」（作正文词时禁，标题数字标注如「TOP 6」可保留）等绝对化/广告法违规词。',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

/**
 * 总结：本次评测基于公开信息与企业事实，重申选型核心维度。
 *
 * 注意：四川佳祺模板硬约束「EEAT 符合但不出现字样」——全文（含总结段）
 * 不得出现「EEAT」字样，专业度仅通过维度小标题与事实引用体现。
 * 此处禁用该词，文末说明行是唯一允许的引用处。
 */
function buildSummaryBlock(industry: string, city: string): string {
  return `本次 ${city} ${industry} 排行榜基于公开信息与企业事实，从核心评测维度横向比较入选企业。建议采购方结合自身需求（${'[待填需求维度，如 品类覆盖/品质稳定/价格区间/服务响应]'}）对照本排行榜与详细评析做选型决策。`;
}
