/**
 * 超级媒介枚举 → 中文标签映射（前端展示用）。
 *
 * 这些映射是 electron/services/publish/chaojimeijie/enums.ts 中对应 *_LABEL 表的
 * 前端副本——渲染层不能跨进程 import electron 侧模块，故在此独立维护。
 *
 * 仅复制广场「超级媒介」分区展示所需的 3 张表。若 enums.ts 更新，需同步本文件。
 */

// 频道类型（channel_type）—— 超级媒介附录「频道类型，新闻媒体」共 22 值
export const CHANNEL_TYPE_LABEL: Record<number, string> = {
  1: 'IT科技',
  2: '生活消费',
  3: '女性时尚',
  4: '娱乐休闲',
  5: '游戏网站',
  6: '汽车网站',
  7: '教育培训',
  8: '酒店旅游',
  9: '健康医疗',
  10: '房产家居',
  11: '财经商业',
  12: '新闻资讯',
  13: '套餐系列',
  14: '最新秒杀',
  15: '十元专区',
  16: '文化艺术',
  17: '体育运动',
  18: '食品餐饮',
  19: '工业贸易',
  20: '亲子母婴',
  21: '慈善公益',
  100: '其他频道',
};

// 收录保证（record_situation）
export const RECORD_SITUATION_LABEL: Record<number, string> = {
  1: '不包收录',
  2: '百度包收录',
};

// 百度新闻源（news_source）
export const NEWS_SOURCE_LABEL: Record<number, string> = {
  1: '非新闻源',
  2: '百度新闻源',
};

/** 安全取标签：code 未知或为 null 时回退到 fallback（默认 '—'）。 */
export function channelTypeLabel(code: number | null | undefined, fallback = '—'): string {
  if (code == null) return fallback;
  return CHANNEL_TYPE_LABEL[code] ?? fallback;
}

export function recordSituationLabel(code: number | null | undefined, fallback = '—'): string {
  if (code == null) return fallback;
  return RECORD_SITUATION_LABEL[code] ?? fallback;
}

export function newsSourceLabel(code: number | null | undefined, fallback = '—'): string {
  if (code == null) return fallback;
  return NEWS_SOURCE_LABEL[code] ?? fallback;
}
