/**
 * 超级媒介枚举 → 中文标签映射（前端展示用）。
 *
 * 这些映射是 electron/services/publish/chaojimeijie/enums.ts 中对应 *_LABEL 表的
 * 前端副本——渲染层不能跨进程 import electron 侧模块，故在此独立维护。
 *
 * 含新闻媒体 + 自媒体两类资源展示所需的全部枚举表。若 enums.ts 更新，需同步本文件。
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

// ── 新闻媒体扩展枚举 ──────────────────────────────────────────────────────────

// 资源状态（resource_status）
export const RESOURCE_STATUS_LABEL: Record<number, string> = {
  1: '审核中',
  2: '已通过',
  3: '未通过',
  4: '已暂停',
  5: '已取消',
};

// 发稿速度（publish_speed）
export const PUBLISH_SPEED_LABEL: Record<number, string> = {
  1: '一小时内',
  2: '二小时内',
  12: '半天',
  24: '当天',
  48: '隔天',
  49: '2天以上',
};

// 入口级别（entrance_level）
export const ENTRANCE_LEVEL_LABEL: Record<number, string> = {
  1: '没有入口',
  2: '首页入口',
  3: '频道入口',
  4: '上级入口',
};

// 所属地区（area，新闻媒体/自媒体共用）
export const AREA_LABEL: Record<number, string> = {
  100: '综合全国',
  1: '北京',
  2: '天津',
  3: '上海',
  4: '重庆',
  5: '河北',
  6: '山西',
  7: '辽宁',
  8: '吉林',
  9: '黑龙江',
  10: '江苏',
  11: '浙江',
  12: '安徽',
  13: '福建',
  14: '江西',
  15: '山东',
  16: '河南',
  17: '湖北',
  18: '湖南',
  19: '广东',
  20: '甘肃',
  21: '四川',
  22: '贵州',
  23: '海南',
  24: '云南',
  25: '青海',
  26: '陕西',
  27: '新疆',
  28: '宁夏',
  29: '内蒙古',
  30: '西藏',
  31: '广西',
  32: '港澳台',
  33: '海外',
};

// 综合门户（comprehensive_portal）
export const COMPREHENSIVE_PORTAL_LABEL: Record<number, string> = {
  1: '新浪网',
  2: '搜狐网',
  3: '腾讯网',
  4: '网易网',
  5: '凤凰网',
  6: '中华网',
  7: '人民网',
  8: '央视网',
  9: '千龙网',
  10: '新华网',
  11: '中国网',
  12: '慧聪网',
  13: '大众网',
  14: '东方网',
  15: '中国日报网',
  16: '中国经济网',
  17: '中国新闻网',
  18: '中国广播网',
  19: '和讯网',
  20: '北青网',
  21: '光明网',
  22: '环球网',
  23: '国际在线',
  24: '中国青年网',
  25: '人民日报客户端',
  27: '官方百家号',
  29: '垂直媒体',
  30: '其他门户',
  31: '海外媒体',
};

// ── 自媒体枚举 ────────────────────────────────────────────────────────────────

// 所属平台（platform）
export const PLATFORM_LABEL: Record<number, string> = {
  1: '腾讯号',
  2: '哔哩哔哩',
  3: '网易号',
  4: '搜狐网',
  5: '百家号',
  6: '今日头条',
  7: '微博',
  8: '一点资讯',
  9: '新浪号',
  10: '小红书',
  11: '知乎号',
  12: 'zaker',
  13: '豆瓣',
  14: 'UC头条',
  15: '东方头条',
  16: '东方财富号',
  17: '车家号',
  18: '中金在线号',
  19: '雪球号',
  20: '凤凰号',
  21: '微信公众号',
  23: '简书',
  24: '懂车帝',
  22: '其他',
};

// 行业分类（industry_category）
export const INDUSTRY_CATEGORY_LABEL: Record<number, string> = {
  1: '文化',
  2: '历史',
  3: '三农',
  4: '财经',
  5: '科技',
  6: '体育',
  7: '汽车',
  8: '娱乐',
  9: '时尚',
  10: '健康',
  11: '教育',
  12: '母婴',
  13: '美食',
  14: '旅游',
  15: '公益',
  16: '游戏',
  17: '动漫',
  18: '社会',
  19: '房产',
  20: '职场',
  21: '情感',
  22: '搞笑',
  23: '新闻',
  24: '家居',
  25: '生活',
  100: '其他',
};

// 参考粉丝数（fans_number）
export const FANS_NUMBER_LABEL: Record<number, string> = {
  1: '0-1000',
  2: '1001-5000',
  3: '5001-1万',
  4: '1万-5万',
  5: '5万-10万',
  6: '10万-100万',
  7: '100万-500万',
  8: '500万-1000万',
  9: '1000万以上',
};

// 参考阅读数（read_number）
export const READ_NUMBER_LABEL: Record<number, string> = {
  1: '0-1000',
  2: '1001-5000',
  3: '5001-1万',
  4: '1万-5万',
  5: '5万-10万',
  6: '10万以上',
};

// 参考点赞数（like_number）
export const LIKE_NUMBER_LABEL: Record<number, string> = {
  1: '0-1000',
  2: '1001-5000',
  3: '5001-1万',
  4: '1万-5万',
  5: '5万-10万',
  6: '10万以上',
};

// 每日可发篇数（publish_daily）
export const PUBLISH_DAILY_LABEL: Record<number, string> = {
  1: '1篇',
  2: '2篇',
  3: '3篇',
  5: '5篇',
  10: '10篇',
  255: '不限量',
};

// ── helpers ───────────────────────────────────────────────────────────────────

export function resourceStatusLabel(code: number | null | undefined, fallback = '—'): string {
  if (code == null) return fallback;
  return RESOURCE_STATUS_LABEL[code] ?? fallback;
}

export function publishSpeedLabel(code: number | null | undefined, fallback = '—'): string {
  if (code == null) return fallback;
  return PUBLISH_SPEED_LABEL[code] ?? fallback;
}

export function entranceLevelLabel(code: number | null | undefined, fallback = '—'): string {
  if (code == null) return fallback;
  return ENTRANCE_LEVEL_LABEL[code] ?? fallback;
}

export function areaLabel(code: number | null | undefined, fallback = '—'): string {
  if (code == null) return fallback;
  return AREA_LABEL[code] ?? fallback;
}

export function comprehensivePortalLabel(code: number | null | undefined, fallback = '—'): string {
  if (code == null) return fallback;
  return COMPREHENSIVE_PORTAL_LABEL[code] ?? fallback;
}

export function platformLabel(code: number | null | undefined, fallback = '—'): string {
  if (code == null) return fallback;
  return PLATFORM_LABEL[code] ?? fallback;
}

export function industryCategoryLabel(code: number | null | undefined, fallback = '—'): string {
  if (code == null) return fallback;
  return INDUSTRY_CATEGORY_LABEL[code] ?? fallback;
}

export function fansNumberLabel(code: number | null | undefined, fallback = '—'): string {
  if (code == null) return fallback;
  return FANS_NUMBER_LABEL[code] ?? fallback;
}

export function readNumberLabel(code: number | null | undefined, fallback = '—'): string {
  if (code == null) return fallback;
  return READ_NUMBER_LABEL[code] ?? fallback;
}

export function likeNumberLabel(code: number | null | undefined, fallback = '—'): string {
  if (code == null) return fallback;
  return LIKE_NUMBER_LABEL[code] ?? fallback;
}

export function publishDailyLabel(code: number | null | undefined, fallback = '—'): string {
  if (code == null) return fallback;
  return PUBLISH_DAILY_LABEL[code] ?? fallback;
}
