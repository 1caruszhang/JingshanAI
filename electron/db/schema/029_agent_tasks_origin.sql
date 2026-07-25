-- 029_agent_tasks_origin.sql
-- #142/T2-a: agent_tasks 加 origin + parent_task_id 列——深度 3 recovery 预留底座。
--
-- - origin: 任务来源。'agent'（CEO runtime）/ 'ipc'（pipeline 自建，如
--   executeArticlePipeline step 0）/ 'resumed'（HITL 恢复）。DEFAULT 'agent' 让既有
--   行（agent runtime 创建的）拿到合理值，无需 backfill。
-- - parent_task_id: 父任务 id。当前 IPC 自建任务为顶层（NULL），未来子任务/恢复链
--   用此列串起父子关系。ON DELETE SET NULL（不级联——子任务独立存活更安全）。
--
-- 风格对齐 028_agent_artifacts_review_status.sql / 021_checkpointer.sql：只 ALTER ADD
-- COLUMN，不 backfill。agent_tasks 表在 001_init.sql 与 009_agent_runtime.sql 两处
-- CREATE TABLE IF NOT EXISTS（双写），fresh-DB 路径已同步加列，此处为存量库补列。

ALTER TABLE agent_tasks ADD COLUMN origin TEXT NOT NULL DEFAULT 'agent'
  CHECK(origin IN ('agent', 'ipc', 'resumed'));

ALTER TABLE agent_tasks ADD COLUMN parent_task_id INTEGER
  REFERENCES agent_tasks(id) ON DELETE SET NULL;
