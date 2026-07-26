-- 031_article_risk_scans.sql
-- GEOFlow 风险闸移植：文章风险扫描记录表。
--
-- 对应参考/GEOFlow/app/Models/ArticleRiskScan.php 与生产 schema。每次 riskScanner
-- 对一篇文章跑完 scan()，落一行记录。riskGate.check() 通过 content_hash +
-- dictionary_hash 判断缓存是否新鲜（isFresh），新鲜就复用、否则重扫并落新行。
--
-- JingShanAI 的 article 概念 = agent_artifacts（artifact_type='article'），所以
-- article_id 实际指向 agent_artifacts.id。ON DELETE CASCADE 与 028 一致。
--
-- 字段映射（GEOFlow → JingShanAI）：
--   article_id         → agent_artifacts.id（FK CASCADE）
--   trigger            → 'worker_generation' / 'manual_review' / 'claim_review' 等
--   status             → clean / warning / blocked
--   match_count        → 命中次数总和
--   matches_json       → 完整 match 数组（word/field/count/severity/snippet）
--   content_hash       → sha256(归一化后的扫描内容)
--   dictionary_hash    → sha256({scanner_version, rules})，rules 变化即失效
--   is_overridden      → warning 态下人工 override 标记（CAS guard）
--   override_reason    → override 时填写的理由
--   overridden_by      → override 操作者（'human' / 用户名）
--   scan_algorithm_version → 扫描算法版本，bump 即失效所有历史缓存

CREATE TABLE IF NOT EXISTS article_risk_scans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  article_id INTEGER NOT NULL REFERENCES agent_artifacts(id) ON DELETE CASCADE,
  trigger_source TEXT NOT NULL,
  status TEXT NOT NULL
    CHECK(status IN ('clean', 'warning', 'blocked')),
  match_count INTEGER NOT NULL DEFAULT 0,
  matches_json TEXT,
  content_hash TEXT NOT NULL,
  dictionary_hash TEXT NOT NULL,
  is_overridden INTEGER NOT NULL DEFAULT 0,
  override_reason TEXT,
  overridden_by TEXT,
  overridden_at TEXT,
  scan_algorithm_version TEXT NOT NULL DEFAULT '1',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_article_risk_scans_article_id ON article_risk_scans(article_id);
CREATE INDEX IF NOT EXISTS idx_article_risk_scans_article_created ON article_risk_scans(article_id, created_at DESC);

-- 一篇文章的"最新扫描"用 ORDER BY created_at DESC LIMIT 1 取（与 GEOFlow 的
-- latestRiskScan 关系一致）。无需冗余 latest 标记列。
