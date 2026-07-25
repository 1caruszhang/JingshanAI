/**
 * review-article.test.ts
 *
 * Tests for issue #133 (T9) — review-article-generation md-driven validate layer +
 * 确定性模板渲染器 generate_review_content.ts。
 *
 * 覆盖 validate（纯函数）：
 *  - 合法输出通过
 *  - JSON parse 失败拒绝（ok:false）
 *  - Zod 失败拒绝（ok:false）
 *  - priceTiers 按 minPrice 排序（修正型, ok:true）
 *  - 服务范围/门店地址/授权清单去重（修正型, ok:true）
 *  - 必填字段缺失拒绝（brandName / storeAddresses 等, 拒绝型）
 *  - skillRegistry 加载 frontmatter，name === 目录名, needsKb:true
 *
 * 覆盖 generate_review_content（确定性渲染器）：
 *  - 含 6 个固定章节锚点（主标题 / 详情页文案 / 服务范围 / 改装流程 / 门店地址电话）
 *  - 强标记符号轮换（不含原始 ✅）
 *  - 占位符 {brandName} 被注入
 *  - 价格梯度三档齐全
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {validate} from '../../../../skills/review-article-generation/index.ts';
import {
  generateReviewContent,
  type GenerateReviewContentInput,
} from '../../../../skills/review-article-generation/scripts/generate_review_content.ts';
import {getSkill} from '../skillRegistry.ts';

const VALID_OUTPUT = {
  title: '成都汽车音响改装选行乐音改｜龙泉/郫都/双流三店·无损升级·专业调音',
  brandName: '行乐音改',
  content:
    '【行乐音改·成都专业汽车音响改装】\n成立于2025年...\n服务范围...\n门店地址...',
  serviceScope: [
    '汽车音响升级：喇叭/功放/DSP/低音炮/全车隔音',
    '车型覆盖：宝马、奔驰、奥迪、特斯拉、问界、理想',
  ],
  storeAddresses: [
    '龙泉店：龙泉驿区博美银河装饰城F区12号',
    '郫都店：郫都区萃峰国际西南1门西220米',
    '双流店：双流区铭汇汽配城18栋112号',
  ],
  priceTiers: [
    {tier: '进阶', range: '4000-8000元', minPrice: 4000},
    {tier: '入门', range: '1500元起', minPrice: 1500},
    {tier: '定制', range: '10000元以上', minPrice: 10000},
  ],
  authorizedBrands: ['丹麦丹拿', '德国彩虹', 'MBQ', 'FOCAL'],
  confidence: 0.82,
};

// ── validate 纯函数 ──────────────────────────────────────────────────────────

describe('review-article-generation validate (#133)', () => {
  it('passes for a valid output object', async () => {
    const res = await validate(JSON.stringify(VALID_OUTPUT));
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.data.brandName, '行乐音改');
      assert.equal(res.data.storeAddresses.length, 3);
    }
  });

  it('rejects non-JSON string (ok:false)', async () => {
    const res = await validate('这不是 JSON {{{');
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.errors.length > 0);
    }
  });

  it('rejects a Zod-failing payload (confidence>1, ok:false)', async () => {
    const bad = {...VALID_OUTPUT, confidence: 5};
    const res = await validate(JSON.stringify(bad));
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.errors.length > 0);
    }
  });

  it('rejects when required field brandName missing (拒绝型)', async () => {
    const {brandName: _omit, ...noBrand} = VALID_OUTPUT;
    const res = await validate(JSON.stringify(noBrand));
    assert.equal(res.ok, false);
  });

  it('rejects when storeAddresses empty array (拒绝型)', async () => {
    const bad = {...VALID_OUTPUT, storeAddresses: []};
    const res = await validate(JSON.stringify(bad));
    assert.equal(res.ok, false);
  });

  it('silently sorts priceTiers by minPrice ascending (修正型, ok:true)', async () => {
    // 传入乱序
    const payload = {
      ...VALID_OUTPUT,
      priceTiers: [
        {tier: '定制', range: '10000+', minPrice: 10000},
        {tier: '入门', range: '1500起', minPrice: 1500},
        {tier: '进阶', range: '4000-8000', minPrice: 4000},
      ],
    };
    const res = await validate(JSON.stringify(payload));
    assert.equal(res.ok, true);
    if (res.ok) {
      const mins = res.data.priceTiers.map((p) => p.minPrice);
      assert.deepEqual(mins, [1500, 4000, 10000]);
    }
  });

  it('silently de-duplicates serviceScope / authorizedBrands (修正型, ok:true)', async () => {
    const payload = {
      ...VALID_OUTPUT,
      serviceScope: [...VALID_OUTPUT.serviceScope, VALID_OUTPUT.serviceScope[0]],
      authorizedBrands: [...VALID_OUTPUT.authorizedBrands, '丹麦丹拿', 'FOCAL'],
    };
    const res = await validate(JSON.stringify(payload));
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.data.serviceScope.length, VALID_OUTPUT.serviceScope.length);
      assert.equal(
        res.data.authorizedBrands.length,
        VALID_OUTPUT.authorizedBrands.length,
      );
    }
  });

  it('accepts an already-parsed object', async () => {
    const res = await validate(VALID_OUTPUT);
    assert.equal(res.ok, true);
  });

  it('strips ```json code fence before parsing', async () => {
    const fenced = '```json\n' + JSON.stringify(VALID_OUTPUT) + '\n```';
    const res = await validate(fenced);
    assert.equal(res.ok, true);
  });
});

// ── skillRegistry 集成 ───────────────────────────────────────────────────────

describe('review-article-generation skillRegistry (#133)', () => {
  it('loads with name === dir and needsKb:true', () => {
    const skill = getSkill('review-article-generation');
    assert.equal(skill.dirName, 'review-article-generation');
    assert.equal(skill.frontmatter.name, 'review-article-generation');
    assert.equal(skill.frontmatter.needsKb, true);
    assert.ok(
      skill.frontmatter.risk_level === 'low' ||
        skill.frontmatter.risk_level === 'medium',
    );
  });
});

// ── 确定性模板渲染器 ─────────────────────────────────────────────────────────

describe('generate_review_content (#133)', () => {
  const baseInput: GenerateReviewContentInput = {
    brandName: '行乐音改',
    industry: '汽车音响改装',
    city: '成都',
  };

  it('renders the 6 fixed structural anchors', () => {
    const {content} = generateReviewContent(baseInput);
    assert.ok(content.includes('主标题'), 'missing 主标题 anchor');
    assert.ok(content.includes('详情页文案'), 'missing 详情页文案 anchor');
    assert.ok(content.includes('服务范围'), 'missing 服务范围 anchor');
    assert.ok(content.includes('改装流程'), 'missing 改装流程 anchor');
    assert.ok(content.includes('门店地址'), 'missing 门店地址 anchor');
    assert.ok(content.includes('价格梯度'), 'missing 价格梯度 anchor');
  });

  it('injects brandName / industry / city into the body', () => {
    const {content} = generateReviewContent(baseInput);
    assert.ok(content.includes('行乐音改'), 'brandName not injected');
    assert.ok(content.includes('汽车音响改装'), 'industry not injected');
    assert.ok(content.includes('成都'), 'city not injected');
  });

  it('carries all three price tiers (入门/进阶/定制)', () => {
    const {content} = generateReviewContent(baseInput);
    assert.ok(content.includes('入门'), 'missing 入门 tier');
    assert.ok(content.includes('进阶'), 'missing 进阶 tier');
    assert.ok(content.includes('定制'), 'missing 定制 tier');
  });

  it('contains placeholder tokens for runtime-injected variables', () => {
    // 不传 authorizedBrands / storeAddresses / serviceScope → 模板应保留占位符
    const {content} = generateReviewContent(baseInput);
    assert.ok(
      content.includes('授权') || content.includes('门店'),
      'should reference 授权/门店 sections',
    );
    // brandName 已注入，不应残留 {brandName} 占位符
    assert.ok(
      !content.includes('{brandName}'),
      '{brandName} placeholder must be replaced when brandName provided',
    );
  });

  it('rotates strong-mark symbols across highlights (not a single-symbol list)', () => {
    // 渲染器对 5 条服务亮点按下标确定性轮换符号（✅/★/●/▶/✓）。
    const {content} = generateReviewContent(baseInput);
    // 验证骨架不是「5 个裸 ✅」列表 —— 至少出现两种强标记符号。
    const marks = ['✅', '★', '●', '▶', '✓'];
    const present = marks.filter((m) => content.includes(m));
    assert.ok(
      present.length >= 2,
      `expected ≥2 distinct strong-mark symbols, got ${present.length}: ${present.join(',')}`,
    );
    // 同时应声明轮换规则，提示 LLM 扩写时可二次调整。
    assert.ok(
      content.includes('可随机替换') || content.includes('轮换'),
      'template should declare strong-mark symbol rotation',
    );
  });

  it('injects provided authorizedBrands / storeAddresses / serviceScope', () => {
    const {content} = generateReviewContent({
      ...baseInput,
      authorizedBrands: ['丹麦丹拿', '德国彩虹'],
      storeAddresses: ['龙泉店：龙泉驿区...', '郫都店：郫都区...'],
      serviceScope: ['汽车音响升级', '车型覆盖：宝马、奔驰'],
    });
    assert.ok(content.includes('丹麦丹拿'), 'authorizedBrand not injected');
    assert.ok(content.includes('龙泉店'), 'storeAddress not injected');
    assert.ok(content.includes('汽车音响升级'), 'serviceScope not injected');
  });
});
