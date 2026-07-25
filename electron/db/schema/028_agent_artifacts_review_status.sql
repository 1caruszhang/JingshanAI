-- #135/T3c: 文章状态机双列化（T1 设计落地）
--
-- T1 (#121) 把文章状态拆成两列：
--   - status（生成态，已有）：generating / draft / failed
--   - review_status（审核态，新增）：pending / claim_reviewed / claim_rejected /
--     geo_reviewed / geo_rejected / approved / rejected
--
-- 本迁移只加 review_status 列，不动 status 列：
--   - SQLite 不支持给已有列加 CHECK（需重建表），status 列靠运行时 transitionArticle
--     校验合法转换图即可，CHECK 留作未来 schema 整理。
--   - review_status 是新列，可直接带 CHECK 约束 7 个合法值。
--   - DEFAULT 'pending'：draft 的默认审核态；非文章类 artifact（agent_response/completed
--     遗留）也会拿到 'pending'，但 transitionArticle 只在 artifact_type='article' 时使用，
--     不影响其他 artifact。
--
-- 不 backfill：当前 dev 库文章数据为空（article_artifacts_meta 空）。
-- article_artifacts_meta.status 列保留（不删列避免迁移复杂），代码不再读写——前端读点
-- 改读 JOIN 后的 agent_artifacts.status + review_status（前端改造归后续 ticket）。

ALTER TABLE agent_artifacts ADD COLUMN review_status TEXT NOT NULL DEFAULT 'pending'
  CHECK(review_status IN (
    'pending',
    'claim_reviewed', 'claim_rejected',
    'geo_reviewed', 'geo_rejected',
    'approved', 'rejected'
  ));
