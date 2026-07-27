/**
 * reaper.test.ts
 *
 * #124/T4: reaper 兜底回收测试。
 *
 * 测试策略：注入 mock db（内存 task + artifact + meta 行）+ 注入 mock redispatch
 * （避免真跑 executeArticlePipeline）。覆盖：
 *   - scanStuckTasks 阈值判定（heartbeat < cutoff / NULL fallback updated_at / 活跃态过滤）
 *   - reapTask 按 origin 分流（IPC 自动重派 / IPC 预算耗尽 / agent 标 failed / input 不可重建降级）
 *   - runReaperPass 汇总 + 单 task 失败不阻断
 *   - rebuildPipelineInput 从 meta 重建（ranking/support 路径）
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {
  scanStuckTasks,
  reapTask,
  runReaperPass,
  rebuildPipelineInput,
  HEARTBEAT_STUCK_THRESHOLD_MS,
} from '../reaper.ts';

/** mock db：持有 task + artifact + meta 内存行。 */
interface MockTask {
  id: number;
  status: string;
  origin: string;
  attempt_count: number;
  max_retry_count: number;
  last_heartbeat_at: string | null;
  updated_at: string;
  project_id: number | null;
  user_goal: string;
}

interface MockArtifact {
  id: number;
  task_id: number | null;
  artifact_type: string;
  project_id: number | null;
  status: string;
  review_status: string;
  updated_at?: string;
}

interface MockMeta {
  artifact_id: number;
  project_id: number | null;
  article_strategy_type: string | null;
  support_article_type: string | null;
  target_question: string | null;
}

function makeDb(opts: {
  tasks?: MockTask[];
  artifacts?: MockArtifact[];
  metas?: MockMeta[];
}) {
  const tasks = opts.tasks ? [...opts.tasks] : [];
  const artifacts = opts.artifacts ? [...opts.artifacts] : [];
  const metas = opts.metas ? [...opts.metas] : [];

  return {
    tasks,
    artifacts,
    metas,
    prepare(sql: string) {
      return {
        get: (...args: unknown[]) => {
          // scanStuckTasks 不用 get，这里覆盖其他路径
          if (/SELECT status FROM agent_tasks/.test(sql)) {
            // transitionTask.getCurrentStatus
            const id = args[0] as number;
            const t = tasks.find((x) => x.id === id);
            if (!t) return undefined;
            return {status: t.status};
          }
          if (/SELECT\s+attempt_count,\s*max_retry_count/.test(sql)) {
            const id = args[0] as number;
            const t = tasks.find((x) => x.id === id);
            if (!t) return undefined;
            return {attempt_count: t.attempt_count, max_retry_count: t.max_retry_count};
          }
          if (/SELECT origin FROM agent_tasks/.test(sql)) {
            const id = args[0] as number;
            const t = tasks.find((x) => x.id === id);
            if (!t) return undefined;
            return {origin: t.origin};
          }
          if (/SELECT id FROM agent_artifacts WHERE task_id/.test(sql)) {
            const taskId = args[0] as number;
            const a = artifacts.find((x) => x.task_id === taskId && x.artifact_type === 'article');
            return a ? {id: a.id} : undefined;
          }
          if (/SELECT status, review_status FROM agent_artifacts/.test(sql)) {
            // articleWorkflowService.transitionArticle.getCurrentState
            const id = args[0] as number;
            const a = artifacts.find((x) => x.id === id);
            if (!a) return undefined;
            return {status: a.status, review_status: a.review_status};
          }
          if (/SELECT project_id FROM agent_artifacts/.test(sql)) {
            // transitionArticle 写 article_reviews 时查 project_id
            const id = args[0] as number;
            const a = artifacts.find((x) => x.id === id);
            return a ? {project_id: a.project_id ?? 0} : undefined;
          }
          if (/SELECT\s+t\.project_id/.test(sql)) {
            // rebuildPipelineInput 的 JOIN 查询
            const taskId = args[0] as number;
            const t = tasks.find((x) => x.id === taskId);
            if (!t) return undefined;
            const a = artifacts.find((x) => x.task_id === taskId && x.artifact_type === 'article');
            const m = a ? metas.find((x) => x.artifact_id === a.id) : undefined;
            return {
              projectId: t.project_id,
              targetQuestion: m?.target_question ?? null,
              strategy: m?.article_strategy_type ?? null,
              supportArticleType: m?.support_article_type ?? null,
            };
          }
          return undefined;
        },
        all: (...args: unknown[]) => {
          // scanStuckTasks 的查询
          if (/FROM agent_tasks t\s+WHERE t\.status IN/.test(sql)) {
            // #124/T4 code-review 修复后：ACTIVE_TASK_STATUSES 只剩 3 个（删了 waiting_user_input）
            // args 头 3 个是 ACTIVE_TASK_STATUSES，第 4 个是 heartbeat cutoff，第 5 个是 updated_at cutoff
            const hbCutoff = args[3] as string;
            const updCutoff = args[4] as string;
            return tasks
              .filter((t) => {
                const activeStatuses = ['running', 'paused', 'retrying'];
                if (!activeStatuses.includes(t.status)) return false;
                if (t.last_heartbeat_at !== null) {
                  return t.last_heartbeat_at < hbCutoff;
                }
                return t.updated_at < updCutoff;
              })
              .map((t) => {
                const a = artifacts.find((x) => x.task_id === t.id && x.artifact_type === 'article');
                return {
                  taskId: t.id,
                  status: t.status,
                  origin: t.origin,
                  attemptCount: t.attempt_count,
                  maxRetryCount: t.max_retry_count,
                  artifactId: a?.id ?? null,
                };
              })
              .sort((a, b) => a.taskId - b.taskId);
          }
          return [];
        },
        run: (...args: unknown[]) => {
          // UPDATE agent_tasks: 改 status / attempt_count / last_heartbeat_at
          // UPDATE agent_artifacts: 改 status
          // INSERT article_reviews: 忽略（safeTransition 内部）
          if (/UPDATE agent_tasks SET/.test(sql)) {
            const id = args[args.length - 1] as number;
            const t = tasks.find((x) => x.id === id);
            if (t) {
              if (/status\s*=\s*\?/.test(sql)) {
                // 从 SET 子句提取 status 占位位置——简化：找第一个 ? 是 status
                t.status = args[0] as string;
              }
              if (/attempt_count = attempt_count \+ 1/.test(sql)) {
                t.attempt_count += 1;
              }
              t.updated_at = new Date().toISOString();
            }
            return {changes: 1};
          }
          if (/UPDATE agent_artifacts SET/.test(sql)) {
            const id = args[args.length - 1] as number;
            const a = artifacts.find((x) => x.id === id);
            if (a) {
              // 解析 SET 子句列序
              const setClause = sql.split('WHERE')[0];
              const colOrder: string[] = [];
              const re = /(\w+)\s*=\s*\?/g;
              let m: RegExpExecArray | null;
              while ((m = re.exec(setClause)) !== null) colOrder.push(m[1]);
              // updated_at 总在第一个；其后按 colOrder 顺序
              // args[0]=updated_at 值，其后按 colOrder
              let argIdx = 0;
              for (const col of colOrder) {
                const val = args[argIdx];
                argIdx++;
                if (col === 'status') a.status = val as string;
                else if (col === 'review_status') a.review_status = val as string;
              }
              a.updated_at = new Date().toISOString();
            }
            return {changes: 1};
          }
          if (/UPDATE article_artifacts_meta SET/.test(sql)) {
            // transitionArticle 镜像同步——测试不验证
            return {changes: 1};
          }
          if (/INSERT INTO article_reviews/.test(sql)) {
            return {lastInsertRowid: 1, changes: 1};
          }
          return {changes: 0};
        },
      };
    },
    transaction<T>(fn: () => T): () => T {
      return () => fn();
    },
  } as unknown as ReturnType<typeof import('../../../db/connection').getDb>;
}

// 固定 now 让测试稳定
const NOW = new Date('2026-07-26T12:00:00Z');
const OLD = new Date(NOW.getTime() - HEARTBEAT_STUCK_THRESHOLD_MS - 60_000).toISOString(); // 6 分钟前
const RECENT = new Date(NOW.getTime() - 60_000).toISOString(); // 1 分钟前

// ── scanStuckTasks ───────────────────────────────────────────────────────────

describe('scanStuckTasks — 阈值判定', () => {
  it('heartbeat < cutoff 视为 stuck', () => {
    const db = makeDb({
      tasks: [{
        id: 1, status: 'running', origin: 'ipc', attempt_count: 0, max_retry_count: 3,
        last_heartbeat_at: OLD, updated_at: OLD, project_id: 1, user_goal: 'g',
      }],
    });
    const stuck = scanStuckTasks({db, now: () => NOW});
    assert.equal(stuck.length, 1);
    assert.equal(stuck[0].taskId, 1);
  });

  it('heartbeat = NULL fallback 用 updated_at', () => {
    const db = makeDb({
      tasks: [{
        id: 2, status: 'running', origin: 'ipc', attempt_count: 0, max_retry_count: 3,
        last_heartbeat_at: null, updated_at: OLD, project_id: 1, user_goal: 'g',
      }],
    });
    const stuck = scanStuckTasks({db, now: () => NOW});
    assert.equal(stuck.length, 1);
    assert.equal(stuck[0].taskId, 2);
  });

  it('活跃但 heartbeat 近期 touch 不算 stuck', () => {
    const db = makeDb({
      tasks: [{
        id: 3, status: 'running', origin: 'ipc', attempt_count: 0, max_retry_count: 3,
        last_heartbeat_at: RECENT, updated_at: RECENT, project_id: 1, user_goal: 'g',
      }],
    });
    const stuck = scanStuckTasks({db, now: () => NOW});
    assert.equal(stuck.length, 0);
  });

  it('终态（completed/failed）不扫', () => {
    const db = makeDb({
      tasks: [
        {id: 4, status: 'completed', origin: 'ipc', attempt_count: 0, max_retry_count: 3,
         last_heartbeat_at: OLD, updated_at: OLD, project_id: 1, user_goal: 'g'},
        {id: 5, status: 'failed', origin: 'ipc', attempt_count: 0, max_retry_count: 3,
         last_heartbeat_at: OLD, updated_at: OLD, project_id: 1, user_goal: 'g'},
      ],
    });
    const stuck = scanStuckTasks({db, now: () => NOW});
    assert.equal(stuck.length, 0);
  });

  it('#124/T4 code-review 修复：waiting_user_input 不扫（HITL 中断态等人，不是 stuck）', () => {
    // 即使 heartbeat 过期，HITL 中断态任务也不应被 reap——用户可能在长时间思考审批
    const db = makeDb({
      tasks: [{
        id: 7, status: 'waiting_user_input', origin: 'agent', attempt_count: 0, max_retry_count: 3,
        last_heartbeat_at: OLD, updated_at: OLD, project_id: 1, user_goal: 'g',
      }],
    });
    const stuck = scanStuckTasks({db, now: () => NOW});
    assert.equal(stuck.length, 0, 'waiting_user_input 不应被 reaper 扫到');
  });

  it('关联 artifact 查询正确（article 类型 + 最近一条）', () => {
    const db = makeDb({
      tasks: [{
        id: 6, status: 'running', origin: 'ipc', attempt_count: 0, max_retry_count: 3,
        last_heartbeat_at: OLD, updated_at: OLD, project_id: 1, user_goal: 'g',
      }],
      artifacts: [
        {id: 100, task_id: 6, artifact_type: 'agent_response', project_id: 1, status: 'completed', review_status: 'pending'},
        {id: 101, task_id: 6, artifact_type: 'article', project_id: 1, status: 'generating', review_status: 'pending'},
      ],
    });
    const stuck = scanStuckTasks({db, now: () => NOW});
    assert.equal(stuck.length, 1);
    assert.equal(stuck[0].artifactId, 101);
  });
});

// ── reapTask — origin 分流 ─────────────────────────────────────────────────

describe('reapTask — origin 分流', () => {
  it('origin=ipc + 预算未耗尽 → 直接 failed（不再自动重派，避免反复生成垃圾稿件）', async () => {
    const db = makeDb({
      tasks: [{
        id: 1, status: 'running', origin: 'ipc', attempt_count: 0, max_retry_count: 3,
        last_heartbeat_at: OLD, updated_at: OLD, project_id: 1, user_goal: 'g',
      }],
      artifacts: [{
        id: 100, task_id: 1, artifact_type: 'article', project_id: 1,
        status: 'generating', review_status: 'pending',
      }],
      metas: [{
        artifact_id: 100, project_id: 1, article_strategy_type: 'ranking_article',
        support_article_type: null, target_question: 'Q1',
      }],
    });

    const result = await reapTask(1, {db});

    // 新策略：不再自动重派，统一标 failed
    assert.equal(result.action, 'failed_budget_exhausted');
    const t = (db as any).tasks.find((x: MockTask) => x.id === 1);
    assert.equal(t.status, 'failed');
    // attempt_count 不再自增（没有重派动作）
    assert.equal(t.attempt_count, 0);
    // 旧 artifact 终态化
    const a = (db as any).artifacts.find((x: MockArtifact) => x.id === 100);
    assert.equal(a.status, 'failed');
  });

  it('origin=ipc + 预算耗尽 → failed', async () => {
    const db = makeDb({
      tasks: [{
        id: 2, status: 'running', origin: 'ipc', attempt_count: 3, max_retry_count: 3,
        last_heartbeat_at: OLD, updated_at: OLD, project_id: 1, user_goal: 'g',
      }],
      artifacts: [{
        id: 200, task_id: 2, artifact_type: 'article', project_id: 1,
        status: 'generating', review_status: 'pending',
      }],
    });

    const result = await reapTask(2, {db});

    assert.equal(result.action, 'failed_budget_exhausted');
    const t = (db as any).tasks.find((x: MockTask) => x.id === 2);
    assert.equal(t.status, 'failed');
  });

  it('origin=agent → 直接 failed（不重派，靠 pendingTasksContext 给上下文）', async () => {
    const db = makeDb({
      tasks: [{
        id: 3, status: 'running', origin: 'agent', attempt_count: 0, max_retry_count: 3,
        last_heartbeat_at: OLD, updated_at: OLD, project_id: 1, user_goal: 'g',
      }],
    });

    const result = await reapTask(3, {db});

    assert.equal(result.action, 'failed_agent_origin');
    const t = (db as any).tasks.find((x: MockTask) => x.id === 3);
    assert.equal(t.status, 'failed');
  });

  // #184 / Phase B4：按钮起的 chat 任务（origin='ipc-button'，T3 §2.2）与 origin='agent'
  // 同走 failed_agent_origin 分支——都是非确定性 agent task，stuck 时靠 retry IPC 恢复，
  // 不重派 pipeline（pipeline 退役后 origin='ipc' 分支自然消亡）。
  it('origin=ipc-button → 与 agent 同走 failed_agent_origin 分支（T3 §2.2）', async () => {
    const db = makeDb({
      tasks: [{
        id: 4, status: 'running', origin: 'ipc-button', attempt_count: 0, max_retry_count: 3,
        last_heartbeat_at: OLD, updated_at: OLD, project_id: 1, user_goal: '为项目 1 生成一篇排行榜文章',
      }],
    });

    const result = await reapTask(4, {db});

    assert.equal(result.action, 'failed_agent_origin');
    const t = (db as any).tasks.find((x: MockTask) => x.id === 4);
    assert.equal(t.status, 'failed');
  });
});

// ── rebuildPipelineInput ────────────────────────────────────────────────────

describe('rebuildPipelineInput — 从 meta 重建', () => {
  it('strategy=ranking_article → articleType=ranking', () => {
    const db = makeDb({
      tasks: [{id: 1, status: 'running', origin: 'ipc', attempt_count: 0, max_retry_count: 3,
               last_heartbeat_at: OLD, updated_at: OLD, project_id: 1, user_goal: 'g'}],
      artifacts: [{id: 100, task_id: 1, artifact_type: 'article', project_id: 1,
                   status: 'generating', review_status: 'pending'}],
      metas: [{artifact_id: 100, project_id: 1, article_strategy_type: 'ranking_article',
               support_article_type: null, target_question: 'Q'}],
    });
    const input = rebuildPipelineInput(1, db);
    assert.deepEqual(input, {projectId: 1, articleType: 'ranking', targetQuestion: 'Q'});
  });

  it('strategy=support_article + supportArticleType=news → articleType=news', () => {
    const db = makeDb({
      tasks: [{id: 2, status: 'running', origin: 'ipc', attempt_count: 0, max_retry_count: 3,
               last_heartbeat_at: OLD, updated_at: OLD, project_id: 2, user_goal: 'g'}],
      artifacts: [{id: 200, task_id: 2, artifact_type: 'article', project_id: 2,
                   status: 'generating', review_status: 'pending'}],
      metas: [{artifact_id: 200, project_id: 2, article_strategy_type: 'support_article',
               support_article_type: 'news', target_question: 'Q'}],
    });
    const input = rebuildPipelineInput(2, db);
    assert.deepEqual(input, {projectId: 2, articleType: 'news', targetQuestion: 'Q'});
  });

  it('strategy=support_article 但 supportArticleType 缺 → null', () => {
    const db = makeDb({
      tasks: [{id: 3, status: 'running', origin: 'ipc', attempt_count: 0, max_retry_count: 3,
               last_heartbeat_at: OLD, updated_at: OLD, project_id: 3, user_goal: 'g'}],
      artifacts: [{id: 300, task_id: 3, artifact_type: 'article', project_id: 3,
                   status: 'generating', review_status: 'pending'}],
      metas: [{artifact_id: 300, project_id: 3, article_strategy_type: 'support_article',
               support_article_type: null, target_question: 'Q'}],
    });
    const input = rebuildPipelineInput(3, db);
    assert.equal(input, null);
  });

  it('无 artifact → null', () => {
    const db = makeDb({
      tasks: [{id: 4, status: 'running', origin: 'ipc', attempt_count: 0, max_retry_count: 3,
               last_heartbeat_at: OLD, updated_at: OLD, project_id: 4, user_goal: 'g'}],
    });
    const input = rebuildPipelineInput(4, db);
    assert.equal(input, null);
  });
});

// ── runReaperPass ────────────────────────────────────────────────────────────

describe('runReaperPass — 汇总 + 单 task 失败不阻断', () => {
  it('多 task 并发回收，统一标 failed（不重派）', async () => {
    const db = makeDb({
      tasks: [
        {id: 1, status: 'running', origin: 'ipc', attempt_count: 0, max_retry_count: 3,
         last_heartbeat_at: OLD, updated_at: OLD, project_id: 1, user_goal: 'g'},
        {id: 2, status: 'running', origin: 'agent', attempt_count: 0, max_retry_count: 3,
         last_heartbeat_at: OLD, updated_at: OLD, project_id: 1, user_goal: 'g'},
      ],
      artifacts: [{id: 100, task_id: 1, artifact_type: 'article', project_id: 1,
                   status: 'generating', review_status: 'pending'}],
      metas: [{artifact_id: 100, project_id: 1, article_strategy_type: 'ranking_article',
               support_article_type: null, target_question: 'Q'}],
    });

    const result = await runReaperPass({db, now: () => NOW});

    // 新策略：所有 stuck task 统一标 failed，不再 redispatch
    assert.equal(result.scanned, 2);
    assert.equal(result.failed, 2, '两个 task 都标 failed');
    assert.equal(result.skipped, 0);
    // 旧 artifact 终态化
    const a = (db as any).artifacts.find((x: MockArtifact) => x.id === 100);
    assert.equal(a.status, 'failed');
  });
});
