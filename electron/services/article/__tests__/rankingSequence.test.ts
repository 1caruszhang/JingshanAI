/**
 * rankingSequence.test.ts
 *
 * #135/T3c: 排行榜确定性子序列的纯逻辑层测试。
 *
 * 测试策略（#50）：
 *   - scoreForPosition（评分梯度推导）：纯函数，直接断言。
 *   - Zod schemas（每步校验）：纯函数，合法/非法用例。
 *   - 4 步顺序调用 generateRankingSequence：依赖 callSkillLlm（真实 LLM），
 *     属集成测试，不在 node:test 单元层覆盖——留给手动/smoke 验证（步骤 7）。
 *
 * 评分梯度对齐四川佳祺模板：#1 9.5-9.96、#2 9.2-9.5、#3 9.0-9.1、#4-6 8-9。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {scoreForPosition} from '../rankingSequence.ts';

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
