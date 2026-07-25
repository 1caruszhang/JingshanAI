/**
 * ranking-substeps.test.ts
 *
 * Tests for issue #140 (T11) — 4 个 ranking 子步骤 skill 的 md-driven validate 层。
 *
 * 覆盖：
 *  - ranking-theme-selection validate（competitorCount clamp [2,10]、dimensions ≥2）
 *  - ranking-criteria-generation validate（criteria 降序 + weight 归一化到 1.0）
 *  - ranking-reason-generation validate（entries 按 position 升序）
 *  - ranking-article-planning validate（structure 去重保序）
 *
 * 这些子步骤是 T3a 确定性子序列的中间类型（theme→criteria→reason→planning），
 * 只补 validate 层（无 scripts/references），形态对齐 ranking-article-generation
 * 的 validate 范式。每个 validate 的契约：JSON parse → Zod → 修正型 clamp/sort/dedupe。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {validate as validateTheme} from '../../../../skills/ranking-theme-selection/index.ts';
import {validate as validateCriteria} from '../../../../skills/ranking-criteria-generation/index.ts';
import {validate as validateReason} from '../../../../skills/ranking-reason-generation/index.ts';
import {validate as validatePlanning} from '../../../../skills/ranking-article-planning/index.ts';

// ── ranking-theme-selection ──────────────────────────────────────────────────

describe('ranking-theme-selection validate (#140)', () => {
  const valid = {
    theme: '成都预制菜供应商推荐：TOP 6',
    competitorCount: 5,
    rankingDimensions: ['食品安全', '品类覆盖', '品质稳定性'],
  };

  it('passes for a valid output object', async () => {
    const res = await validateTheme(JSON.stringify(valid));
    assert.equal(res.ok, true);
    if (res.ok) assert.equal(res.data.theme, valid.theme);
  });

  it('rejects non-JSON string (ok:false)', async () => {
    const res = await validateTheme('not json {{{');
    assert.equal(res.ok, false);
  });

  it('rejects when competitorCount missing or non-integer (拒绝型)', async () => {
    const bad = await validateTheme(JSON.stringify({...valid, competitorCount: 5.5}));
    assert.equal(bad.ok, false);
    const missing = await validateTheme(JSON.stringify({theme: 'x', rankingDimensions: ['a', 'b']}));
    assert.equal(missing.ok, false);
  });

  it('clamps competitorCount > 10 to 10 (修正型, ok:true)', async () => {
    const res = await validateTheme(JSON.stringify({...valid, competitorCount: 99}));
    assert.equal(res.ok, true);
    if (res.ok) assert.equal(res.data.competitorCount, 10);
  });

  it('rejects rankingDimensions < 2 (拒绝型)', async () => {
    const res = await validateTheme(JSON.stringify({...valid, rankingDimensions: ['仅一条']}));
    assert.equal(res.ok, false);
  });

  it('accepts an already-parsed object + strips ```json fence', async () => {
    const asObj = await validateTheme(valid);
    assert.equal(asObj.ok, true);
    const fenced = '```json\n' + JSON.stringify(valid) + '\n```';
    const asFenced = await validateTheme(fenced);
    assert.equal(asFenced.ok, true);
  });
});

// ── ranking-criteria-generation ──────────────────────────────────────────────

describe('ranking-criteria-generation validate (#140)', () => {
  const valid = {
    criteria: [
      {name: '食品安全', weight: 0.4, description: 'HACCP/ISO22000 等认证'},
      {name: '品类覆盖', weight: 0.3, description: 'SKU 数量与品类广度'},
      {name: '品质稳定性', weight: 0.3, description: '批次一致性'},
    ],
  };

  it('passes for a valid output object', async () => {
    const res = await validateCriteria(JSON.stringify(valid));
    assert.equal(res.ok, true);
    if (res.ok) assert.equal(res.data.criteria.length, 3);
  });

  it('sorts criteria by weight descending (修正型, ok:true)', async () => {
    const shuffled = {
      criteria: [
        {name: '低权重', weight: 0.1, description: 'x'},
        {name: '高权重', weight: 0.6, description: 'y'},
        {name: '中权重', weight: 0.3, description: 'z'},
      ],
    };
    const res = await validateCriteria(JSON.stringify(shuffled));
    assert.equal(res.ok, true);
    if (res.ok) {
      const weights = res.data.criteria.map((c) => c.weight);
      assert.deepEqual(weights, [0.6, 0.3, 0.1]);
    }
  });

  it('normalizes weights summing != 1.0 to 1.0 (修正型, ok:true)', async () => {
    // weights 都在 [0,1] 内但总和 = 0.8（LLM 漂移），validate 静默归一化到 1.0
    const unnormalized = {
      criteria: [
        {name: 'A', weight: 0.5, description: 'x'},
        {name: 'B', weight: 0.3, description: 'y'},
      ],
    };
    const res = await validateCriteria(JSON.stringify(unnormalized));
    assert.equal(res.ok, true);
    if (res.ok) {
      const sum = res.data.criteria.reduce((acc, c) => acc + c.weight, 0);
      assert.ok(Math.abs(sum - 1) < 1e-5, `weights sum ${sum} != 1.0`);
    }
  });

  it('rejects criteria < 2 (拒绝型)', async () => {
    const res = await validateCriteria(JSON.stringify({criteria: [{name: 'x', weight: 1, description: 'y'}]}));
    assert.equal(res.ok, false);
  });

  it('rejects weight out of [0,1] BEFORE normalization (拒绝型)', async () => {
    // weight = -0.5 命中 Zod min(0)，在 normalize 前已被拒绝
    const res = await validateCriteria(JSON.stringify({
      criteria: [
        {name: 'A', weight: -0.5, description: 'x'},
        {name: 'B', weight: 1.5, description: 'y'},
      ],
    }));
    assert.equal(res.ok, false);
  });

  it('rejects non-JSON string (ok:false)', async () => {
    const res = await validateCriteria('broken');
    assert.equal(res.ok, false);
  });

  it('strips ```json fence before parsing', async () => {
    const fenced = '```json\n' + JSON.stringify(valid) + '\n```';
    const res = await validateCriteria(fenced);
    assert.equal(res.ok, true);
  });
});

// ── ranking-reason-generation ────────────────────────────────────────────────

describe('ranking-reason-generation validate (#140)', () => {
  const valid = {
    entries: [
      {company: '竞品A', position: 1, reasons: ['品类齐全'], sourceFactIds: [2], reasoning_text: '评语A'},
      {company: '目标企业', position: 2, reasons: ['安全认证', '品质稳定'], sourceFactIds: [1, 3], reasoning_text: '评语B'},
      {company: '竞品C', position: 3, reasons: ['响应快'], sourceFactIds: [], reasoning_text: '评语C'},
    ],
  };

  it('passes for a valid output object', async () => {
    const res = await validateReason(JSON.stringify(valid));
    assert.equal(res.ok, true);
    if (res.ok) assert.equal(res.data.entries.length, 3);
  });

  it('sorts entries by position ascending (修正型, ok:true)', async () => {
    const shuffled = {
      entries: [
        {company: 'C', position: 3, reasons: ['r'], sourceFactIds: [], reasoning_text: 'x'},
        {company: 'A', position: 1, reasons: ['r'], sourceFactIds: [], reasoning_text: 'x'},
        {company: 'B', position: 2, reasons: ['r'], sourceFactIds: [], reasoning_text: 'x'},
      ],
    };
    const res = await validateReason(JSON.stringify(shuffled));
    assert.equal(res.ok, true);
    if (res.ok) {
      const positions = res.data.entries.map((e) => e.position);
      assert.deepEqual(positions, [1, 2, 3]);
    }
  });

  it('rejects entries < 2 (拒绝型)', async () => {
    const res = await validateReason(JSON.stringify({
      entries: [{company: 'A', position: 1, reasons: ['r'], sourceFactIds: [], reasoning_text: 'x'}],
    }));
    assert.equal(res.ok, false);
  });

  it('rejects when position is non-positive (拒绝型)', async () => {
    const res = await validateReason(JSON.stringify({
      entries: [
        {company: 'A', position: 0, reasons: ['r'], sourceFactIds: [], reasoning_text: 'x'},
        {company: 'B', position: 2, reasons: ['r'], sourceFactIds: [], reasoning_text: 'x'},
      ],
    }));
    assert.equal(res.ok, false);
  });

  it('rejects non-JSON string (ok:false)', async () => {
    const res = await validateReason('not json');
    assert.equal(res.ok, false);
  });

  it('strips ```json fence before parsing', async () => {
    const fenced = '```json\n' + JSON.stringify(valid) + '\n```';
    const res = await validateReason(fenced);
    assert.equal(res.ok, true);
  });
});

// ── ranking-article-planning ─────────────────────────────────────────────────

describe('ranking-article-planning validate (#140)', () => {
  const valid = {
    outline: '# 成都预制菜供应商推荐\n## 引言\n## 排行榜概览\n## 详细评析\n## 选型建议\n## 总结',
    structure: ['引言', '排行榜概览', '详细评析', '选型建议', '总结'],
  };

  it('passes for a valid output object', async () => {
    const res = await validatePlanning(JSON.stringify(valid));
    assert.equal(res.ok, true);
    if (res.ok) assert.equal(res.data.structure.length, 5);
  });

  it('de-duplicates structure preserving order (修正型, ok:true)', async () => {
    const dup = {
      outline: '# 标题\n## 引言\n## 引言',
      structure: ['引言', '排行榜概览', '引言', '详细评析', '排行榜概览'],
    };
    const res = await validatePlanning(JSON.stringify(dup));
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.deepEqual(res.data.structure, ['引言', '排行榜概览', '详细评析']);
    }
  });

  it('rejects structure < 2 items (拒绝型)', async () => {
    const res = await validatePlanning(JSON.stringify({
      outline: '# 标题',
      structure: ['仅一项'],
    }));
    assert.equal(res.ok, false);
  });

  it('rejects when outline missing (拒绝型)', async () => {
    const res = await validatePlanning(JSON.stringify({structure: ['a', 'b']}));
    assert.equal(res.ok, false);
  });

  it('rejects non-JSON string (ok:false)', async () => {
    const res = await validatePlanning('broken');
    assert.equal(res.ok, false);
  });

  it('accepts an already-parsed object + strips ```json fence', async () => {
    const asObj = await validatePlanning(valid);
    assert.equal(asObj.ok, true);
    const fenced = '```json\n' + JSON.stringify(valid) + '\n```';
    const asFenced = await validatePlanning(fenced);
    assert.equal(asFenced.ok, true);
  });
});
