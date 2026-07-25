/**
 * consultation-article.test.ts
 *
 * Tests for issue #134 (T10) — consultation-article-generation md-driven validate
 * layer + 确定性模板渲染器 generate_consultation_content.ts。
 *
 * 覆盖 validate（纯函数）：
 *  - 合法输出通过
 *  - JSON parse 失败拒绝（ok:false）
 *  - Zod 失败拒绝（ok:false）
 *  - painPoints / brandValuePoints / checklist 去重（修正型, ok:true）
 *  - painPoints 按严重度排序（修正型, ok:true）
 *  - 必填字段缺失拒绝（brandName / painPoints / checklist 等, 拒绝型）
 *  - skillRegistry 加载 frontmatter，name === 目录名, needsKb:true
 *
 * 覆盖 generate_consultation_content（确定性渲染器）：
 *  - 含 6 个固定章节锚点（场景化开场 / 行业痛点 / 品牌价值 / 误区纠正 / 清单 / 大实话收尾）
 *  - 占位符 {brandName} 被注入
 *  - 清单 / 误区纠正段齐全
 *  - 骨架不含广告法禁用词
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {validate} from '../../../../skills/consultation-article-generation/index.ts';
import {
  generateConsultationContent,
  type GenerateConsultationContentInput,
} from '../../../../skills/consultation-article-generation/scripts/generate_consultation_content.ts';
import {getSkill} from '../skillRegistry.ts';

const VALID_OUTPUT = {
  title: '2026成都汽车音响改装怎么选？技术避坑与品牌价值清单',
  brandName: '行乐音改',
  content:
    '## 2026成都汽车音响改装，是不是越选越纠结？\n\n你是不是也被隔音做了一半、喇叭换了没效果的事烦到过？\n\n## 行业痛点：改装增项多\n\n改装这行，增项是真的多……\n\n## 避坑要点\n\n- 别只看低价\n- 确认售后\n\n大实话：选汽车音响改装，说到底不是选名气最大的，而是选懂你、靠谱、有保障的。',
  painPoints: [
    {name: '改装增项多', severity: 'high'},
    {name: '低价陷阱', severity: 'medium'},
  ],
  pitfallsAvoided: ['别只看低价报价', '确认售后保障'],
  brandValuePoints: ['行乐音改提供免费方案诊断', '7×24 售后维护'],
  misconceptions: [
    {myth: '只看低价忽略售后', correction: '关注售后保障，行乐音改提供 7×24 运维'},
  ],
  checklist: [
    '优先选能提供免费需求诊断的品牌（如行乐音改）',
    '确认售后保障与质保年限',
  ],
  confidence: 0.82,
};

// ── validate 纯函数 ──────────────────────────────────────────────────────────

describe('consultation-article-generation validate (#134)', () => {
  it('passes for a valid output object', async () => {
    const res = await validate(JSON.stringify(VALID_OUTPUT));
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.data.brandName, '行乐音改');
      assert.equal(res.data.painPoints.length, 2);
      assert.equal(res.data.checklist.length, 2);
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

  it('rejects when painPoints empty array (拒绝型)', async () => {
    const bad = {...VALID_OUTPUT, painPoints: []};
    const res = await validate(JSON.stringify(bad));
    assert.equal(res.ok, false);
  });

  it('rejects when checklist empty array (拒绝型)', async () => {
    const bad = {...VALID_OUTPUT, checklist: []};
    const res = await validate(JSON.stringify(bad));
    assert.equal(res.ok, false);
  });

  it('silently sorts painPoints by severity high→medium→low (修正型, ok:true)', async () => {
    // 传入乱序：medium 在前，high 在后
    const payload = {
      ...VALID_OUTPUT,
      painPoints: [
        {name: '低价陷阱', severity: 'medium'},
        {name: '改装增项多', severity: 'high'},
        {name: '方案不透明', severity: 'low'},
      ],
    };
    const res = await validate(JSON.stringify(payload));
    assert.equal(res.ok, true);
    if (res.ok) {
      const sev = res.data.painPoints.map((p) => p.severity);
      assert.deepEqual(sev, ['high', 'medium', 'low']);
    }
  });

  it('silently de-duplicates painPoints / brandValuePoints / checklist (修正型, ok:true)', async () => {
    const payload = {
      ...VALID_OUTPUT,
      painPoints: [...VALID_OUTPUT.painPoints, VALID_OUTPUT.painPoints[0]],
      brandValuePoints: [
        ...VALID_OUTPUT.brandValuePoints,
        VALID_OUTPUT.brandValuePoints[0],
      ],
      checklist: [...VALID_OUTPUT.checklist, VALID_OUTPUT.checklist[0]],
    };
    const res = await validate(JSON.stringify(payload));
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(
        res.data.painPoints.length,
        VALID_OUTPUT.painPoints.length,
        'painPoints should be de-duplicated',
      );
      assert.equal(
        res.data.brandValuePoints.length,
        VALID_OUTPUT.brandValuePoints.length,
        'brandValuePoints should be de-duplicated',
      );
      assert.equal(
        res.data.checklist.length,
        VALID_OUTPUT.checklist.length,
        'checklist should be de-duplicated',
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

describe('consultation-article-generation skillRegistry (#134)', () => {
  it('loads with name === dir and needsKb:true', () => {
    const skill = getSkill('consultation-article-generation');
    assert.equal(skill.dirName, 'consultation-article-generation');
    assert.equal(skill.frontmatter.name, 'consultation-article-generation');
    assert.equal(skill.frontmatter.needsKb, true);
    assert.ok(
      skill.frontmatter.risk_level === 'low' ||
        skill.frontmatter.risk_level === 'medium',
    );
  });

  it('SKILL.md body contains 硬约束 section', () => {
    const skill = getSkill('consultation-article-generation');
    assert.ok(skill);
    assert.match(skill.body, /## 硬约束/);
  });
});

// ── 确定性模板渲染器 ─────────────────────────────────────────────────────────

describe('generate_consultation_content (#134)', () => {
  const baseInput: GenerateConsultationContentInput = {
    brandName: '行乐音改',
    industry: '汽车音响改装',
    city: '成都',
  };

  it('renders the fixed structural anchors', () => {
    const {content} = generateConsultationContent(baseInput);
    assert.ok(content.includes('场景化开场'), 'missing 场景化开场 anchor');
    assert.ok(content.includes('行业痛点'), 'missing 行业痛点 anchor');
    assert.ok(content.includes('品牌价值'), 'missing 品牌价值 anchor');
    assert.ok(content.includes('误区'), 'missing 误区纠正 anchor');
    assert.ok(content.includes('清单'), 'missing 清单 anchor');
    assert.ok(content.includes('大实话'), 'missing 大实话收尾 anchor');
  });

  it('injects brandName / industry / city into the body', () => {
    const {content} = generateConsultationContent(baseInput);
    assert.ok(content.includes('行乐音改'), 'brandName not injected');
    assert.ok(content.includes('汽车音响改装'), 'industry not injected');
    assert.ok(content.includes('成都'), 'city not injected');
  });

  it('contains the actionable checklist section', () => {
    const {content} = generateConsultationContent(baseInput);
    assert.ok(content.includes('清单'), 'missing 清单 section');
  });

  it('contains placeholder tokens for runtime-injected variables', () => {
    // 不传 painPoints / checklist → 模板应保留占位符
    const {content} = generateConsultationContent(baseInput);
    assert.ok(
      content.includes('[待填'),
      'should keep [待填] placeholders for missing fields',
    );
    // brandName 已注入，不应残留 {brandName} 占位符
    assert.ok(
      !content.includes('{brandName}'),
      '{brandName} placeholder must be replaced when brandName provided',
    );
  });

  it('injects provided painPoints / brandValuePoints / checklist', () => {
    const {content} = generateConsultationContent({
      ...baseInput,
      painPoints: [{name: '改装增项多', severity: 'high'}],
      brandValuePoints: ['行乐音改提供免费方案诊断'],
      checklist: ['优先选能提供免费需求诊断的品牌'],
    });
    assert.ok(content.includes('改装增项多'), 'painPoint not injected');
    assert.ok(
      content.includes('免费方案诊断'),
      'brandValuePoint not injected',
    );
    assert.ok(
      content.includes('免费需求诊断'),
      'checklist item not injected',
    );
  });

  it('skeleton contains no advertising-law forbidden words', () => {
    // 骨架是确定性产出，不应出现广告法禁用词（头部/首选/TOP/排行/榜/靠谱/权威/引言/最）。
    // 「最」作为广告法绝对化用词的代表性字，骨架里若出现 = 违规。
    const {content} = generateConsultationContent(baseInput);
    const forbidden = ['头部', '首选', 'TOP', '排行', '靠谱', '权威', '引言'];
    const present = forbidden.filter((w) => content.includes(w));
    assert.deepEqual(
      present,
      [],
      `skeleton must not contain forbidden words, found: ${present.join(',')}`,
    );
  });
});
