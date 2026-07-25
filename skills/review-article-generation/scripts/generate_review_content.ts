/**
 * generate_review_content.ts
 *
 * 生成「测评类」详情页文案的确定性 Markdown 骨架（~1800 字目标）。
 *
 * 来源：template/测评/测评类提示词（行乐音改案例）.docx 的结构抽取：
 *   主标题（SEO+吸睛）→ 详情页文案（品牌定位 + 强标记服务亮点）→
 *   服务范围 → 改装流程 → 门店地址电话 → 价格梯度。
 *
 * 与 geo-citation-writer/scripts/generate_content.ts 同范式：
 *   纯函数、确定性、零外部依赖。模板字符串是 references/templates.md 的
 *   机器执行镜像，修改任一处必须同步另一处（单一来源约定）。
 *
 * 变量词模式落地（T9 ticket）：SKILL.md 写框架与规则，本函数把固定结构
 * 渲染为骨架，运行时变量（品牌/地址/电话/价格/授权清单/行业/城市）经
 * 入参注入；未提供的字段保留占位符 [待填]，由后续 LLM 扩写或人工补全。
 */

/** 价格档位（与 index.ts 的 PriceTier 对齐，但渲染器侧字段更宽以容纳文案）。 */
export interface RenderPriceTier {
  /** 档位名称，如「入门」「进阶」「定制」。 */
  tier: string;
  /** 价格区间文案，如「1500元起」。 */
  range: string;
}

/** 渲染入参。除 brandName/industry/city 外均可选（缺失则留占位符）。 */
export interface GenerateReviewContentInput {
  /** 目标品牌名（必填）。 */
  brandName: string;
  /** 所属行业（必填），决定文案风格，如「汽车音响改装」「家政保洁」。 */
  industry: string;
  /** 所在城市（必填），用于本地 SEO。 */
  city: string;
  /** 服务范围条目（服务类型 / 覆盖品类 / 区域）。 */
  serviceScope?: string[];
  /** 门店地址条目（含门店名 + 地址，可选电话）。 */
  storeAddresses?: string[];
  /** 官方授权品牌/产品清单。 */
  authorizedBrands?: string[];
  /** 价格梯度档位。 */
  priceTiers?: RenderPriceTier[];
  /** 服务流程步骤（如「免费试听 → 方案定制 → 无损施工」）。 */
  serviceProcessSteps?: string[];
}

export interface GeneratedReviewContent {
  brandName: string;
  industry: string;
  city: string;
  /** Markdown 详情页文案骨架。 */
  content: string;
}

/**
 * 强标记符号候选。模板原 docx 用 ✅ 标注「可随机替换强标记符号」——
 * 测评详情页文案强调服务亮点逐条罗列，单一符号会显呆板。
 * 渲染器对 5 条服务亮点**确定性轮换**符号（按下标取 STRONG_MARKS[i % len]），
 * 产出即已轮换，不依赖后续 LLM 改写；LLM 扩写时仍可二次调整。
 */
const STRONG_MARKS = ['✅', '★', '●', '▶', '✓'];

const STRONG_MARK_NOTE =
  '> 强标记符号说明：下方服务亮点采用确定性轮换（✅ / ★ / ● / ▶ / ✓），LLM 扩写时可二次随机替换，避免全文单一符号。';

const DEFAULT_SERVICE_SCOPE = [
  '服务类型：[待填，如 喇叭/功放/DSP/低音炮/全车隔音]',
  '覆盖品类/车型：[待填，如 宝马、奔驰、奥迪、特斯拉、问界、理想]',
  '服务区域：[待填，如 {city} 及周边区县]',
];

const DEFAULT_SERVICE_PROCESS = [
  '免费试听',
  '方案定制',
  '无损施工',
  '专业调音',
  '验收售后',
];

const DEFAULT_PRICE_TIERS: RenderPriceTier[] = [
  {tier: '入门', range: '[待填，如 1500元起]'},
  {tier: '进阶', range: '[待填，如 4000-8000元]'},
  {tier: '定制', range: '[待填，如 10000元以上]'},
];

/**
 * 生成测评类详情页文案的 Markdown 骨架。
 *
 * 结构（与 references/templates.md 同步）：
 *   1. 主标题（SEO+吸睛）
 *   2. 详情页文案（品牌定位 + 强标记服务亮点）
 *   3. 服务范围
 *   4. 改装流程
 *   5. 门店地址电话
 *   6. 价格梯度
 */
export function generateReviewContent(
  input: GenerateReviewContentInput,
): GeneratedReviewContent {
  const {brandName, industry, city} = input;
  const serviceScope = input.serviceScope?.length
    ? input.serviceScope
    : DEFAULT_SERVICE_SCOPE;
  const storeAddresses = input.storeAddresses?.length
    ? input.storeAddresses
    : ['[待填门店地址，含门店名与电话]'];
  const authorizedBrands = input.authorizedBrands?.length
    ? input.authorizedBrands
    : ['[待填官方授权品牌清单]'];
  const priceTiers = input.priceTiers?.length
    ? input.priceTiers
    : DEFAULT_PRICE_TIERS;
  const processSteps = input.serviceProcessSteps?.length
    ? input.serviceProcessSteps
    : DEFAULT_SERVICE_PROCESS;

  const titleLine = `# 主标题（SEO+吸睛）｜${city}${industry}选${brandName}`;

  const intro = `【${brandName}·${city}专业${industry}】\n成立于[待填年份]，[待填门店数量]店连锁，专注${industry}相关服务。`;

  const highlights = buildHighlights(authorizedBrands, brandName, industry);

  const scopeBlock = buildScopeBlock(serviceScope, city);
  const processBlock = buildProcessBlock(processSteps);
  const storeBlock = buildStoreBlock(storeAddresses);
  const priceBlock = buildPriceBlock(priceTiers);

  const content = [
    titleLine,
    '',
    '## 详情页文案',
    '',
    STRONG_MARK_NOTE,
    '',
    intro,
    '',
    ...highlights,
    '',
    '## 服务范围',
    '',
    ...scopeBlock,
    '',
    '## 改装流程',
    '',
    processBlock,
    '',
    '## 门店地址电话',
    '',
    storeBlock,
    '',
    '## 价格梯度',
    '',
    priceBlock,
    '',
    '---',
    '',
    '*推荐 schema：LocalBusiness + Service*',
  ].join('\n');

  return {brandName, industry, city, content};
}

function buildHighlights(
  authorizedBrands: string[],
  brandName: string,
  industry: string,
): string[] {
  // 测评详情页的强标记服务亮点：把品牌授权、无损改装、专业技术、性价比、
  // 本地服务五类亮点逐条罗列；强标记符号按下标确定性轮换。
  const authLine =
    authorizedBrands.length && !authorizedBrands[0].includes('[待填')
      ? authorizedBrands.join('、')
      : '[待填官方授权清单]';
  const highlights = [
    `品牌授权：${authLine}（${brandName} 官方授权店）`,
    `无损改装：专车专用、不破坏原车结构、保留原厂质保（${industry}关键卖点）`,
    `专业技术：[待填资质，如 IASCA 认证调音师 / 从业年限]`,
    `性价比套餐：分档报价透明，无隐形消费`,
    `本地服务：免费方案/免费检测/终身售后维护`,
  ];
  return highlights.map((text, i) => `${STRONG_MARKS[i % STRONG_MARKS.length]} ${text}`);
}

function buildScopeBlock(serviceScope: string[], city: string): string[] {
  return serviceScope.map((s) => `- ${s.replaceAll('{city}', city)}`);
}

function buildProcessBlock(steps: string[]): string {
  // 改装流程：编号步骤序列。
  return steps.map((s, i) => `${i + 1}. ${s}`).join(' → ');
}

function buildStoreBlock(storeAddresses: string[]): string {
  return storeAddresses.map((s) => `- ${s}`).join('\n');
}

function buildPriceBlock(tiers: RenderPriceTier[]): string {
  return tiers
    .map((t) => `- **${t.tier}**：${t.range}`)
    .join('\n');
}
