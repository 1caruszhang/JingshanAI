/**
 * readProjectState.ts
 *
 * #179/T4 (ADR-0002 约束 ③): v2 CEO 工具——读取项目状态 + 状态地图。
 *
 * T1 §3.1「状态读取类」4 个 tool 之一。合并现 v1 的 project_detail 读取语义 +
 * 把 Store todos 一并返回（让 CEO 一眼看到「上次打算做什么」）。
 *
 * 这是纯读 tool——无副作用、无 HITL、Zod 严格。
 */

import {tool} from '@langchain/core/tools';
import {z} from 'zod';
import {getDb} from '../../../../db/connection.ts';
import {getTodos} from '../projectStore.ts';

const readProjectStateSchema = z.object({
  projectId: z.number().int().positive().describe('项目 ID'),
});

/**
 * `read_project_state` 工具——查看项目概览 + 状态地图。
 *
 * 返回：{project, stats, todos}。
 *  - project: 基本信息（name/industry/region/domain/status）
 *  - stats: confirmedFacts / candidateFacts / articleCount / knowledgeCount
 *  - todos: ProjectTodo[]（agent 主观意图，T1 §1.1 Store 长期层）
 *
 * CEO 每次对话开头调用本工具读状态地图锚点（ADR-0002 约束 ①）。
 */
export const readProjectStateTool = tool(
  ({projectId}) => {
    const db = getDb();

    const project = db
      .prepare(
        `SELECT id, name, description, industry, region, domain, status, created_at, updated_at
         FROM projects WHERE id = ?`,
      )
      .get(projectId) as Record<string, unknown> | undefined;

    if (!project) {
      return JSON.stringify({error: `项目 ID ${projectId} 不存在`});
    }

    const confirmedFacts = (
      db
        .prepare(
          `SELECT COUNT(*) as count FROM enterprise_facts WHERE project_id = ? AND status = 'confirmed'`,
        )
        .get(projectId) as {count: number}
    ).count;
    const candidateFacts = (
      db
        .prepare(
          `SELECT COUNT(*) as count FROM enterprise_facts WHERE project_id = ? AND status = 'candidate'`,
        )
        .get(projectId) as {count: number}
    ).count;
    const articleCount = (
      db
        .prepare(
          `SELECT COUNT(*) as count FROM agent_artifacts WHERE project_id = ? AND artifact_type != 'agent_response'`,
        )
        .get(projectId) as {count: number}
    ).count;
    const knowledgeCount = (
      db
        .prepare(`SELECT COUNT(*) as count FROM knowledge_entries WHERE project_id = ?`)
        .get(projectId) as {count: number}
    ).count;

    const todos = getTodos(projectId, db);

    return JSON.stringify(
      {
        project,
        stats: {confirmedFacts, candidateFacts, articleCount, knowledgeCount},
        todos,
      },
      null,
      2,
    );
  },
  {
    name: 'read_project_state',
    description: `查看项目概览状态 + 状态地图（agent 主观规划 todos）。返回项目基本信息、统计数据（已确认/待确认事实数、文章数、知识条目数）和 ProjectTodo[]（上次打算做什么）。**每次对话开头必须先调本工具读状态地图锚点**。`,
    schema: readProjectStateSchema,
  },
);
