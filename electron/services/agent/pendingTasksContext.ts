/**
 * pendingTasksContext.ts
 *
 * #144/T2-c：只读扫项目的未完成 task，构造一段 preamble 文本注入 CEO context。
 *
 * 设计目标：让 agent "知道" 项目里有未完成任务（用户说"接着改那篇"时 agent 能找到
 * 上下文），**不自动恢复**——恢复归 T4。状态白名单对齐 T4 recovery 需求，本 spec 只
 * 铺只读发现能力。
 *
 * 拆成独立模块（而非 runtime 内部 helper）是为了可测：runtime 顶层 import 了
 * electron / deepagents / langgraph，单元测试不便加载；本模块只依赖 better-sqlite3
 * 风格的 db 接口，可注入 recording mock。
 */

import type {getDb} from '../../db/connection.ts';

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
 * 只读扫项目的未完成 task，返回 preamble 文本（含 `<pending_tasks>` XML 包裹段）。
 * 无未完成 task / projectId 缺省 / DB 抛错 → 返回空串（防御性吞错，绝不阻断 agent 启动）。
 */
export function buildPendingTasksPreamble(projectId: number | undefined, db: Db): string {
  if (projectId === undefined) return '';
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
    console.warn('[pendingTasksContext] buildPendingTasksPreamble failed:', err);
    return '';
  }
}
