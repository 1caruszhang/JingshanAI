/**
 * updateWorkflowState.ts
 *
 * #179/T4 (ADR-0002 约束 ① + ③): v2 CEO 工具——更新工作流状态地图。
 *
 * T1 §3.1「状态写入类」tool。把某个 GEOFlow 阶段标为 'workflow'（默认）或
 * 'skipped'（跳过）。CEO 调本工具后应同步调 `write_todos` 更新 todos 的 status。
 *
 * 写库语义（硬约束）：
 *   - patch project_todos 表中 step 匹配的行（mode/status/updatedAt）
 *   - 不绕过 transitionArticle/transitionTask（那些在 commit_article / apply_review_decision
 *     等专用状态机工具内部调）——本工具只动 Store todos
 *
 * 用例：
 *   - 用户说「跳过信源」→ CEO 调本工具 {step:'source', mode:'skipped'} + write_todos 标 skipped
 *   - 用户说「企业资料做完了」→ CEO 调本工具 {step:'brand', status:'completed'}
 */

import {tool} from '@langchain/core/tools';
import {z} from 'zod';
import {getDb} from '../../../../db/connection.ts';
import {patchTodoByStep, getTodos} from '../projectStore.ts';

const updateWorkflowStateSchema = z.object({
  projectId: z.number().int().positive().describe('项目 ID'),
  step: z
    .enum(['brand', 'facts', 'question', 'source', 'article', 'review', 'publish', 'visibility'])
    .describe('要更新的 GEOFlow 阶段'),
  mode: z
    .enum(['workflow', 'skipped'])
    .optional()
    .describe("'workflow'=正常进行（默认） / 'skipped'=跳过该阶段"),
  status: z
    .enum(['pending', 'in_progress', 'completed'])
    .optional()
    .describe('todo 状态（可选）'),
  note: z.string().optional().describe('备注（写入 todo notes）'),
});

/**
 * `update_workflow_state` 工具——更新阶段状态地图。
 *
 * 返回：{ok, updatedCount, todos}（更新后全量 todos，方便 CEO 同步 write_todos）。
 *
 * 若该 step 在 project_todos 表中无对应行（CEO 还没 write_todos 建过），
 * updatedCount=0 且返回提示——CEO 应先 write_todos 建立阶段 todos 再调本工具。
 */
export const updateWorkflowStateTool = tool(
  ({projectId, step, mode, status, note}) => {
    const db = getDb();
    const updatedAt = new Date().toISOString();

    const patch: {status?: 'pending' | 'in_progress' | 'completed'; mode?: 'workflow' | 'skipped'; updatedAt: string} = {
      updatedAt,
    };
    if (status) patch.status = status;
    if (mode) patch.mode = mode;

    const updatedCount = patchTodoByStep(projectId, step, patch, db);

    // 若有 note 且 updatedCount>0，补写 notes（patchTodoByStep 不处理 notes，
    // 单独 UPDATE 保持函数职责单一）。
    if (note && updatedCount > 0) {
      db.prepare(
        `UPDATE project_todos SET notes = ? WHERE project_id = ? AND step = ?`,
      ).run(note, projectId, step);
    }

    const todos = getTodos(projectId, db);

    return JSON.stringify(
      {
        ok: true,
        updatedCount,
        todos,
        hint:
          updatedCount === 0
            ? `step='${step}' 在 project_todos 无对应行——先 write_todos 建立阶段 todos`
            : undefined,
      },
      null,
      2,
    );
  },
  {
    name: 'update_workflow_state',
    description: `更新工作流阶段状态地图（Store todos）。把某 GEOFlow 阶段标为 workflow/skipped 或更新 status。**跳步场景必用**——用户说「跳过信源」时调 {step:'source', mode:'skipped'} + 同步 write_todos 标 skipped。返回更新后的全量 todos，便于你同步 write_todos。`,
    schema: updateWorkflowStateSchema,
  },
);
