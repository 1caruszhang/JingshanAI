/**
 * pendingTasksContext.ts
 *
 * #144/T2-c：只读扫项目的未完成 task，构造一段 preamble 文本注入 CEO context。
 *
 * 设计目标：让 agent "知道" 项目里有未完成任务（用户说"接着改那篇"时 agent 能找到
 * 上下文），**不自动恢复**——恢复归 T4。状态白名单对齐 T4 recovery 需求，本 spec 只
 * 铺只读发现能力。
 *
 * #183 / Phase B3：扩读 Store todos（`projectStore.getTodos`）。v2 runtime 的状态
 * 地图分两层——agent_tasks（运行态）+ project_todos（agent 主观规划）。CEO 在 v2
 * 下需要同时看到两层才能正确"读状态地图锚点"：
 *   - **Store todos**：上次规划到哪一步（step / mode / artifactId），让 CEO 不重复
 *     派 subagent、不漏步
 *   - **agent_tasks**：有无 stuck / failed / waiting_user_input 的 task，让 CEO 知道
 *     要不要提示用户 retry
 *
 * 拆成独立模块（而非 runtime 内部 helper）是为了可测：runtime 顶层 import 了
 * electron / deepagents / langgraph，单元测试不便加载；本模块只依赖 better-sqlite3
 * 风格的 db 接口，可注入 recording mock。
 */

import type {getDb} from '../../db/connection.ts';
import {getTodos} from './v2/projectStore.ts';
import type {ProjectTodo} from '@/types/domain';

type Db = ReturnType<typeof getDb>;

/** 未完成 task 的状态白名单（对齐 T4 recovery 范围）。 */
// #124/T4: 'waiting_approval' 已从 TaskStatus 退役（从未被任何代码写过）。
export const PENDING_TASK_STATUSES = [
  'running',
  'waiting_user_input',
  'paused',
  'retrying',
  'failed',
] as const;

/** 单条未完成 task 的可见字段。 */
export interface PendingTaskRow {
  id: number;
  title: string;
  status: string;
  current_objective: string | null;
  last_action: string | null;
}

/**
 * 只读扫项目的未完成 task + Store todos，返回 preamble 文本（含 XML 包裹段）。
 *
 * preamble 由两段组成：
 *   1. `<pending_tasks>`：未完成的 agent_tasks（running / waiting_user_input / failed）
 *   2. `<project_todos>`：Store todos（agent 主观规划）—— #183 新增
 *
 * 两段都空 → 返回空串（防御性吞错，绝不阻断 agent 启动）。
 *
 * @param projectId 缺省时返回空串（无项目上下文）
 * @param db better-sqlite3 风格 db 实例（测试可注入 mock）
 */
export function buildPendingTasksPreamble(projectId: number | undefined, db: Db): string {
  if (projectId === undefined) return '';

  const tasksSegment = buildTasksSegment(projectId, db);
  const todosSegment = buildTodosSegment(projectId, db);

  return tasksSegment + todosSegment;
}

/**
 * 扫未完成 agent_tasks——保留原 v1 语义（stuck / failed / waiting_user_input 提示）。
 */
function buildTasksSegment(projectId: number, db: Db): string {
  try {
    const rows = db
      .prepare(
        `SELECT id, title, status, current_objective, last_action
         FROM agent_tasks
         WHERE project_id = ?
           AND status IN (${PENDING_TASK_STATUSES.map(() => '?').join(', ')})
         ORDER BY updated_at DESC
         LIMIT 5`,
      )
      .all(projectId, ...PENDING_TASK_STATUSES) as PendingTaskRow[];
    if (rows.length === 0) return '';
    const lines = rows.map(
      (r) =>
        `  · task #${r.id}「${r.title}」status=${r.status}${r.current_objective ? `，目标：${r.current_objective}` : ''}`,
    );
    return `<pending_tasks project_id="${projectId}">\n当前项目有以下未完成任务，仅作上下文参考（不自动恢复，用户主动要求时再处理）：\n${lines.join('\n')}\n</pending_tasks>\n\n`;
  } catch (err) {
    console.warn('[pendingTasksContext] buildTasksSegment failed:', err);
    return '';
  }
}

/**
 * 读 Store todos（#183 / Phase B3 新增）。
 *
 * Store todos 是 agent 主观规划——step（GEOFlow 阶段）/ mode（workflow/skipped）/
 * status（pending/in_progress/completed）/ artifactId。CEO 看到这段才知道"上次规划到
 * 哪一步""哪些阶段被跳过""哪篇文章的 todo 已经标 completed 但还没落盘"。
 *
 * todos 为空 → 返回空串（新项目 / 尚未规划）。
 */
function buildTodosSegment(projectId: number, db: Db): string {
  try {
    const todos = getTodos(projectId, db);
    if (todos.length === 0) return '';
    const lines = todos.map((t) => formatTodoLine(t));
    return `<project_todos project_id="${projectId}">\n上次规划的状态地图（你主观意图的持久化，用作锚点避免重复派 subagent 或漏步）：\n${lines.join('\n')}\n</project_todos>\n\n`;
  } catch (err) {
    console.warn('[pendingTasksContext] buildTodosSegment failed:', err);
    return '';
  }
}

/** 单条 todo 渲染为一行（含扩展字段：step / mode / artifactId）。 */
function formatTodoLine(t: ProjectTodo): string {
  const parts: string[] = [`status=${t.status}`];
  if (t.step) parts.push(`step=${t.step}`);
  if (t.mode) parts.push(`mode=${t.mode}`);
  if (t.artifactId !== undefined) parts.push(`artifactId=${t.artifactId}`);
  if (t.artifactType) parts.push(`type=${t.artifactType}`);
  const meta = parts.join('，');
  return `  ·「${t.content}」${meta}${t.notes ? `（备注：${t.notes}）` : ''}`;
}
