/**
 * projectStore.ts
 *
 * #179/T4 (ADR-0002): 项目级状态地图 Store 层（T1 §1.1 γ-a 方案长期层）。
 *
 * agent（CEO）的主观意图持久化。deepagents native `write_todos` 在 graph state
 * 里只有 `{content, status, notes}` 三字段（LLM 视图）；扩展字段（step / mode /
 * artifactId / artifactType）只存本 Store 不进 graph state——避免 fork middleware。
 *
 * 本模块是 SQLite-backed ProjectStore——不走 deepagents `StoreBackend` 抽象
 * （那为 filesystem backend 设计的 KV，todos 是结构化行更适关系表）。
 *
 * 关键 API：
 *   - getTodos(projectId) → ProjectTodo[]
 *   - putTodos(projectId, todos) → 全量覆盖（agent write_todos 时镜像）
 *   - patchTodo(projectId, predicate, patch) → 单条更新（commit_article 后回填 artifactId）
 *
 * 不变量：
 *   - 每 project 一份 todos（namespace = projectId）
 *   - 调用方传 updatedAt；本模块不自动刷新（便于测试 + 让 agent 显式控制时间戳）
 *
 * 见 docs/wayfinder/175/T1-resolution.md §1.2 + ADR-0002 约束 ①。
 */

import type {ProjectTodo, GeoFlowStageKey, ArticleType} from '@/types/domain';
import {getDb} from '../../../db/connection.ts';

/** better-sqlite3 Database 实例类型（connection.ts 未导出，走 ReturnType 推导）。 */
type Database = ReturnType<typeof getDb>;

/** DB 行 shape（snake_case ↔ camelCase 转换中间态）。 */
interface ProjectTodoRow {
  id: number;
  project_id: number;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  notes: string | null;
  step: GeoFlowStageKey | null;
  mode: 'workflow' | 'skipped' | null;
  artifact_id: number | null;
  artifact_type: ArticleType | null;
  updated_at: string;
  created_at: string;
}

/** 行 → ProjectTodo（camelCase + 剔除 null → undefined）。 */
function rowToTodo(row: ProjectTodoRow): ProjectTodo {
  return {
    content: row.content,
    status: row.status,
    notes: row.notes ?? undefined,
    step: row.step ?? undefined,
    mode: row.mode ?? undefined,
    artifactId: row.artifact_id ?? undefined,
    artifactType: row.artifact_type ?? undefined,
    updatedAt: row.updated_at,
  };
}

/**
 * 读取项目的全部 todos，按 id 升序（插入顺序的近似代理）。
 *
 * 空项目 / 无 todos 的项目返回空数组（非 null）。
 */
export function getTodos(projectId: number, db: Database = getDb()): ProjectTodo[] {
  const rows = db
    .prepare(
      `SELECT id, project_id, content, status, notes, step, mode, artifact_id, artifact_type, updated_at, created_at
       FROM project_todos WHERE project_id = ? ORDER BY id ASC`,
    )
    .all(projectId) as ProjectTodoRow[];
  return rows.map(rowToTodo);
}

/**
 * 全量覆盖项目的 todos。
 *
 * 实现：DELETE 全部 + INSERT 新的。简单且事务安全——todos 列表通常 < 20 条，
 * 全量替换的写放大可接受；避免 diff 算法的复杂度。
 *
 * 调用方应在事务内调用（`db.transaction(() => putTodos(...))()`）。
 */
export function putTodos(
  projectId: number,
  todos: ProjectTodo[],
  db: Database = getDb(),
): void {
  const tx = db.transaction((pid: number, items: ProjectTodo[]) => {
    db.prepare(`DELETE FROM project_todos WHERE project_id = ?`).run(pid);
    const insert = db.prepare(
      `INSERT INTO project_todos (
         project_id, content, status, notes, step, mode, artifact_id, artifact_type, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const t of items) {
      insert.run(
        pid,
        t.content,
        t.status,
        t.notes ?? null,
        t.step ?? null,
        t.mode ?? null,
        t.artifactId ?? null,
        t.artifactType ?? null,
        t.updatedAt,
      );
    }
  });
  tx(projectId, todos);
}

/**
 * 单条 patch——按 artifactId 回填（commit_article 落盘后用）。
 *
 * 用于 todosMirrorMiddleware 在 commit_article 后把对应 todo 标 completed +
 * 填 artifactId。粒度更细，避免全量覆盖。
 *
 * @returns 更新行数（0 = 没命中任何 todo）
 */
export function patchTodoByArtifact(
  projectId: number,
  artifactId: number,
  patch: {status?: ProjectTodo['status']; updatedAt: string},
  db: Database = getDb(),
): number {
  const sets: string[] = ['updated_at = ?'];
  const params: (string | number)[] = [patch.updatedAt];
  if (patch.status) {
    sets.push('status = ?');
    params.push(patch.status);
  }
  params.push(projectId, artifactId);
  const result = db
    .prepare(
      `UPDATE project_todos SET ${sets.join(', ')} WHERE project_id = ? AND artifact_id = ?`,
    )
    .run(...params);
  return Number(result.changes);
}

/**
 * 单条 patch——按 step（用于 update_workflow_state 标 skipped）。
 *
 * @returns 更新行数
 */
export function patchTodoByStep(
  projectId: number,
  step: GeoFlowStageKey,
  patch: {status?: ProjectTodo['status']; mode?: 'workflow' | 'skipped'; updatedAt: string},
  db: Database = getDb(),
): number {
  const sets: string[] = ['updated_at = ?'];
  const params: (string | number)[] = [patch.updatedAt];
  if (patch.status) {
    sets.push('status = ?');
    params.push(patch.status);
  }
  if (patch.mode) {
    sets.push('mode = ?');
    params.push(patch.mode);
  }
  params.push(projectId, step);
  const result = db
    .prepare(`UPDATE project_todos SET ${sets.join(', ')} WHERE project_id = ? AND step = ?`)
    .run(...params);
  return Number(result.changes);
}
