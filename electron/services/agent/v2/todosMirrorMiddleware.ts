/**
 * todosMirrorMiddleware.ts
 *
 * #179/T4 (ADR-0002 约束 ① 守卫层): 双向镜像 graph-state todos ↔ Store todos。
 *
 * T1 §1.2「middleware 守卫层 1'」落地——两条镜像规则：
 *   (i) **agent 调 write_todos → 守卫拦截 → Store.put 扩展 schema**
 *       native write_todos 只写 graph state 三字段 {content,status,notes}；
 *       守卫在 wrapToolCall 后读新 todos，镜像到 project_todos 表，**保留扩展字段**
 *       （step/mode/artifactId/artifactType——按 content 匹配旧 Store 行继承）
 *   (ii) **工具写 artifact 后 → 注入 system message 提醒 CEO write_todos 标 done**
 *        commit_article 等写入类工具执行后注入提醒（软提醒非硬写——D 模式自由意志）
 *
 * 用 langchain 原生 `createMiddleware` + `wrapToolCall` hook（不自造 LangGraph 原语）。
 *
 * 守卫的写入类工具清单（T1 §3.1 / T2 §5.1）：
 *   - commit_article → 提醒标 article todo completed + 填 artifactId（+ patchTodoByArtifact 回填）
 *   - execute_publish → 提醒标 publish todo completed（Phase D）
 *   - apply_review_decision → 提醒标 review todo completed（Phase C）
 *
 * 骨架期只接 commit_article + write_todos，其余写入工具 Phase B-D 补。
 *
 * 见 docs/adr/0002-deepagents-replatform.md 约束 ① +
 *     docs/wayfinder/175/T1-resolution.md §1.2 + T4-resolution.md §1.1。
 */

import {createMiddleware} from 'langchain';
import {Command} from '@langchain/langgraph';
import {SystemMessage} from '@langchain/core/messages';
import {getDb} from '../../../db/connection.ts';
import {patchTodoByArtifact, getTodos, putTodos} from './projectStore.ts';
import type {ProjectTodo} from '@/types/domain';

/** write_todos 工具的 args 形态（native deepagents TodoListMiddleware）。 */
interface WriteTodosArgs {
  todos?: Array<{content: string; status?: 'pending' | 'in_progress' | 'completed'; notes?: string}>;
}

/**
 * 写入类工具 → 提醒模板。
 * 占位符在 wrapToolCall 里替换为真实 args / artifactId。
 */
const REMINDERS: Record<string, (args: Record<string, unknown>, artifactId?: number) => string> = {
  commit_article: (args, artifactId) =>
    `你刚调了 commit_article（projectId=${args.projectId}, articleType=${args.articleType}${
      artifactId ? `, artifactId=${artifactId}` : ''
    }）。请立即 write_todos 把对应 article todo 标 completed 并填上 artifactId${artifactId ? `=${artifactId}` : ''}。`,
};

/**
 * 镜像 write_todos 的 native 三字段到 Store，保留扩展字段。
 *
 * 策略：按 content 匹配旧 Store 行——命中则继承 step/mode/artifactId/artifactType，
 * 未命中（新 todo）则扩展字段留空。updatedAt 刷新。这实现了 T1 §1.2 规则 (i)：
 * 「agent 调 write_todos → 守卫拦截 → Store.put 扩展 schema（保留 step/mode/artifactId
 * 不变，只更新 content/status/notes/updatedAt）」。
 */
function mirrorWriteTodosToStore(
  projectId: number,
  newTodos: WriteTodosArgs['todos'] | undefined,
  db: ReturnType<typeof getDb>,
): void {
  if (!newTodos || newTodos.length === 0) return;
  const existing = getTodos(projectId, db);
  const existingByContent = new Map(existing.map((t) => [t.content, t]));

  const merged: ProjectTodo[] = newTodos.map((n) => {
    const old = existingByContent.get(n.content);
    const now = new Date().toISOString();
    return {
      content: n.content,
      status: n.status ?? 'pending',
      notes: n.notes,
      // 继承扩展字段（旧 todo 已有的 step/mode/artifactId/artifactType 不变）
      step: old?.step,
      mode: old?.mode,
      artifactId: old?.artifactId,
      artifactType: old?.artifactType,
      updatedAt: now,
    };
  });

  putTodos(projectId, merged, db);
}

/**
 * 创建 todosMirror 中间件。
 *
 * @param options.dbContext 可选 DB 注入（测试用）。默认走 getDb()。
 * @param options.projectId 必填——Store 按 project 命名空间持久化。
 */
export function createTodosMirrorMiddleware(options: {
  dbContext?: ReturnType<typeof getDb>;
  projectId?: number;
} = {}) {
  const getDbCtx = () => options.dbContext ?? getDb();

  return createMiddleware({
    name: 'todosMirrorMiddleware',

    wrapToolCall: async (request, handler) => {
      const toolName = request.toolCall.name;
      const args = (request.toolCall.args ?? {}) as Record<string, unknown>;

      // —— 规则 (i)：write_todos → 镜像到 Store（保留扩展字段）——
      // 先执行 handler（让 graph state 更新），再镜像到 Store。
      if (toolName === 'write_todos' && typeof options.projectId === 'number') {
        const result = await handler(request);
        try {
          mirrorWriteTodosToStore(options.projectId, (args as WriteTodosArgs).todos, getDbCtx());
        } catch (err) {
          // Store 写失败不阻塞 graph——守卫层是 best-effort 镜像。
          console.warn('[todosMirrorMiddleware] mirrorWriteTodosToStore failed:', err);
        }
        return result;
      }

      // —— 规则 (ii)：写入类工具 → 注入提醒 + 回填 todo ——
      // 先执行工具——守卫层是「写后提醒」而非「写前拦截」。
      const result = await handler(request);
      const reminderFn = REMINDERS[toolName];
      if (!reminderFn) {
        return result; // 非写入类工具，直接返回。
      }

      // commit_article 后回填 todo：尝试 patch project_todos 中对应 article todo。
      let artifactId: number | undefined;
      if (toolName === 'commit_article') {
        try {
          const parsed = typeof result === 'string' ? JSON.parse(result) : result;
          artifactId = (parsed as {artifactId?: number})?.artifactId;
          if (artifactId && typeof args.projectId === 'number') {
            patchTodoByArtifact(args.projectId, artifactId, {
              status: 'completed',
              updatedAt: new Date().toISOString(),
            }, getDbCtx());
          }
        } catch {
          // 解析失败 / DB 写失败不阻塞工具调用——守卫层是 best-effort 提醒。
        }
      }

      // 注入 system message 提醒 CEO write_todos 同步状态。
      // 用 Command({update}) 走 graph reducers，messages 是 additive（不替换）。
      const reminder = reminderFn(args, artifactId);
      return new Command({
        update: {messages: [new SystemMessage(reminder)]},
      });
    },
  });
}
