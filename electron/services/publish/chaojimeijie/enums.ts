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

// ── publish_speed（发稿速度，新闻媒体字段，行内说明） ──────────────────────────
export const PUBLISH_SPEED = {
  WITHIN_1H: 1, // 一小时内
  WITHIN_2H: 2, // 二小时内
  HALF_DAY: 12, // 半天
  SAME_DAY: 24, // 当天
  NEXT_DAY: 48, // 隔天
  TWO_DAYS_PLUS: 49, // 2天以上
} as const;

export const PUBLISH_SPEED_LABEL: Record<number, string> = {
  1: '一小时内',
  2: '二小时内',
  12: '半天',
  24: '当天',
  48: '隔天',
  49: '2天以上',
};

// ── entrance_level（入口级别，新闻媒体字段，行内说明） ────────────────────────
export const ENTRANCE_LEVEL = {
  NONE: 1, // 没有入口
  HOMEPAGE: 2, // 首页入口
  CHANNEL: 3, // 频道入口
  PARENT: 4, // 上级入口
} as const;

export const ENTRANCE_LEVEL_LABEL: Record<number, string> = {
  1: '没有入口',
  2: '首页入口',
  3: '频道入口',
  4: '上级入口',
};

// ── area（所属地区，附录:所属地区，新闻媒体/自媒体共用） ──────────────────────
export const AREA = {
  NATIONAL: 100, // 综合全国
  BEIJING: 1,
  TIANJIN: 2,
  SHANGHAI: 3,
  CHONGQING: 4,
  HEBEI: 5,
  SHANXI: 6,
  LIAONING: 7,
  JILIN: 8,
  HEILONGJIANG: 9,
  JIANGSU: 10,
  ZHEJIANG: 11,
  ANHUI: 12,
  FUJIAN: 13,
  JIANGXI: 14,
  SHANDONG: 15,
  HENAN: 16,
  HUBEI: 17,
  HUNAN: 18,
  GUANGDONG: 19,
  GANSU: 20,
  SICHUAN: 21,
  GUIZHOU: 22,
  HAINAN: 23,
  YUNNAN: 24,
  QINGHAI: 25,
  SHAANXI: 26,
  XINJIANG: 27,
  NINGXIA: 28,
  INNER_MONGOLIA: 29,
  TIBET: 30,
  GUANGXI: 31,
  HK_MACAO_TAIWAN: 32,
  OVERSEAS: 33,
} as const;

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

// ── comprehensive_portal（综合门户，附录:综合门户，新闻媒体字段） ──────────────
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

// ── 自媒体（we-media）枚举 ────────────────────────────────────────────────────

// ── platform（所属平台，附录:所属平台，自媒体独有） ──────────────────────────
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

// ── industry_category（行业分类，附录:行业分类，自媒体独有） ───────────────────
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

// ── fans_number / read_number / like_number（参考粉丝/阅读/点赞档位，行内说明） ─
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

export const READ_NUMBER_LABEL: Record<number, string> = {
  1: '0-1000',
  2: '1001-5000',
  3: '5001-1万',
  4: '1万-5万',
  5: '5万-10万',
  6: '10万以上',
};

export const LIKE_NUMBER_LABEL: Record<number, string> = {
  1: '0-1000',
  2: '1001-5000',
  3: '5001-1万',
  4: '1万-5万',
  5: '5万-10万',
  6: '10万以上',
};

// ── publish_daily（每日可发篇数，自媒体字段，行内说明） ────────────────────────
export const PUBLISH_DAILY_LABEL: Record<number, string> = {
  1: '1篇',
  2: '2篇',
  3: '3篇',
  5: '5篇',
  10: '10篇',
  255: '不限量',
};

// ── 自媒体订单参数枚举（创建订单入参，doc L324-326） ──────────────────────────

export const PUBLISH_FORM_LABEL: Record<number, string> = {
  1: '图文发布',
  2: '优先图文，未通过则截图发布',
};

export const PUBLISH_TYPE_LABEL: Record<number, string> = {
  1: '图文',
  2: '视频',
  3: '动态',
};

export const ACCOUNT_RULE_LABEL: Record<number, string> = {
  2: '只允许更换同类型账号发布',
  3: '不允许换号发布',
};
