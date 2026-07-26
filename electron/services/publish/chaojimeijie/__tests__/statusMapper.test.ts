/**
 * statusMapper.test.ts — 超级媒介订单状态 → 内部 PublishStatus 映射（T7 / #130）。
 *
 * 测试策略：对齐 超级媒介api通用说明.md §附录:订单状态 的 12 态枚举，
 * 每态断言映射到 src/types/domain.ts 的 PublishStatus（pending/publishing/published/
 * failed/rejected）。映射决策逐条注明依据。
 *
 * Seams：
 *   - `mapOrderStatus(apiStatus: number): PublishStatus`
 *   - `isTerminalOrderStatus(apiStatus: number): boolean`（订单已到终态，停止轮询）
 *   - `hasPublishedUrl(apiStatus: number): boolean`（该态下 order.url 字段应有值）
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {
  mapOrderStatus,
  isTerminalOrderStatus,
  hasPublishedUrl,
  ORDER_STATUS,
} from '../statusMapper.ts';

describe('mapOrderStatus — 12 态 → PublishStatus', () => {
  it('1 待处理 → pending', () => {
    assert.equal(mapOrderStatus(ORDER_STATUS.PENDING), 'pending');
  });

  it('2 已拒稿 → rejected（拒稿语义最贴近 rejected，区别于 generic failed）', () => {
    assert.equal(mapOrderStatus(ORDER_STATUS.REJECTED), 'rejected');
  });

  it('3 发布中 → publishing', () => {
    assert.equal(mapOrderStatus(ORDER_STATUS.PUBLISHING), 'publishing');
  });

  it('4 已发布 → published（url 字段就绪，可写 published_url）', () => {
    assert.equal(mapOrderStatus(ORDER_STATUS.PUBLISHED), 'published');
  });

  it('5 已取消 → failed（用户/平台取消，非拒稿）', () => {
    assert.equal(mapOrderStatus(ORDER_STATUS.CANCELLED), 'failed');
  });

  it('6 退款中 → publishing（退款未决，订单仍可能在发布中，保持非终态观察）', () => {
    assert.equal(mapOrderStatus(ORDER_STATUS.REFUNDING), 'publishing');
  });

  it('7 已退款 → failed（退款完成 = 发布未成功）', () => {
    assert.equal(mapOrderStatus(ORDER_STATUS.REFUNDED), 'failed');
  });

  it('8 退款被拒 → published（拒退款 = 平台认定发布已成功）', () => {
    assert.equal(mapOrderStatus(ORDER_STATUS.REFUND_REJECTED), 'published');
  });

  it('9 已关闭 → failed', () => {
    assert.equal(mapOrderStatus(ORDER_STATUS.CLOSED), 'failed');
  });

  it('10 补发中 → publishing（重新进入发布流程）', () => {
    assert.equal(mapOrderStatus(ORDER_STATUS.REPUBLISHING), 'publishing');
  });

  it('11 已补发 → published（补发完成）', () => {
    assert.equal(mapOrderStatus(ORDER_STATUS.REPUBLISHED), 'published');
  });

  it('12 已收录 → published（已发布 + 已收录，最佳态）', () => {
    assert.equal(mapOrderStatus(ORDER_STATUS.INCLUDED), 'published');
  });

  it('未知 code → failed（保守终态，避免轮询永远卡住）', () => {
    assert.equal(mapOrderStatus(999), 'failed');
  });
});

describe('isTerminalOrderStatus — 是否停止轮询', () => {
  it('终态（published / failed / rejected 类）返回 true', () => {
    // 2 已拒稿 / 4 已发布 / 5 已取消 / 7 已退款 / 8 退款被拒 / 9 已关闭 / 11 已补发 / 12 已收录
    for (const s of [2, 4, 5, 7, 8, 9, 11, 12]) {
      assert.equal(isTerminalOrderStatus(s), true, `${s} 应为终态`);
    }
  });

  it('非终态（pending / publishing 类）返回 false', () => {
    // 1 待处理 / 3 发布中 / 6 退款中 / 10 补发中
    for (const s of [1, 3, 6, 10]) {
      assert.equal(isTerminalOrderStatus(s), false, `${s} 应为非终态`);
    }
  });

  it('未知 code → true（停止轮询，避免无限重试）', () => {
    assert.equal(isTerminalOrderStatus(999), true);
  });
});

describe('hasPublishedUrl — 该态下 order.url 是否应有值', () => {
  it('published 类（4/8/11/12）返回 true', () => {
    for (const s of [4, 8, 11, 12]) {
      assert.equal(hasPublishedUrl(s), true, `${s} 应有 published url`);
    }
  });

  it('非 published 类返回 false', () => {
    for (const s of [1, 2, 3, 5, 6, 7, 9, 10]) {
      assert.equal(hasPublishedUrl(s), false, `${s} 不应有 published url`);
    }
  });
});
