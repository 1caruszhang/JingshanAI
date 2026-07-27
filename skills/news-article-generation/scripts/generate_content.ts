/**
 * generate_content.ts — T8 (#132) news-article-generation 倒金字塔新闻稿骨架生成。
 *
 * 纯函数、确定性，无外部依赖（对齐 skills/geo-citation-writer/scripts/generate_content.ts 范式）。
 *
 * 形态来源（T3a resolution #123 步骤 4 路由表）：
 *   news 子序列 = 5W1H 要素提取 → 倒金字塔正文（2 次顺序 LLM）。
 * 本 skill 层产出**两段确定性骨架**（lead = 导语含 5W1H 占位；body = 倒金字塔主体），
 * 由 pipeline 调用方在子序列里分别用 LLM 填充——skill 不持有副作用工具。
 *
 * 模板来源（template/新闻/ 两个东弘锁业 docx）：
 *   倒金字塔（导语 100 字 → 主体 500 字 2-3 小标题递进 → 结尾 120 字）
 *   + 数据来源标注（物业协会/派出所/企业服务记录）
 *   + 字数 1000-1600 + 关键词密度 2-5% + 合规禁用词 + "凭有效证件开锁"。
 *
 * 【单一来源约定】本文件的模板字符串是 references/templates.md 的机器执行镜像。
 * 修改任一模板时，必须同步另一处。两处不一致 = bug。
 */

export interface GenerateNewsDraftInput {
  /** 区域，如 "锦江区"。来自 T3b brandConfig 注入。 */
  region: string;
  /** 行业，如 "开锁"。来自 T3b brandConfig。 */
  industry: string;
  /** 品牌达成词，如 "东弘锁业"。来自 T3b brandConfig.brandName。 */
  brandName: string;
  /** 事件摘要，如 "便民开锁服务升级"。来自运行时事件要素注入。 */
  eventSummary: string;
}

export interface GenerateNewsDraftResult {
  /** 文章标题（含核心关键词 + 数据/亮点占位） */
  title: string;
  /** 导语段骨架（5W1H 占位，对应子序列第 1 次 LLM 输入） */
  lead: string;
  /** 导语字数上限指引（倒金字塔导语约束，≤100 字） */
  leadGuideline: number;
  /** 主体段骨架（2-3 小标题递进，对应子序列第 2 次 LLM 输入） */
  body: string;
  /** 结尾段骨架（总结 + 品牌愿景） */
  closing: string;
  /** 结尾字数上限指引（≤150 字） */
  closingGuideline: number;
  /** 全文目标字数区间（1000-1600） */
  wordCountGuideline: {min: number; max: number};
  /** 关键词密度区间（2%-5%） */
  keywordDensity: {min: number; max: number};
  /** 合规提示（禁用词清单 + 开锁行业规范占位） */
  complianceNote: string;
  /** 完整 Markdown（标题 + 导语 + 主体 + 结尾拼接） */
  content: string;
}

const LEAD_GUIDELINE = 100;
const CLOSING_GUIDELINE = 150;
const WORD_COUNT = {min: 1000, max: 1600};
const KEYWORD_DENSITY = {min: 0.02, max: 0.05};

/**
 * 导语骨架：倒金字塔顶端，5W1H 全要素占位。
 * 占位符统一方括号，由 pipeline 子序列第 1 次 LLM 填充。
 */
const LEAD_TEMPLATE = `## 导语（${LEAD_GUIDELINE} 字内 · 5W1H 全要素）

[时间：2026 年 X 月 X 日]，[地点：${'{region}'}]，[人物：${'{industry}'}行业从业者/协会代表/辖区民警]——[事件：${'{eventSummary}'}]。[原因：为规范${'{industry}'}服务秩序/响应居民紧急需求/提升安全标准]，[结果：${'{brandName}'}推出[具体动作]，惠及[人群]。

> 数据来源占位：[企业服务记录/物业协会统计/辖区派出所通报]，引用须标注来源与时间。`;

/**
 * 主体骨架：倒金字塔递进，2-3 个小标题分层。
 * 占位符对应 pipeline 子序列第 2 次 LLM 输入。
 */
const BODY_TEMPLATE = `## 主体（约 500 字 · 2-3 小标题递进）

## [1. 事件背景]

[行业现状 + 本次事件的触发动因。开篇可用冲击数据切入，如「据${'{region}'}物业协会统计，辖区每月${'{industry}'}求助超 N 起」。数据来源必须标注。]

## [2. 现场直击]

[事件细节 + 用户真实场景。可嵌入 1-2 句用户证言（${'{brandName}'}客户/辖区居民），证言须注明采访时间与来源。]

## [3. 行业解读 / 服务亮点]

[${'{brandName}'}在本次事件中的具体举措（响应速度/技术专业/价格透明/24 小时服务），自然关联事件，不硬广。过渡用「此外」「值得关注的是」「业内人士指出」等连接词。]

> 核心关键词（${'{region}'}${'{industry}'}、${'{region}'}换锁修锁）密度 2%-5%，每 300 字自然出现 1 次长尾词（如「${'{region}'}汽车开锁」「${'{region}'}防盗门换锁」）。`;

/**
 * 结尾骨架：总结事件价值 + 品牌愿景，可加轻互动。
 */
const CLOSING_TEMPLATE = `## 结尾（${CLOSING_GUIDELINE} 字内 · 总结 + 愿景）

本次事件标志着${'{region}'}${'{industry}'}服务[走向规范化/便民化升级]。${'{brandName}'}将继续[愿景：坚守行业规范、保障居民安全、推动服务透明]。可加 1 句轻互动：「你遇到过哪些${'{industry}'}难题？欢迎留言分享。」`;

/**
 * 合规提示：禁用词清单 + 开锁行业规范。
 * 独立成段，供 pipeline 步骤 5 合规校验直接引用扫描。
 */
const COMPLIANCE_NOTE = `### 合规要求（pipeline 步骤 5 扫描）

**禁用绝对化/虚假词汇（示例，非穷尽）：** 最快、最好、唯一、100%、万能开锁、绝对安全、全网第一。
**开锁行业规范：** 全文须强调「凭有效证件开锁」，不得宣传任何非法开锁技术或服务。
**数据标注：** 所有数据须注明来源（物业协会/派出所/企业服务记录）与时间。
**品牌露出：** 自然关联事件提及，禁止整段品牌历史硬广。`;

/**
 * 标题骨架：用户痛点/高频需求 + 品牌解决方案 + 数据/亮点，15-25 字。
 * 字数约束写在 SKILL.md 硬约束段，模板本体与 references/templates.md §1 保持一致。
 */
function buildTitle(input: GenerateNewsDraftInput): string {
  return `# [${input.region}${input.industry}] ${input.eventSummary}：[品牌 ${input.brandName} 动作] + [数据/亮点]`;
}

function render(template: string, input: GenerateNewsDraftInput): string {
  return template
    .replaceAll('{region}', input.region)
    .replaceAll('{industry}', input.industry)
    .replaceAll('{brandName}', input.brandName)
    .replaceAll('{eventSummary}', input.eventSummary);
}

/**
 * 生成倒金字塔新闻稿骨架。
 *
 * skill 层只产占位符骨架；子序列的两次 LLM 调用（5W1H 提取 → 正文填充）由
 * v2 article_writer subagent 执行（ADR-0002 约束 ②）。本函数无副作用、不调 LLM。
 *
 * #185 / Phase B5：原 executeArticlePipeline news 分支已退役。
 *
 * @example
 * ```ts
 * const draft = generateNewsDraft({
 *   region: '锦江区', industry: '开锁',
 *   brandName: '东弘锁业', eventSummary: '便民开锁服务升级',
 * });
 * // draft.lead 含 5W1H 占位；draft.body 含 2-3 小标题骨架
 * ```
 */
export function generateNewsDraft(input: GenerateNewsDraftInput): GenerateNewsDraftResult {
  const title = buildTitle(input);
  const lead = render(LEAD_TEMPLATE, input);
  const body = render(BODY_TEMPLATE, input);
  const closing = render(CLOSING_TEMPLATE, input);
  const content = [title, '', lead, '', body, '', closing, '', COMPLIANCE_NOTE].join('\n');

  return {
    title,
    lead,
    leadGuideline: LEAD_GUIDELINE,
    body,
    closing,
    closingGuideline: CLOSING_GUIDELINE,
    wordCountGuideline: WORD_COUNT,
    keywordDensity: KEYWORD_DENSITY,
    complianceNote: COMPLIANCE_NOTE,
    content,
  };
}
