-- 030_sensitive_words.sql
-- GEOFlow 风险闸移植：敏感词字典表。
--
-- 对应参考/GEOFlow/database/migrations 里 sensitive_words 生产表（带 severity/category/
-- suggestion/applies_to/is_enabled/rule_cache_version）。JingShanAI 是桌面单用户应用，
-- 不需要 GEOFlow 那套 admin UI 编辑入口，初始留空表 + seed 几条示例即可，后续由
-- riskScanner.scan() 在内存缓存。
--
-- 设计要点：
--   - severity 三态：clean / warning / blocked。blocked 命中即整体 blocked（不可发布）；
--     warning 命中且无 blocked → warning（可人工 override 发布）。
--   - applies_to：JSON 数组，约束该词只扫某几个字段（title/excerpt/content/keywords/
--     meta_description）。空数组/NULL = 全字段。JingShanAI 文章字段映射：
--       title → agent_artifacts.title
--       content → agent_artifacts.content
--       excerpt → article_artifacts_meta.title（暂用，无独立 excerpt 列）
--       keywords / meta_description → 暂未启用（meta 列里）
--   - rule_cache_version：全局递增版本号。每次字典增删改 → bump。riskScanner 据此
--     失效内存缓存（参考 GEOFlow 的 SensitiveWord::ruleCacheVersion()）。
--
-- 幂等：CREATE TABLE IF NOT EXISTS，重复执行无副作用。

CREATE TABLE IF NOT EXISTS sensitive_words (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  word TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'warning'
    CHECK(severity IN ('clean', 'warning', 'blocked')),
  category TEXT,
  suggestion TEXT,
  applies_to TEXT,          -- JSON 数组，如 '["title","content"]'；NULL/空 = 全字段
  is_enabled INTEGER NOT NULL DEFAULT 1,
  rule_cache_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_sensitive_words_enabled ON sensitive_words(is_enabled);
CREATE INDEX IF NOT EXISTS idx_sensitive_words_severity ON sensitive_words(severity);

-- 全局缓存版本元数据表（与 sensitive_words 分离，便于单点 bump）。
CREATE TABLE IF NOT EXISTS sensitive_word_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT OR IGNORE INTO sensitive_word_meta (key, value) VALUES ('rule_cache_version', '1');
