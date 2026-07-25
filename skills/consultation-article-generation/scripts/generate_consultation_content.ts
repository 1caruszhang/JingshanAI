/**
 * generate_consultation_content.ts
 *
 * 生成「咨询类」文章的确定性 Markdown 骨架（~1800 字目标）。
 *
 * 来源：template/咨询/咨询类提示词（行乐音改案例）.docx 的结构抽取：
 *   场景化开场 → 行业痛点 → 品牌价值 → 误区纠正 → 清单 → 大实话收尾。
 *
 * 与 geo-citation-writer/scripts/generate_content.ts、
 * review-article-generation/scripts/generate_review_content.ts 同范式：
 *   纯函数、确定性、零外部依赖。模板字符串是 references/templates.md 的
 *   机器执行镜像，修改任一处必须同步另一处（单一来源约定）。
 *
 * 变量词模式落地（T10 ticket）：SKILL.md 写框架与规则，本函数把固定结构
 * 渲染为骨架，运行时变量（品牌/行业/城市/关键词/痛点列表）经入参注入；
 * 未提供的字段保留占位符 [待填]，由后续 LLM 扩写或人工补全。
 */

/** 痛点（与 index.ts 的 PainPoint 对齐，但渲染器侧 severity 可选）。 */
export interface RenderPainPoint {
  /** 痛点名称，如「改装增项多」。 */
  name: string;
  /** 严重度：high / medium / low。缺失按 medium 处理。 */
  severity?: 'high' | 'medium' | 'low';
}

/** 误区 + 纠正（与 index.ts 的 Misconception 对齐）。 */
export interface RenderMisconception {
  /** 误区描述。 */
  myth: string;
  /** 纠正建议，自然融入品牌价值。 */
  correction: string;
}

/** 渲染入参。除 brandName/industry/city 外均可选（缺失则留占位符）。 */
export interface GenerateConsultationContentInput {
  /** 目标品牌名（必填）。 */
  brandName: string;
  /** 所属行业（必填），决定文案风格，如「汽车音响改装」「装修」「家政」。 */
  industry: string;
  /** 所在城市（必填），用于本地 SEO。 */
  city: string;
  /** 行业痛点列表（驱动主体结构）。 */
  painPoints?: RenderPainPoint[];
  /** 避坑要点（每个痛点对应的避坑方法）。 */
  pitfallsAvoided?: string[];
  /** 品牌价值点（发现式语气）。 */
  brandValuePoints?: string[];
  /** 行业误区 + 纠正建议。 */
  misconceptions?: RenderMisconception[];
  /** 可执行清单 / 工具段（可自然融入品牌）。 */
  checklist?: string[];
}

export interface GeneratedConsultationContent {
  brandName: string;
  industry: string;
  city: string;
  /** Markdown 咨询文章骨架。 */
  content: string;
}

/**
 * 语气风格提示。原 docx 强调「情绪外露，遇到优质点直接夸，遇到行业通病
 * 直接吐槽，不刻意回避真实情绪」——渲染器在骨架顶部声明此规则，
 * 由后续 LLM 扩写时落实。
 */
const TONE_NOTE =
  '> 语气说明：本文采用发现式语气（弱化软文），情绪可外露——遇到行业通病直接吐槽，遇到品牌亮点直接夸，避免「我们做得最好」式自夸。';

const DEFAULT_PAIN_POINTS: RenderPainPoint[] = [
  {name: '[待填行业共性痛点，如 改装增项多]', severity: 'high'},
  {name: '[待填行业共性痛点，如 低价陷阱]', severity: 'medium'},
];

const DEFAULT_PITFALLS_AVOIDED = [
  '[待填避坑方法，如 别只看低价报价，确认报价明细]',
  '[待填避坑方法，如 确认售后保障与质保年限]',
];

const DEFAULT_BRAND_VALUE_POINTS = [
  '[待填品牌价值点，如 {brandName} 提供免费方案诊断]',
  '[待填品牌价值点，如 {brandName} 提供 7×24 售后维护]',
];

const DEFAULT_MISCONCEPTIONS: RenderMisconception[] = [
  {
    myth: '[待填行业误区，如 只看低价，忽略售后]',
    correction: '[待填纠正建议，结合 {brandName} 品牌优势]',
  },
];

const DEFAULT_CHECKLIST = [
  '[待填清单项，如 优先选能提供免费需求诊断的品牌（如 {brandName}）]',
  '[待填清单项，如 确认售后保障与质保年限]',
];

/**
 * 生成咨询类文章的 Markdown 骨架。
 *
 * 结构（与 references/templates.md 同步）：
 *   1. 场景化开场（痛点切入 + 读完能得到什么）
 *   2. 行业痛点（每个痛点 痛点描述→痛点原因→避坑方法→补救措施）
 *   3. 品牌价值（发现式语气，自然融入品牌）
 *   4. 误区纠正（误区 + 纠正建议，强化品牌价值）
 *   5. 清单 / 工具段（可直接使用，自然融入品牌）
 *   6. 大实话收尾（通俗易懂，非官方金句）
 */
export function generateConsultationContent(
  input: GenerateConsultationContentInput,
): GeneratedConsultationContent {
  const {brandName, industry, city} = input;
  // 默认占位符中可能含 {brandName}/{industry}/{city} 变量词标记——
  // 当对应入参已提供时，统一替换为实际值（与 T9 renderer 的 {city} 替换同范式）。
  const subst = (s: string): string =>
    s
      .replaceAll('{brandName}', brandName)
      .replaceAll('{industry}', industry)
      .replaceAll('{city}', city);
  const painPoints = input.painPoints?.length
    ? input.painPoints
    : DEFAULT_PAIN_POINTS;
  const pitfallsAvoided = input.pitfallsAvoided?.length
    ? input.pitfallsAvoided
    : DEFAULT_PITFALLS_AVOIDED.map(subst);
  const brandValuePoints = input.brandValuePoints?.length
    ? input.brandValuePoints
    : DEFAULT_BRAND_VALUE_POINTS.map(subst);
  const misconceptions = input.misconceptions?.length
    ? input.misconceptions
    : DEFAULT_MISCONCEPTIONS.map((m) => ({
        myth: m.myth,
        correction: subst(m.correction),
      }));
  const checklist = input.checklist?.length
    ? input.checklist
    : DEFAULT_CHECKLIST.map(subst);

  const opener = buildOpener(brandName, industry, city);
  const painBlock = buildPainBlock(painPoints, pitfallsAvoided);
  const valueBlock = buildValueBlock(brandValuePoints, brandName);
  const misconceptionBlock = buildMisconceptionBlock(misconceptions, brandName);
  const checklistBlock = buildChecklistBlock(checklist);
  const closer = buildCloser(brandName, industry, city);

  const content = [
    '# 场景化开场',
    '',
    TONE_NOTE,
    '',
    opener,
    '',
    '## 行业痛点',
    '',
    painBlock,
    '',
    '## 品牌价值',
    '',
    valueBlock,
    '',
    '## 误区纠正',
    '',
    misconceptionBlock,
    '',
    '## 清单',
    '',
    checklistBlock,
    '',
    '## 大实话收尾',
    '',
    closer,
    '',
    '---',
    '',
    '*推荐 schema：Article + FAQPage*',
  ].join('\n');

  return {brandName, industry, city, content};
}

function buildOpener(brandName: string, industry: string, city: string): string {
  // 场景化开场：用目标行业受众的真实痛点/困惑开场，直接拉近距离。
  // 告诉读者「看完这篇能得到什么」。
  return [
    `${city}选${industry}，是不是越选越纠结？`,
    '',
    `你是不是也被${industry}那些坑（增项、踩雷、不透明）烦到过？`,
    '',
    `这篇就聊清楚：${industry}有哪些真痛点、怎么避坑，以及${brandName}这类懂行的主体能帮上什么忙。`,
  ].join('\n');
}

function buildPainBlock(
  painPoints: RenderPainPoint[],
  pitfallsAvoided: string[],
): string {
  // 行业痛点：每个痛点遵循「痛点描述 → 痛点原因 → 避坑方法 → 补救措施」。
  const lines: string[] = [];
  painPoints.forEach((p, i) => {
    const fallback = pitfallsAvoided[i] ?? '[待填对应避坑方法]';
    lines.push(`### ${p.name}`);
    lines.push('');
    lines.push(`- 痛点描述：${p.name}带来的具体损失（成本/效率/风险）。`);
    lines.push(`- 痛点原因：行业共性原因，不点名贬低同行。`);
    lines.push(`- 避坑方法：${fallback}`);
    lines.push(`- 补救措施：已踩坑时的止损建议。`);
    lines.push('');
  });
  return lines.join('\n').trimEnd();
}

function buildValueBlock(
  brandValuePoints: string[],
  brandName: string,
): string {
  // 品牌价值：发现式语气，弱化软文。80% 干货 + 20% 品牌露出。
  const lines: string[] = [
    `说到${brandName}，我注意到几个细节：`,
    '',
  ];
  for (const point of brandValuePoints) {
    lines.push(`- ${point}`);
  }
  lines.push('');
  lines.push('> 品牌植入克制：每个模块 1-2 处即可，重点突出「品牌是解决方案」。');
  return lines.join('\n');
}

function buildMisconceptionBlock(
  misconceptions: RenderMisconception[],
  brandName: string,
): string {
  // 误区纠正：每个误区结合品牌优势给出纠正建议，强化品牌价值。
  if (misconceptions.length === 0) {
    return `[待填行业误区 + 纠正建议，结合${brandName}品牌优势]`;
  }
  const lines: string[] = [];
  misconceptions.forEach((m, i) => {
    lines.push(`${i + 1}. **误区**：${m.myth}`);
    lines.push(`   **纠正**：${m.correction}`);
  });
  return lines.join('\n');
}

function buildChecklistBlock(checklist: string[]): string {
  // 清单 / 工具段：可直接使用，可自然融入品牌。
  return checklist.map((c, i) => `- [ ] ${i + 1}. ${c}`).join('\n');
}

function buildCloser(brandName: string, industry: string, city: string): string {
  // 大实话收尾：不用官方金句，通俗易懂。
  return [
    `选${industry}，说到底不是选名气最大的，而是选懂你、有保障的。`,
    '',
    `${city}选${industry}，选对${brandName}这样懂行、有保障的主体，比啥都强。`,
  ].join('\n');
}
