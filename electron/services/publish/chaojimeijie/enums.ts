/**
 * enums.ts — 超级媒介 API 枚举常量（T7 / #130）。
 *
 * 录自 超级媒介api通用说明.md 的附录表 + 行内字段说明：
 *   - 订单状态（12 态）
 *   - 资源状态（5 态）
 *   - 频道类型 channel_type（22 值，新闻媒体）
 *   - special_industry（7 值，新闻媒体资源属性）
 *   - record_situation（2 值，收录保证）
 *   - link_type（2 值，是否带联系方式）
 *   - news_source（2 值，百度新闻源）
 *
 * 命名约定：UPPER_SNAKE 常量 = API code（int），配套 `*_LABEL` Record<int,string>
 * 反查表用于 LLM prompt 与日志可读化。
 */

// ── 订单状态（附录:订单状态） ─────────────────────────────────────────────────
export const ORDER_STATUS = {
  PENDING: 1, // 待处理
  REJECTED: 2, // 已拒稿
  PUBLISHING: 3, // 发布中
  PUBLISHED: 4, // 已发布
  CANCELLED: 5, // 已取消
  REFUNDING: 6, // 退款中
  REFUNDED: 7, // 已退款
  REFUND_REJECTED: 8, // 退款被拒
  CLOSED: 9, // 已关闭
  REPUBLISHING: 10, // 补发中（新闻媒体独有）
  REPUBLISHED: 11, // 已补发（新闻媒体独有）
  INCLUDED: 12, // 已收录（新闻媒体独有）
} as const;

export const ORDER_STATUS_LABEL: Record<number, string> = {
  1: '待处理',
  2: '已拒稿',
  3: '发布中',
  4: '已发布',
  5: '已取消',
  6: '退款中',
  7: '已退款',
  8: '退款被拒',
  9: '已关闭',
  10: '补发中',
  11: '已补发',
  12: '已收录',
};

// ── 资源状态（附录:资源状态） ─────────────────────────────────────────────────
export const RESOURCE_STATUS = {
  REVIEWING: 1, // 审核中
  APPROVED: 2, // 已通过（唯一可投状态）
  REJECTED: 3, // 未通过
  PAUSED: 4, // 已暂停
  CANCELLED: 5, // 已取消
} as const;

export const RESOURCE_STATUS_LABEL: Record<number, string> = {
  1: '审核中',
  2: '已通过',
  3: '未通过',
  4: '已暂停',
  5: '已取消',
};

// ── 频道类型 channel_type（附录:频道类型，新闻媒体） ──────────────────────────
export const CHANNEL_TYPE = {
  IT: 1, // IT科技
  LIFESTYLE: 2, // 生活消费
  FASHION_WOMEN: 3, // 女性时尚
  ENTERTAINMENT: 4, // 娱乐休闲
  GAMING: 5, // 游戏网站
  AUTOMOTIVE: 6, // 汽车网站
  EDUCATION: 7, // 教育培训
  TRAVEL_HOTEL: 8, // 酒店旅游
  HEALTH_MEDICAL: 9, // 健康医疗
  REAL_ESTATE_HOME: 10, // 房产家居
  FINANCE_BUSINESS: 11, // 财经商业
  NEWS: 12, // 新闻资讯
  BUNDLE: 13, // 套餐系列
  FLASH_SALE: 14, // 最新秒杀
  TEN_YUAN: 15, // 十元专区
  CULTURE_ART: 16, // 文化艺术
  SPORTS: 17, // 体育运动
  FOOD_BEVERAGE: 18, // 食品餐饮
  INDUSTRY_TRADE: 19, // 工业贸易
  PARENTING_BABY: 20, // 亲子母婴
  CHARITY: 21, // 慈善公益
  OTHER: 100, // 其他频道
} as const;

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

// ── special_industry（新闻媒体资源字段，行内说明） ────────────────────────────
export const SPECIAL_INDUSTRY = {
  FINANCE_BLOCKCHAIN: 1, // 金融区块链
  PARTY_GOVT_BONUS: 3, // 党政加分
  HEALTH: 4, // 健康
  WHITELIST_SOURCE: 6, // 白名单来源
  MOBILE_MEDIA: 7, // 移动端媒体
  NEEDS_SOURCE_MEDIA: 8, // 需要来源媒体
  HOMEPAGE_FOCUS: 9, // 首页焦点图/首页文字链
} as const;

export const SPECIAL_INDUSTRY_LABEL: Record<number, string> = {
  1: '金融区块链',
  3: '党政加分',
  4: '健康',
  6: '白名单来源',
  7: '移动端媒体',
  8: '需要来源媒体',
  9: '首页焦点图/首页文字链',
};

// ── record_situation（收录保证） ──────────────────────────────────────────────
export const RECORD_SITUATION = {
  NO_GUARANTEE: 1, // 不包收录
  BAIDU_GUARANTEED: 2, // 百度包收录
} as const;

export const RECORD_SITUATION_LABEL: Record<number, string> = {
  1: '不包收录',
  2: '百度包收录',
};

// ── link_type（是否带联系方式） ───────────────────────────────────────────────
export const LINK_TYPE = {
  NO_CONTACT: 1, // 不带联系方式
  URL_ALLOWED: 3, // 网址
} as const;

export const LINK_TYPE_LABEL: Record<number, string> = {
  1: '不带联系方式',
  3: '网址',
};

// ── news_source（百度新闻源） ─────────────────────────────────────────────────
export const NEWS_SOURCE = {
  NON_SOURCE: 1, // 非新闻源
  BAIDU_SOURCE: 2, // 百度新闻源
} as const;

export const NEWS_SOURCE_LABEL: Record<number, string> = {
  1: '非新闻源',
  2: '百度新闻源',
};
