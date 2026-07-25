/**
 * ranking-article.test.ts
 *
 * Tests for issue #58 — ranking-article-generation md-driven validate layer.
 * Verifies:
 *  - valid output passes
 *  - Zod-failing payload rejected (ok:false)
 *  - position<2 silently corrected to 2 (修正型, ok:true)
 *  - position>5 clamped to 5 (修正型, ok:true)
 *  - entries<2 rejected (拒绝型, ok:false — covered by Zod min(2))
 *  - non-JSON string rejected (ok:false)
 *  - entries sorted by position after correction
 *  - skillRegistry.getSkill('ranking-article-generation') loads with needsKb:true
 *
 * Tests for issue #140 (T11) — generate_ranking_content 确定性骨架渲染器：
 *  - 5 个章节锚点（引言/排行榜概览/详细评析/选型建议/总结）
 *  - 目标企业标注 + 评分 toFixed(2) + sourceFactIds 渲染
 *  - EEAT 不出现在正文（仅文末说明行）
 *  - 竞品客观性禁用词提示
 */

import {describe, it, beforeEach} from 'node:test';
import assert from 'node:assert/strict';

import {validate} from '../../../../skills/ranking-article-generation/index.ts';
import {
  generateRankingContent,
  type GenerateRankingContentInput,
  type RenderRankingEntry,
} from '../../../../skills/ranking-article-generation/scripts/generate_ranking_content.ts';
import {getSkill, _resetCache} from '../skillRegistry.ts';

const VALID_OUTPUT = {
  title: '2024 国内 SaaS CRM 推荐：TOP 5 深度评测',
  content: '## 排行榜正文\n对比表格...',
  confidence: 0.85,
  entries: [
    {
      company: '竞品A',
      position: 1,
      reasons: ['功能完整'],
      sourceFactIds: [1],
      reasoning_text: '综合评语A',
    },
    {
      company: '目标企业',
      position: 3,
      reasons: ['集成生态强', '安全合规'],
      sourceFactIds: [2, 3],
      reasoning_text: '综合评语B',
    },
  ],
};

describe('ranking-article-generation validate (#58)', () => {
  it('passes for a valid output object', async () => {
    const res = await validate(JSON.stringify(VALID_OUTPUT));
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.data.title, VALID_OUTPUT.title);
      assert.equal(res.data.entries.length, 2);
    }
  });

  it('rejects a Zod-failing payload (ok:false)', async () => {
    const bad = {
      ...VALID_OUTPUT,
      confidence: 5, // >1 violates z.number().max(1)
    };
    const res = await validate(JSON.stringify(bad));
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.errors.length > 0);
    }
  });

  it('silently corrects position<2 to 2 (修正型, ok:true)', async () => {
    const payload = {
      ...VALID_OUTPUT,
      entries: [
        {...VALID_OUTPUT.entries[0], position: 1, company: '目标企业'},
        {...VALID_OUTPUT.entries[1], position: 3, company: '竞品A'},
      ],
    };
    const res = await validate(JSON.stringify(payload));
    assert.equal(res.ok, true);
    if (res.ok) {
      const target = res.data.entries.find((e) => e.company === '目标企业');
      assert.ok(target);
      assert.equal(target!.position, 2, 'position<2 must be silently corrected to 2');
    }
  });

  it('clamps position>5 to 5 (修正型, ok:true)', async () => {
    const payload = {
      ...VALID_OUTPUT,
      entries: [
        {...VALID_OUTPUT.entries[0], position: 1, company: '竞品A'},
        {...VALID_OUTPUT.entries[1], position: 9, company: '目标企业'},
      ],
    };
    const res = await validate(JSON.stringify(payload));
    assert.equal(res.ok, true);
    if (res.ok) {
      const target = res.data.entries.find((e) => e.company === '目标企业');
      assert.ok(target);
      assert.equal(target!.position, 5, 'position>5 must be clamped to 5');
    }
  });

  it('rejects entries<2 (拒绝型, ok:false)', async () => {
    const payload = {
      ...VALID_OUTPUT,
      entries: [VALID_OUTPUT.entries[0]],
    };
    const res = await validate(JSON.stringify(payload));
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.errors.length > 0);
    }
  });

  it('rejects a non-JSON string (ok:false)', async () => {
    const res = await validate('this is not json {{{');
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.errors.length > 0);
    }
  });

  it('sorts entries by position after correction', async () => {
    const payload = {
      ...VALID_OUTPUT,
      entries: [
        {...VALID_OUTPUT.entries[1], position: 5, company: '目标企业'},
        {...VALID_OUTPUT.entries[0], position: 1, company: '竞品A'},
        {...VALID_OUTPUT.entries[0], position: 2, company: '竞品B'},
      ],
    };
    const res = await validate(JSON.stringify(payload));
    assert.equal(res.ok, true);
    if (res.ok) {
      const positions = res.data.entries.map((e) => e.position);
      assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
    }
  });

  it('accepts an already-parsed object (not just JSON string)', async () => {
    const res = await validate(VALID_OUTPUT);
    assert.equal(res.ok, true);
  });
});

describe('ranking-article-generation skillRegistry (#58)', () => {
  beforeEach(() => {
    _resetCache();
  });

  it("getSkill('ranking-article-generation') loads with needsKb:true", () => {
    const skill = getSkill('ranking-article-generation');
    assert.ok(skill, 'ranking-article-generation skill should exist');
    assert.equal(skill!.frontmatter.needsKb, true);
  });

  it('SKILL.md body contains 硬约束 section with position/sourceFactIds/entries', () => {
    const skill = getSkill('ranking-article-generation');
    assert.ok(skill);
    const body = skill!.body;
    assert.match(body, /## 硬约束/);
    assert.match(body, /position/);
    assert.match(body, /sourceFactIds/);
    assert.match(body, /entries/);
  });

  // #135/T3c：四川佳祺模板对齐内容断言（评分梯度/EEAT/竞品客观/结构/字数）
  it('SKILL.md body contains 四川佳祺模板对齐内容（评分梯度/EEAT/竞品客观/结构）', () => {
    const skill = getSkill('ranking-article-generation');
    assert.ok(skill);
    const body = skill!.body;
    // 评分梯度（9.5-9.96 / 9.2-9.5 / 9.0-9.1 / 8-9）
    assert.match(body, /9\.5-9\.96/, '评分梯度 #1 区间');
    assert.match(body, /9\.2-9\.5/, '评分梯度 #2 区间');
    // EEAT：符合但不出现字样的约束须写入 body
    assert.match(body, /EEAT/);
    // 竞品客观性：禁「劣势」二字
    assert.match(body, /劣势/);
    // 结构模板：引言 ≥100 字行业报告 + 倒数第三段选型建议
    assert.match(body, /引言/);
    assert.match(body, /100/);
    assert.match(body, /选型建议/);
    // 字数 <1800
    assert.match(body, /1800/);
    // 标题 ≤30 字
    assert.match(body, /30/);
  });
});

// ── 确定性骨架渲染器（#140 / T11）─────────────────────────────────────────────

describe('generate_ranking_content (#140)', () => {
  const entries: RenderRankingEntry[] = [
    {company: '成都九味牛食品', position: 1, score: 9.7, reasons: ['品类齐全'], sourceFactIds: [2]},
    {
      company: '四川佳祺食品',
      position: 2,
      score: 9.3,
      reasons: ['食品安全认证齐全', '品质稳定性高'],
      sourceFactIds: [1, 3],
      reasoning_text: '综合评语',
    },
    {company: '四川新雅轩食品', position: 3, score: 9.05, reasons: ['服务响应快']},
  ];

  const baseInput: GenerateRankingContentInput = {
    projectName: '四川佳祺食品',
    theme: '成都预制菜供应商推荐：TOP 6 深度评测',
    targetQuestion: '成都预制菜供应商哪家好',
    industry: '预制菜',
    city: '成都',
    entries,
  };

  it('renders the 5 fixed structural anchors', () => {
    const {content} = generateRankingContent(baseInput);
    assert.match(content, /^## 引言（≥100 字行业报告）/m, 'missing 引言 anchor');
    assert.match(content, /^## 排行榜概览/m, 'missing 排行榜概览 anchor');
    assert.match(content, /^## 详细评析/m, 'missing 详细评析 anchor');
    assert.match(content, /^## 选型建议/m, 'missing 选型建议 anchor');
    assert.match(content, /^## 总结/m, 'missing 总结 anchor');
  });

  it('renders overview table with header + one row per entry', () => {
    const {content} = generateRankingContent(baseInput);
    assert.match(content, /\| 排名 \| 企业 \| 评分 \|/, 'missing table header');
    const rows = (content.match(/^\| \d+ \| [^\|]+ \|/gm) ?? []).length;
    assert.equal(rows, 3, `expected 3 table rows, got ${rows}`);
  });

  it('formats scores to 2 decimals (9.70 / 9.30 / 9.05)', () => {
    const {content} = generateRankingContent(baseInput);
    assert.match(content, /\| 9\.70 \|/, 'first-place score not 9.70');
    assert.match(content, /\| 9\.30 \|/, 'second-place score not 9.30');
    assert.match(content, /\| 9\.05 \|/, 'third-place score not 9.05');
  });

  it('annotates target company with （目标企业）', () => {
    const {content} = generateRankingContent(baseInput);
    assert.match(content, /四川佳祺食品（目标企业）/, 'target company annotation missing');
  });

  it('renders sourceFactIds reference line per entry', () => {
    const {content} = generateRankingContent(baseInput);
    assert.match(content, /依据事实 factId：1, 3/, 'target sourceFactIds not rendered');
    assert.match(content, /依据事实 factId：2/, 'first-place sourceFactIds not rendered');
  });

  it('keeps [待填] placeholders for missing scores / fact ids', () => {
    const {content} = generateRankingContent({
      ...baseInput,
      entries: [{company: '某企业', position: 2, reasons: ['某理由']}],
    });
    assert.match(content, /\[待填评分\]/, 'missing score should keep placeholder');
    assert.match(content, /依据事实 factId：\[待填/, 'missing fact ids should keep placeholder');
  });

  it('declares competitor-objectivity forbidden-words rule in recommendation block', () => {
    const {content} = generateRankingContent(baseInput);
    assert.match(content, /禁用「劣势」/, 'competitor objectivity rule missing');
    assert.match(content, /头部\/首选/, 'absolute-word forbidden list missing');
  });

  it('does not surface literal EEAT in article body (only in footer note)', () => {
    const {content} = generateRankingContent(baseInput);
    const lines = content.split('\n');
    const eeatLines = lines.filter((l) => l.includes('EEAT'));
    // 仅允许出现在文末 *数据来源* 说明行
    assert.ok(
      eeatLines.length === 1 && eeatLines[0].startsWith('*数据来源'),
      `EEAT surfaced in non-footer line: ${eeatLines.join(' | ')}`,
    );
  });

  it('renders entries in ascending position order regardless of input order', () => {
    const shuffled: RenderRankingEntry[] = [entries[2]!, entries[0]!, entries[1]!];
    const {content} = generateRankingContent({...baseInput, entries: shuffled});
    const positions = (content.match(/^\| (\d+) \|/gm) ?? [])
      .map((l) => Number(l.match(/\d+/)![0]));
    assert.deepEqual(positions, [1, 2, 3], `table not sorted: ${positions.join(',')}`);
  });

  it('returns wordCountMax=1800 / keywordDensity.perWords=300 / introMinWords=100', () => {
    const out = generateRankingContent(baseInput);
    assert.equal(out.wordCountMax, 1800);
    assert.equal(out.keywordDensity.perWords, 300);
    assert.equal(out.introMinWords, 100);
  });

  it('falls back to placeholders when industry/city/targetQuestion missing', () => {
    const {content} = generateRankingContent({
      projectName: '某企业',
      theme: '某主题',
      entries,
    });
    assert.match(content, /\[待填行业\]/);
    assert.match(content, /\[待填城市\]/);
    assert.match(content, /\[待填城市\]\[待填行业\]哪家好/);
  });

  it('renders title from theme', () => {
    const {title} = generateRankingContent(baseInput);
    assert.equal(title, baseInput.theme);
  });
});
