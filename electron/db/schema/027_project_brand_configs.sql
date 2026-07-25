-- #131/T3b: 项目级品牌配置表（A3 类型驱动 pipeline 第 3 层数据层）
--
-- 4 类文章模板（排行榜/新闻/测评/咨询）都依赖一套项目级的品牌配置：目标达成词、
-- 竞品名单 + 评分梯度、核心关键词 / 长尾词、禁用词、行业类型、启用的文章类型。
-- 之前 NAI 完全没有这层数据，模板里的关键变量无处存放。
--
-- 每个项目一份配置，project_id 直接作主键（1:1）：
--   - 天然 upsert（INSERT ... ON CONFLICT(project_id) DO UPDATE）
--   - 随项目级联删除（ON DELETE CASCADE）
-- 复合字段（竞品/关键词/禁用词/文章类型/评分梯度）以 *_json 列存储，由
-- brandConfigService 读写时 JSON.parse/stringify，保持领域层强类型边界。
-- 启动时仅建表，不 backfill；未配置项目读取时由 service 返回全空默认值。

CREATE TABLE IF NOT EXISTS project_brand_configs (
  project_id            INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  target_brand          TEXT,
  competitors_json      TEXT NOT NULL DEFAULT '[]',
  score_tiers_json      TEXT NOT NULL DEFAULT '{}',
  core_keywords_json    TEXT NOT NULL DEFAULT '[]',
  long_tail_keywords_json TEXT NOT NULL DEFAULT '[]',
  forbidden_words_json  TEXT NOT NULL DEFAULT '[]',
  industry              TEXT,
  article_types_json    TEXT NOT NULL DEFAULT '[]',
  created_at            TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at            TEXT NOT NULL DEFAULT (datetime('now'))
);
