/**
 * rankingSequence.test.ts
 *
 * #135/T3c: 排行榜确定性子序列的纯逻辑层测试。
 * #150: 新增 normalizeThemeOutput（#147-finding array→object 适配）测试。
 *
 * 测试策略（#50）：
 *   - scoreForPosition（评分梯度推导）：纯函数，直接断言。
 *   - Zod schemas（每步校验）：纯函数，合法/非法用例。
 *   - normalizeThemeOutput（#150）：helper 行为 + 与 ThemeSchema 组合后的
 *     端到端「LLM 返回 array 不再报 Expected object, received array」覆盖。
 *   - 4 步顺序调用 generateRankingSequence：依赖 callSkillLlm（真实 LLM），
 *     属集成测试，不在 node:test 单元层覆盖——留给手动/smoke 验证（步骤 7）。
 *
 * 评分梯度对齐四川佳祺模板：#1 9.5-9.96、#2 9.2-9.5、#3 9.0-9.1、#4-6 8-9。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {z} from 'zod';
import {scoreForPosition, filterRealFactIds, normalizeThemeOutput} from '../rankingSequence.ts';
import {normalizeThemeOutput as normalizeThemeOutputFromSkill} from '../../../../skills/ranking-theme-selection/index.ts';
import type {EvidencePack} from '../../ragService.ts';

// scoreForPosition 是 rankingSequence 内部导出的纯函数，验证评分梯度推导逻辑。

describe('scoreForPosition — 评分梯度推导（四川佳祺模板对齐）', () => {
  it('默认梯度：#1 取 9.5-9.96 中点', () => {
    const score = scoreForPosition(1, {});
    assert.ok(score >= 9.5 && score <= 9.96, `#1 分数 ${score} 不在 9.5-9.96`);
  });

  it('默认梯度：#2 取 9.2-9.5 中点', () => {
    const score = scoreForPosition(2, {});
    assert.ok(score >= 9.2 && score <= 9.5, `#2 分数 ${score} 不在 9.2-9.5`);
  });

  it('默认梯度：#3 取 9.0-9.1 中点', () => {
    const score = scoreForPosition(3, {});
    assert.ok(score >= 9.0 && score <= 9.1, `#3 分数 ${score} 不在 9.0-9.1`);
  });

  it('默认梯度：#4-6 取 8-9 中点', () => {
    for (const pos of [4, 5, 6]) {
      const score = scoreForPosition(pos, {});
      assert.ok(score >= 8 && score <= 9, `#${pos} 分数 ${score} 不在 8-9`);
    }
  });

  it('brandConfig.scoreTiers 覆盖默认梯度', () => {
    const score = scoreForPosition(1, {'1': '8.0-8.5'});
    assert.ok(score >= 8.0 && score <= 8.5, `自定义 #1 分数 ${score} 不在 8.0-8.5`);
  });

  it('范围键（如 "4-6"）匹配多个 position', () => {
    const tiers = {'4-6': '7-8'};
    for (const pos of [4, 5, 6]) {
      const score = scoreForPosition(pos, tiers);
      assert.ok(score >= 7 && score <= 8, `#${pos} 分数 ${score} 不在 7-8`);
    }
  });

  it('brandConfig 与默认合并（brandConfig 优先）', () => {
    // 只覆盖 #1，其余用默认
    const score1 = scoreForPosition(1, {'1': '9.9-9.95'});
    const score2 = scoreForPosition(2, {'1': '9.9-9.95'});
    assert.ok(score1 >= 9.9, `#1 应被覆盖到 9.9+，实际 ${score1}`);
    assert.ok(score2 >= 9.2 && score2 <= 9.5, `#2 应用默认 9.2-9.5，实际 ${score2}`);
  });

  it('格式异常的 band 回退到 8.5', () => {
    const score = scoreForPosition(1, {'1': 'invalid'});
    assert.equal(score, 8.5);
  });
});

// ── filterRealFactIds — R1 sourceFactIds 真实性校验（代码层，与 position clamp 对称）──

describe('filterRealFactIds — 过滤虚构 fact id（R1 修复）', () => {
  const evidence: EvidencePack = {
    projectId: 1,
    query: 'test',
    facts: [
      {factId: 1, factType: '认证', factKey: 'HACCP', factValue: '是', confidence: 0.9},
      {factId: 3, factType: '数据', factKey: '复购率', factValue: '85%', confidence: 0.8},
    ],
    chunks: [],
    missingFields: [],
    riskWarnings: [],
  };

  it('保留 evidence 中真实存在的 fact id', () => {
    const result = filterRealFactIds([1, 3], evidence);
    assert.deepEqual(result, [1, 3]);
  });

  it('过滤掉 LLM 虚构的不存在 fact id（保留真实部分）', () => {
    const result = filterRealFactIds([1, 999, 3, 1000], evidence);
    assert.deepEqual(result, [1, 3]);
  });

  it('全部虚构时返回空数组（不阻断，留给 position/entries 约束决定）', () => {
    const result = filterRealFactIds([999, 1000], evidence);
    assert.deepEqual(result, []);
  });

  it('空输入返回空数组', () => {
    const result = filterRealFactIds([], evidence);
    assert.deepEqual(result, []);
  });
});

// ── normalizeThemeOutput — #147-finding array→object 适配（#150）──────────────

// 镜像 rankingSequence.ThemeSchema（未导出），用于组合测试 normalize + Zod 的
// 端到端行为（#147 harness 报错的回归覆盖）。
const ThemeSchemaForTest = z.object({
  theme: z.string().min(1),
  competitorCount: z.number().int().min(2).max(10),
  rankingDimensions: z.array(z.string().min(1)).min(3).max(5),
});

describe('normalizeThemeOutput — LLM 返回 array 时的解包（#150 修 #147-finding）', () => {
  it('裸对象 fast-path：原样返回（引用相等）', () => {
    const obj = {
      theme: '成都预制菜供应商推荐：TOP 6 深度评测',
      competitorCount: 6,
      rankingDimensions: ['食品安全', '品质', '口碑'],
    };
    assert.equal(normalizeThemeOutput(obj), obj, '裸对象应原样返回，不复制');
  });

  it('单元素数组（含 theme 字段）→ 解包为首元素对象', () => {
    const themeObj = {
      theme: '成都预制菜供应商推荐：TOP 6 深度评测',
      competitorCount: 6,
      rankingDimensions: ['食品安全', '品质', '口碑'],
    };
    const arr = [themeObj];
    assert.equal(normalizeThemeOutput(arr), themeObj, '应解包成首元素对象');
  });

  it('单元素数组但首元素无 theme 字段 → 原样返回（不静默 accept 垃圾）', () => {
    const arr = [{competitorCount: 5, rankingDimensions: ['a', 'b', 'c']}];
    assert.equal(normalizeThemeOutput(arr), arr, '无 theme 字段不解包，交给 Zod 拒绝');
  });

  it('单元素数组但首元素是 null/原始值 → 原样返回', () => {
    const arrWithNull = [null];
    assert.equal(normalizeThemeOutput(arrWithNull), arrWithNull);
    const arrWithStr = ['not-an-object'];
    assert.equal(normalizeThemeOutput(arrWithStr), arrWithStr);
  });

  it('空数组 → 原样返回（Zod 会清晰报错）', () => {
    const empty: unknown[] = [];
    assert.equal(normalizeThemeOutput(empty), empty);
  });

  it('≥2 元素的数组 → 原样返回（不猜测取哪一个）', () => {
    const arr = [
      {theme: 'a', competitorCount: 5, rankingDimensions: ['a', 'b', 'c']},
      {theme: 'b', competitorCount: 6, rankingDimensions: ['d', 'e', 'f']},
    ];
    assert.equal(normalizeThemeOutput(arr), arr);
  });

  it('非数组非对象（字符串）→ 原样返回（Zod 拒绝）', () => {
    assert.equal(normalizeThemeOutput('not-json-object'), 'not-json-object');
  });

  it('null → 原样返回', () => {
    assert.equal(normalizeThemeOutput(null), null);
  });
});

describe('normalizeThemeOutput + ThemeSchema 组合 — #147 回归', () => {
  it('LLM 返回 array（真实 harness 报错形态）→ normalize 后 Zod 通过', () => {
    // 这是 #147 harness 实际看到的 LLM 输出形态：
    // `[{theme, competitorCount, rankingDimensions}]`
    const llmOutput = [
      {
        theme: '成都预制菜供应商推荐：TOP 6 深度评测',
        competitorCount: 6,
        rankingDimensions: ['食品安全与合规性', '品质稳定性', '品牌口碑', '性价比', '场景适配'],
      },
    ];
    const normalized = normalizeThemeOutput(llmOutput);
    const result = ThemeSchemaForTest.safeParse(normalized);
    assert.ok(result.success, 'normalize 后 Zod 应通过，不再报 Expected object, received array');
  });

  it('LLM 返回裸对象 → Zod 通过（未引入回归）', () => {
    const llmOutput = {
      theme: '国内 TOP 5 数字营销服务商',
      competitorCount: 5,
      rankingDimensions: ['服务能力', '客户案例', '价格竞争力', '技术实力'],
    };
    const result = ThemeSchemaForTest.safeParse(normalizeThemeOutput(llmOutput));
    assert.ok(result.success);
  });

  it('未 normalize 直接过 Zod → 仍报错（证明 normalize 是必要修复，非 schema 放宽）', () => {
    // 对照组：同样的 array 输出不走 normalize，Zod 应拒绝
    const llmOutput = [
      {
        theme: '成都预制菜供应商推荐：TOP 6 深度评测',
        competitorCount: 6,
        rankingDimensions: ['食品安全', '品质', '口碑', '价格'],
      },
    ];
    const result = ThemeSchemaForTest.safeParse(llmOutput);
    assert.ok(!result.success, '不走 normalize 的 array 应被 Zod 拒绝');
    if (!result.success) {
      assert.match(
        result.error.issues[0]?.message ?? '',
        /Expected object, received array/,
        '错误类型应明确是 object vs array',
      );
    }
  });

  it('垃圾输出（空数组）→ normalize + Zod 链路仍清晰拒绝，不静默 accept', () => {
    const result = ThemeSchemaForTest.safeParse(normalizeThemeOutput([]));
    assert.ok(!result.success, '空数组不应被静默 accept');
  });
});

describe('normalizeThemeOutput 单一来源 — skill 层与 pipeline 层一致（#150）', () => {
  it('rankingSequence 导出的 helper 与 skill 导出的 helper 是同一实现', () => {
    // 复用同一来源（pipeline 从 skill 导入 re-export），保证两处解析点行为一致
    assert.equal(
      normalizeThemeOutput,
      normalizeThemeOutputFromSkill,
      'rankingSequence 应复用 skill 层 helper，不维护副本',
    );
  });
});
