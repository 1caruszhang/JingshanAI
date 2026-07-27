-- 036_project_threads.sql
-- #179/T4 (ADR-0002): deepagents replatform 底座——project-scoped state map +
-- 项目级任务串行队列。
--
-- 三件事：
-- 1. project_todos 表：agent 主观意图持久化（T1 §1.1 γ-a 方案 Store 长期层）。
--    deepagents native write_todos 的 graph state 只有 {content,status,notes}
--    三字段；扩展字段（step/mode/artifactId/artifactType）只存这里。每项目
--    一份 todos，由 projectStore.ts 读写，todosMirrorMiddleware 双向镜像。
-- 2. pending_task_queue 表：T3 §2.4 项目级串行队列。project-scoped thread 单写者
--    语义——同项目并发 task 入队，前台 task 终结后 reaper 释放下一条。
-- 3. agent_tasks.origin CHECK 扩值：T3 §2.2 新增 'ipc-button'（按钮起的 chat 任务）。
--    ⚠️ SQLite 不支持 ALTER 已有列的 CHECK 约束（需重建表，参见 033 决议）。
--    fresh-DB 路径在 001_init.sql 同步改 CHECK；存量库靠 Zod schema + handler
--    运行时校验守门，DB 层不强制（与 033 status 列同类决策）。
--
-- 本迁移是 walking skeleton 落地——Phase A 不接管真实流量，表先建好；
-- Phase B 起填入队/释放逻辑，Phase D reaper 扩展扫 pending_task_queue。
-- 见 docs/wayfinder/175/T4-resolution.md §3.2 + ADR-0002 约束 ①。

-- ── 1. project_todos: 状态地图长期持久化 ──────────────────────────────────────

CREATE TABLE IF NOT EXISTS project_todos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL,
  -- native 三字段（graph state 视图同步）
  content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'in_progress', 'completed')),
  notes TEXT,
  -- 扩展字段（只存 Store，不进 graph state）
  step TEXT CHECK(step IN ('brand', 'facts', 'question', 'source', 'article', 'review', 'publish', 'visibility')),
  mode TEXT CHECK(mode IN ('workflow', 'skipped')),
  artifact_id INTEGER,
  artifact_type TEXT CHECK(artifact_type IN ('ranking', 'news', 'review', 'consultation')),
  -- 审计
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- 关联
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
  FOREIGN KEY (artifact_id) REFERENCES agent_artifacts(id) ON DELETE SET NULL
);

-- 按项目查 todos 是主访问模式；按 artifact 回填 artifact_id 是 commit_article 后的模式。
CREATE INDEX idx_project_todos_project ON project_todos(project_id, step);
CREATE INDEX idx_project_todos_artifact ON project_todos(artifact_id);

-- ── 2. pending_task_queue: 项目级串行队列（T3 §2.4）─────────────────────────────

CREATE TABLE IF NOT EXISTS pending_task_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL,
  project_id INTEGER NOT NULL,
  queued_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- reaper 释放后回填；NULL = 仍在队列中
  processed_at TEXT,
  FOREIGN KEY (task_id) REFERENCES agent_tasks(id) ON DELETE CASCADE,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

-- reaper 扫同 project 队列按 queued_at FIFO 释放。
CREATE INDEX idx_pending_task_queue_project ON pending_task_queue(project_id, queued_at);

-- ── 3. agent_tasks.origin CHECK 扩值（fresh-DB 路径在 001_init.sql 同步）─────────
-- ⚠️ 存量库无法 ALTER 已有列的 CHECK（SQLite 限制）。'ipc-button' 值的合法性
-- 在运行时由 AgentTaskRunSchema Zod + handler 校验守门（T3 §2.2）。
-- 001_init.sql 的 fresh-DB 路径已同步更新 CHECK 约束包含 'ipc-button'。
-- 风格对齐 033_agent_tasks_lifecycle.sql 的同类决策（status 列不加 CHECK）。
