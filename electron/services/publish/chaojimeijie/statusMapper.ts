/**
 * statusMapper.ts — 超级媒介订单状态 → 内部 PublishStatus 映射（T7 / #130）。
 *
 * 超级媒介订单 12 态（附录:订单状态）映射到 src/types/domain.ts 的 5 态
 * PublishStatus。映射决策逐条注明：
 *
 *   1 待处理       → pending     （未开始处理）
 *   2 已拒稿       → rejected    （拒稿语义，区别于 generic failed）
 *   3 发布中       → publishing  （进行中）
 *   4 已发布       → published   （url 就绪）
 *   5 已取消       → failed      （用户/平台取消，非拒稿）
 *   6 退款中       → publishing  （退款未决，订单仍可能在发布；保持非终态观察，
 *                                  避免提前标 failed 后又退款被拒 → 已发布 的回弹）
 *   7 已退款       → failed      （退款完成 = 发布未成功）
 *   8 退款被拒     → published   （平台拒退款 = 认定发布已成功）
 *   9 已关闭       → failed
 *  10 补发中       → publishing  （新闻媒体独有；重新进入发布流程）
 *  11 已补发       → published   （补发完成）
 *  12 已收录       → published   （已发布 + 已收录，最佳态）
 *
 * 「退款中(6)」的映射是关键决策：若映射为 failed，后续若平台拒退款（→ 8 已发布），
 * 状态机会卡在终态 failed 无法回到 published。保持 publishing 让轮询继续观察，
 * 直到走到 7（→ failed）或 8（→ published）。
 *
 * 设计权威：参考/GEOFlow/api/超级媒介api通用说明.md §附录:订单状态（行 606-623）。
 */

import type {PublishStatus} from '../../../../src/types/domain.ts';
import {ORDER_STATUS} from './enums.ts';

// 重新导出供测试与上层使用（避免调用方跨文件引用两个模块）
export {ORDER_STATUS} from './enums.ts';

/**
 * 订单状态 → PublishStatus。
 *
 * 未知 code 保守映射为 failed（终态，避免轮询永远卡住；同时记录原始 code 便于诊断）。
 */
export function mapOrderStatus(apiStatus: number): PublishStatus {
  switch (apiStatus) {
    case ORDER_STATUS.PENDING: // 1
      return 'pending';
    case ORDER_STATUS.REJECTED: // 2
      return 'rejected';
    case ORDER_STATUS.PUBLISHING: // 3
    case ORDER_STATUS.REFUNDING: // 6（退款未决，保持观察）
    case ORDER_STATUS.REPUBLISHING: // 10
      return 'publishing';
    case ORDER_STATUS.PUBLISHED: // 4
    case ORDER_STATUS.REFUND_REJECTED: // 8（平台认定发布成功）
    case ORDER_STATUS.REPUBLISHED: // 11
    case ORDER_STATUS.INCLUDED: // 12
      return 'published';
    case ORDER_STATUS.CANCELLED: // 5
    case ORDER_STATUS.REFUNDED: // 7
    case ORDER_STATUS.CLOSED: // 9
      return 'failed';
    default:
      // 未知 code：保守终态，避免无限轮询。
      console.warn(
        `[chaojimeijie] 未知订单状态 code=${apiStatus}，映射为 failed（保守终态）`,
      );
      return 'failed';
  }
}

/**
 * 订单是否到终态（停止轮询）。
 *
 * 终态 = mapped PublishStatus ∈ {published, failed, rejected}。
 * 注意 status=6（退款中）映射 publishing，是非终态，继续轮询。
 */
export function isTerminalOrderStatus(apiStatus: number): boolean {
  const mapped = mapOrderStatus(apiStatus);
  return mapped === 'published' || mapped === 'failed' || mapped === 'rejected';
}

/**
 * 该订单状态下 order.url 字段是否应有值（用于校验返回数据完整性）。
 *
 * 只有 published 类（4/8/11/12）的 url 字段非 null（doc: "发布网址，未发布时为null"）。
 */
export function hasPublishedUrl(apiStatus: number): boolean {
  return (
    apiStatus === ORDER_STATUS.PUBLISHED ||
    apiStatus === ORDER_STATUS.REFUND_REJECTED ||
    apiStatus === ORDER_STATUS.REPUBLISHED ||
    apiStatus === ORDER_STATUS.INCLUDED
  );
}
