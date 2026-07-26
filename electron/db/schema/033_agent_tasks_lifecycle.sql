-- 033_agent_tasks_lifecycle.sql
-- #124/T4: agent_tasks 加生命周期列——reaper stuck 判定 + 重试预算。
--
-- 三列新增：
-- - last_heartbeat_at: 任务执行中的"活着"信号。runDeepAgentTask /
--   executeArticlePipeline 内 setInterval（30s）touch。reaper 扫描时若
--   last_heartbeat_at < now - 5min 视为 stuck。NULL 表示旧 task 或
--   heartbeat 未启用，reaper 退化为按 updated_at 判定。
-- - attempt_count: 取代 failure_count 的语义混乱（failure_count 由
--   agentTask:retry 自增一次后再不用）。reaper 自动重派 IPC task 时
--   自增；触顶 max_retry_count 则降级 failed。
-- - max_retry_count: 自动重派上限。默认 3。origin='ipc' task 专用
--   （origin='agent' task 不自动重派，靠 pendingTasksContext + 手动恢复）。
--
-- **不加 status CHECK 约束**：SQLite 不支持给已有列加 CHECK（需重建表），
-- 参见 032_article_workflow_constraints.sql 的同类决策。状态合法性靠
-- taskStateManager.transitionTask 的转换图 + 运行时 normalize 在代码层
-- 守门，与 transitionArticle（article/articleWorkflowService.ts）一致。
--
-- 风格对齐 029_agent_tasks_origin.sql：只 ALTER ADD COLUMN，不 backfill。
-- agent_tasks 表在 001_init.sql 与 009_agent_runtime.sql 两处 CREATE TABLE
-- IF NOT EXISTS（双写），fresh-DB 路径已同步加列，此处为存量库补列。

ALTER TABLE agent_tasks ADD COLUMN last_heartbeat_at TEXT;

ALTER TABLE agent_tasks ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE agent_tasks ADD COLUMN max_retry_count INTEGER NOT NULL DEFAULT 3;
