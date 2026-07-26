-- 034_visibility_checks_status.sql
-- #125/T5-impl: visibility_checks 加 status + confidence 列。
--
-- 两列新增：
-- - status: 检测状态机。runVisibilityCheck 重构为两段式后由
--   createPendingCheck 写 'checking' → executeCheck 完成写 'done' / 失败写
--   'failed'。默认 'done'（历史行兼容，不 backfill）——历史行没有 pending 态
--   窗口，统一视为已完成；新行由两段式写入。
-- - confidence: 置信度 0.0–1.0（cited=1.0 / mentioned=0.6 / 否则 0.0）。
--   **修潜伏 bug**：visibilityChecker.ts:170 在 INSERT 里写 confidence 列但
--   schema 从未加（001_init / 008_v143_alignment 均无）→ 首次真实调用
--   runVisibilityCheck 必抛 SqliteError: no such column: confidence。本迁移
--   补列后该 INSERT 才能成功。
--
-- **不加 CHECK 约束**：SQLite 不支持给已有列加 CHECK（需重建表），参见
-- 032_article_workflow_constraints.sql / 033_agent_tasks_lifecycle.sql 的同类
-- 决策。status 合法性靠 runVisibilityCheck 两段式 + 未来 visibilityScheduler
-- 守门（代码层）。
--
-- 风格对齐 026_publish_records_published_url.sql / 033：只 ALTER ADD COLUMN，
-- 不 backfill。guardAlterAddColumnSql 自动幂等（列已存在则剔除该 ALTER）。

ALTER TABLE visibility_checks ADD COLUMN status TEXT NOT NULL DEFAULT 'done';

ALTER TABLE visibility_checks ADD COLUMN confidence REAL;
