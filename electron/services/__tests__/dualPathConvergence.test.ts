/**
 * dualPathConvergence.test.ts
 *
 * #146/T2-e: 双路径收敛的端到端集成验收。
 *
 * T2-a/b/c/d 把 ContentAgent 与 IPC service 收敛为同一个 executeArticlePipeline 的
 * 两个入口（GEOFlow 哲学）。各子票的单测覆盖了每个 seam 的 isolated 行为；本文件
 * 把这些 seam **组合**起来，锁定深度 2 收敛的不变量——这是 spec #141 最强调、也最
 * 容易在后续重构中悄悄破裂的语义：
 *
 *   - 跨入口任务可见：IPC 自建的 task（origin='ipc'）与 agent 起的 task
 *     （origin='agent'）在同一份 pending-task 扫描里混排出现（Tasks 面板契约 ω）。
 *   - 跨入口状态机推进（接管）：agent 入口产出的 artifact（task_id 指向 agent task）
 *     能被 IPC 入口的 transitionArticle 推进 review_status；反之亦然。状态机对 origin
 *     完全无感——这是"深度 2"的核心承诺（spec §Solution）。
 *   - task:artifact = 1:N：一个 agent task 连续 commit 多篇不同类型文章，产出 N 个
 *     artifact 都挂同一 task_id，每个 artifact 独立走审核链。
 *
 * 测试策略（对齐 #50 + articlePipelineService.test.ts 的 mock db 范式）：
 *   - 用一个**有状态**的内存 mock db 模拟 agent_tasks / agent_artifacts / article_reviews
 *     三张表的行生命周期（区别于单测里的 recording-only mock，这里要支持 SELECT 回读）。
 *   - 组合真实导出函数：ensurePipelineTask / executeCommitArticle / transitionArticle /
 *     buildPendingTasksPreamble，pipelineFn 注入写同一份内存 db 的轻量 mock。
 *   - 不触真实 SQLite / Electron / LLM。
 *
 * 本文件是 #146 acceptance criteria 中的"端到端冒烟"三场景的代码级落地——把 UI 点击
 * 流程压缩为 seam 组合，锁死跨入口不变量。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {ensurePipelineTask, type ExecuteArticlePipelineInput} from '../article/articlePipelineService.ts';
import {transitionArticle} from '../article/articleWorkflowService.ts';
import {executeCommitArticle} from '../agent/contentAgent.ts';
import {buildPendingTasksPreamble} from '../agent/pendingTasksContext.ts';
import type {getDb} from '../../db/connection.ts';

type Db = ReturnType<typeof getDb>;

// ── 有状态内存 mock db ────────────────────────────────────────────────────────

interface TaskRow {
  id: number;
  project_id: number;
  title: string;
  status: string;
  origin: string;
  current_objective: string | null;
  last_action: string | null;
  updated_at: string;
  completed_at: string | null;
}

interface ArtifactRow {
  id: number;
  project_id: number;
  task_id: number | null;
  status: string;
  review_status: string;
  updated_at: string;
}

interface ReviewRow {
  artifact_id: number;
  project_id: number;
  review_type: string;
  reviewer: string;
  passed: number;
  review_json: string;
}

interface MemoryDbState {
  tasks: Map<number, TaskRow>;
  artifacts: Map<number, ArtifactRow>;
  reviews: ReviewRow[];
}

/**
 * 有状态 mock db：模拟 better-sqlite3 的 prepare/get/all/run + transaction，
 * 把 SQL 路由到三张内存表。SQL 解析用正则识别语句类型——覆盖被测函数实际会发出
 * 的语句（INSERT/UPDATE/SELECT on agent_tasks / agent_artifacts / article_reviews）。
 *
 * nextTaskId / nextArtifactId：自增主键，模拟 SQLite lastInsertRowid。
 */
function makeMemoryDb(opts: {nextTaskId?: number; nextArtifactId?: number} = {}) {
  const state: MemoryDbState = {
    tasks: new Map(),
    artifacts: new Map(),
    reviews: [],
  };
  let taskSeq = opts.nextTaskId ?? 100;
  let artifactSeq = opts.nextArtifactId ?? 1000;

  /** 预置一行 agent task（模拟 CEO runtime 建的 origin='agent' 空壳 task）。 */
  function seedAgentTask(row: Partial<TaskRow> & {id: number; project_id: number}): TaskRow {
    const full: TaskRow = {
      id: row.id,
      project_id: row.project_id,
      title: row.title ?? 'agent task',
      status: row.status ?? 'running',
      origin: row.origin ?? 'agent',
      current_objective: row.current_objective ?? null,
      last_action: row.last_action ?? null,
      updated_at: row.updated_at ?? new Date().toISOString(),
      completed_at: row.completed_at ?? null,
    };
    state.tasks.set(full.id, full);
    if (full.id >= taskSeq) taskSeq = full.id + 1;
    return full;
  }

  const db = {
    prepare(sql: string) {
      return {
        get: (...args: unknown[]) => {
          // SELECT status, review_status FROM agent_artifacts WHERE id = ?
          if (/SELECT status, review_status[\s\S]*FROM agent_artifacts/.test(sql)) {
            const id = args[0] as number;
            const row = state.artifacts.get(id);
            return row
              ? {status: row.status, review_status: row.review_status}
              : undefined;
          }
          // SELECT project_id FROM agent_artifacts WHERE id = ?
          if (/SELECT project_id[\s\S]*FROM agent_artifacts/.test(sql)) {
            const id = args[0] as number;
            const row = state.artifacts.get(id);
            return row ? {project_id: row.project_id} : undefined;
          }
          // SELECT task_id FROM agent_artifacts WHERE id = ?
          // （测试专用查询路径——锁死 task:artifact = 1:N 不变量。生产代码不查
          // task_id 单列，故此分支仅服务于本文件的 1:N 断言。）
          if (/SELECT task_id[\s\S]*FROM agent_artifacts/.test(sql)) {
            const id = args[0] as number;
            const row = state.artifacts.get(id);
            return row ? {task_id: row.task_id} : undefined;
          }
          // ContentAgent precondition: COUNT(*) FROM enterprise_facts WHERE confirmed
          if (/COUNT\(\*\)[\s\S]*enterprise_facts/.test(sql)) {
            return {count: 5}; // 守门通过
          }
          // ContentAgent precondition: question_text FROM question_pools WHERE selected
          if (/question_pools[\s\S]*status = 'selected'/.test(sql)) {
            return {question_text: '锦江开锁哪家强？'};
          }
          return undefined;
        },
        all: (...args: unknown[]) => {
          // buildPendingTasksPreamble: SELECT id,title,status,current_objective,last_action
          // FROM agent_tasks WHERE project_id=? AND status IN (...) ORDER BY updated_at DESC LIMIT 5
          if (/FROM agent_tasks[\s\S]*ORDER BY updated_at DESC/.test(sql)) {
            const projectId = args[0] as number;
            // args[1..] 是状态白名单占位符
            const statuses = (args.slice(1) as unknown[]).filter(
              (s) => typeof s === 'string',
            ) as string[];
            const rows = [...state.tasks.values()]
              .filter(
                (t) =>
                  t.project_id === projectId &&
                  (statuses.length === 0 || statuses.includes(t.status)),
              )
              .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
              .slice(0, 5);
            return rows;
          }
          return [];
        },
        run: (...args: unknown[]) => {
          // INSERT INTO agent_tasks
          if (/INSERT INTO agent_tasks/.test(sql)) {
            const id = taskSeq++;
            // 绑定参数顺序对齐 ensurePipelineTask 的 INSERT：
            // (project_id, title, user_goal, current_objective, last_action)
            // —— title 在 SQL 里写死为「生成文章（type）：问题」格式，origin='ipc' status='running'
            const row: TaskRow = {
              id,
              project_id: args[0] as number,
              title: args[1] as string,
              status: 'running',
              origin: 'ipc',
              current_objective: (args[3] as string) ?? null,
              last_action: (args[4] as string) ?? null,
              updated_at: new Date().toISOString(),
              completed_at: null,
            };
            state.tasks.set(id, row);
            return {lastInsertRowid: id, changes: 1};
          }
          // INSERT INTO agent_artifacts（mock pipeline 发出）
          if (/INSERT INTO agent_artifacts/.test(sql)) {
            const id = artifactSeq++;
            // mock pipeline 的 INSERT 形参：(id, project_id, task_id)
            // —— 见 makeDbWritingPipelineStub
            const manualId = args[0] as number | undefined;
            const projectId = (args[1] ?? args[0]) as number;
            const taskId = (args[2] ?? args[1]) as number | null;
            const realId = manualId ?? id;
            const row: ArtifactRow = {
              id: realId,
              project_id: projectId,
              task_id: taskId,
              status: 'draft', // pipeline step 8 finalize 后
              review_status: 'pending',
              updated_at: new Date().toISOString(),
            };
            state.artifacts.set(realId, row);
            return {lastInsertRowid: realId, changes: 1};
          }
          // UPDATE agent_tasks SET ...
          if (/UPDATE agent_tasks SET/.test(sql)) {
            const id = (args[args.length - 1] as number) ?? -1;
            const row = state.tasks.get(id);
            if (row) {
              // 解析 SET 子句：既匹配 col=?（绑定参数），也匹配 col='字面量'
              // （如 status='failed'，在 failPipelineTask / completePipelineTask 真实 SQL 里出现）。
              // datetime('now') 这种函数调用字面量不匹配 \w+=\?，天然被跳过。
              const setClause = sql.split('WHERE')[0];
              const literalRe = /(\w+)\s*=\s*'([^']*)'/g;
              const placeholderRe = /(\w+)\s*=\s*\?/g;
              const literals = new Map<string, string>();
              let m: RegExpExecArray | null;
              while ((m = literalRe.exec(setClause)) !== null) {
                literals.set(m[1], m[2]);
              }
              const placeholderCols: string[] = [];
              while ((m = placeholderRe.exec(setClause)) !== null) {
                placeholderCols.push(m[1]);
              }
              for (const [col, val] of literals) applyTaskCol(row, col, val);
              placeholderCols.forEach((col, i) => applyTaskCol(row, col, args[i] as string));
              row.updated_at = new Date().toISOString();
            }
            return {changes: rowExists(state, 'tasks', id) ? 1 : 0};
          }
          // UPDATE agent_artifacts SET ...
          if (/UPDATE agent_artifacts SET/.test(sql)) {
            const id = (args[args.length - 1] as number) ?? -1;
            const row = state.artifacts.get(id);
            if (row) {
              const setClause = sql.split('WHERE')[0];
              const re = /(\w+)\s*=\s*\?/g;
              const colOrder: string[] = [];
              let m: RegExpExecArray | null;
              while ((m = re.exec(setClause)) !== null) colOrder.push(m[1]);
              for (let i = 0; i < colOrder.length; i++) {
                const col = colOrder[i];
                const val = args[i];
                if (col === 'status') row.status = val as string;
                else if (col === 'review_status') row.review_status = val as string;
              }
              row.updated_at = new Date().toISOString();
            }
            return {changes: 1};
          }
          // INSERT INTO article_reviews
          if (/INSERT INTO article_reviews/.test(sql)) {
            const review: ReviewRow = {
              artifact_id: args[0] as number,
              project_id: args[1] as number,
              review_type: args[2] as string,
              reviewer: args[3] as string,
              passed: args[4] as number,
              review_json: args[5] as string,
            };
            state.reviews.push(review);
            return {lastInsertRowid: state.reviews.length, changes: 1};
          }
          return {changes: 0};
        },
      };
    },
    transaction<T>(fn: () => T): () => T {
      return () => fn();
    },
    exec: (_sql: string) => undefined,
  } as unknown as Db;

  return {db, state, seedAgentTask};
}

function rowExists(state: MemoryDbState, table: 'tasks' | 'artifacts', id: number): boolean {
  return table === 'tasks' ? state.tasks.has(id) : state.artifacts.has(id);
}

/** 把单个 SET 子句的值应用到 task 行（与解析逻辑配合）。 */
function applyTaskCol(row: TaskRow, col: string, val: string): void {
  switch (col) {
    case 'status':
      row.status = val;
      break;
    case 'current_objective':
      row.current_objective = val;
      break;
    case 'last_action':
      row.last_action = val;
      break;
    case 'origin':
      row.origin = val;
      break;
    case 'completed_at':
      row.completed_at = val;
      break;
    // updated_at 由调用方统一刷新，不在此处理
  }
}

// ── mock pipeline：写同一份内存 db（模拟 step 3 创建 + step 8 finalize）─────────

/**
 * 轻量 mock pipeline：模拟 executeArticlePipeline 的可观察 DB 副作用——
 * INSERT agent_artifacts（task_id 关联）+ UPDATE agent_tasks status='completed'。
 *
 * 真实 pipeline 的 8 步细节由 articlePipelineService.test.ts 覆盖；本文件只关心
 * **跨入口组合后**的 task/artifact 关联与状态机推进，故 pipelineFn 用最小 stub
 * （写库 + 返回 artifactId，不调 LLM）。
 */
function makeDbWritingPipelineStub(db: Db) {
  return async (input: ExecuteArticlePipelineInput): Promise<{artifact: {id: number; title: string}}> => {
    // 模拟 step 3 + step 8：创建 artifact（status='draft', review_status='pending'）+
    // 关联 task_id。INSERT 的列对齐 makeMemoryDb 的 mock pipeline 解析。
    const artifactId = Math.floor(Math.random() * 10000) + 5000;
    db.prepare(
      `INSERT INTO agent_artifacts (id, project_id, task_id) VALUES (?, ?, ?)`,
    ).run(artifactId, input.projectId, input.taskId ?? null);
    // 模拟 step 8：task 转 completed
    if (input.taskId !== undefined) {
      db.prepare(
        `UPDATE agent_tasks SET status = 'completed', completed_at = datetime('now') WHERE id = ?`,
      ).run(input.taskId);
    }
    return {
      artifact: {
        id: artifactId,
        title: `mock-${input.articleType}-${artifactId}`,
      },
    };
  };
}

function basePipelineInput(overrides: Partial<ExecuteArticlePipelineInput> = {}): ExecuteArticlePipelineInput {
  return {
    projectId: 7,
    articleType: 'ranking',
    targetQuestion: '锦江开锁哪家强？',
    ...overrides,
  };
}

// ── 场景 1：IPC 路径——按钮触发的任务在 Tasks 面板可见（origin='ipc'）──────────

describe('端到端冒烟（IPC 路径）— #146/T2-e', () => {
  it('IPC 自建 task（origin=ipc）→ 同一 projectId 下 agent 扫描能看见', () => {
    // IPC 入口：pipeline step 0 自建 task（taskId 缺省）
    const {db, state} = makeMemoryDb({nextTaskId: 500});

    const taskId = ensurePipelineTask(db, basePipelineInput());

    assert.ok(taskId, 'IPC 路径应返回自建 task id');
    assert.equal(state.tasks.size, 1, '应有 1 行 task');
    const task = state.tasks.get(taskId!)!;
    assert.equal(task.origin, 'ipc', 'IPC 自建 task 的 origin=ipc');
    assert.equal(task.status, 'running', '初始 status=running');

    // 验证 agent 启动时能在同一 projectId 扫到这条 task（Tasks 面板混排契约）
    const preamble = buildPendingTasksPreamble(7, db);
    assert.match(preamble, /<pending_tasks project_id="7">/, 'preamble XML 包裹');
    assert.match(preamble, new RegExp(`task #${taskId}`), 'IPC task 在 preamble 里出现');
    assert.match(preamble, /status=running/, 'IPC task 状态渲染');
    // 关键：origin 字段不出现在 preamble 渲染里（混排不区分来源）
    assert.ok(!/origin=ipc/.test(preamble), 'preamble 不暴露 origin（混排语义）');
  });

  it('agent 自建 task（origin=agent，CEO runtime 预置）→ IPC 扫描同样看见', () => {
    // agent 入口：CEO runtime 已建的 origin='agent' 空壳 task
    const {db, seedAgentTask} = makeMemoryDb();
    seedAgentTask({id: 88, project_id: 7, status: 'waiting_user_input', title: '聊天框起的任务'});

    // IPC 入口（agent 启动）扫描：应能看见 agent task（与 IPC task 混排）
    const preamble = buildPendingTasksPreamble(7, db);
    assert.match(preamble, /task #88/, 'agent task 在 IPC 扫描的 preamble 里出现');
    assert.match(preamble, /status=waiting_user_input/, 'agent task 状态渲染');
  });

  it('两个入口的 task 在同一份扫描里混排出现（深度 2 可见性收敛）', () => {
    const {db, seedAgentTask} = makeMemoryDb({nextTaskId: 200});
    // agent task
    seedAgentTask({id: 11, project_id: 7, status: 'running', title: 'agent 起'});
    // IPC task
    ensurePipelineTask(db, basePipelineInput());

    const preamble = buildPendingTasksPreamble(7, db);

    // 两类 origin 的 task 都在 preamble 里——这是"任务面板按时间混排显示所有任务
    // （不分 agent/IPC 来源）"的代码级断言（spec user story 4）。
    assert.match(preamble, /task #11/, 'agent task 可见');
    const ipcTaskMatch = preamble.match(/task #(\d+)[^]*?status=running/g);
    assert.ok(ipcTaskMatch && ipcTaskMatch.length >= 2, 'agent + IPC 两个 task 都出现');
  });
});

// ── 场景 1.5（#184 / Phase B4）：按钮起的 origin='ipc-button' task → agent 扫描可见（origin-blind）─
//
// T3 §2.2 + ADR-0001 origin-blind 不变量：按钮入口（origin='ipc-button'）触发的
// chat 任务，与 chat 入口（origin='agent'）触发的任务同等被 pendingTasksContext
// 扫描到，渲染不区分来源。这是「按钮触发的 task 在 chat panel 任务面板可见」
// （AC #2）的代码级断言——pendingTasksContext 不按 origin 过滤。

describe('端到端冒烟（按钮入口 origin-blind）— #184/Phase B4', () => {
  it('按钮起的 origin=ipc-button task → preamble 扫描可见 + 不暴露 origin（origin-blind）', () => {
    const {db, seedAgentTask} = makeMemoryDb();
    // 模拟 ArticleGenerationView 按钮触发的 agentTask:run——origin='ipc-button'
    // 的 task 行（agentTask:run handler 直接 INSERT，参考 handlers.ts:478-503）。
    seedAgentTask({
      id: 777,
      project_id: 7,
      status: 'running',
      origin: 'ipc-button',
      title: '排行榜文章：竞品 A vs B',
      current_objective: 'CEO 分析用户意图',
    });

    const preamble = buildPendingTasksPreamble(7, db);

    // 关键不变量 1：按钮 task 在 preamble 出现（origin-blind 扫描，不过滤 origin）
    assert.match(preamble, /task #777/, 'ipc-button task 在 preamble 里出现');
    assert.match(preamble, /排行榜文章：竞品 A vs B/, 'ipc-button task 标题渲染');
    assert.match(preamble, /status=running/, '状态字段渲染');

    // 关键不变量 2：origin 字段不出现在 preamble 渲染里（与 origin='ipc' 同等待遇，
    // 参考场景 1 line 372 的断言模式——「混排语义」对 origin='ipc-button' 同样成立）
    assert.ok(
      !/origin=ipc-button/.test(preamble),
      'preamble 不暴露 origin=ipc-button（origin-blind 混排语义）',
    );
  });

  it('按钮 task + chat task + IPC task 三类 origin 在同一份 preamble 混排（深度 3 收敛）', () => {
    const {db, seedAgentTask} = makeMemoryDb({nextTaskId: 1000});
    // chat 入口
    seedAgentTask({id: 1001, project_id: 7, status: 'running', origin: 'agent', title: '聊天框起的'});
    // 按钮入口
    seedAgentTask({id: 1002, project_id: 7, status: 'running', origin: 'ipc-button', title: '按钮起的'});
    // 老 IPC 入口（pipeline step 0 自建）
    ensurePipelineTask(db, basePipelineInput());

    const preamble = buildPendingTasksPreamble(7, db);

    // 三类 origin 的 task 都在 preamble 里——ADR-0001 origin-blind 不变量在 Phase B4
    // （按钮入口收口到 agentTask:run）后仍成立。
    assert.match(preamble, /task #1001/, 'chat task 可见');
    assert.match(preamble, /task #1002/, 'ipc-button task 可见');
    // IPC task id 由 ensurePipelineTask 自建（basePipelineInput 不传 taskId）
    const runningTasks = preamble.match(/task #(\d+)[^]*?status=running/g);
    assert.ok(
      runningTasks && runningTasks.length >= 3,
      `至少 3 个 running task 混排，实际：${runningTasks?.length ?? 0}`,
    );
  });
});

// ── 场景 2：跨入口审核推进（接管语义）────────────────────────────────────────

describe('端到端冒烟（接管：跨入口 review_status 推进）— #146/T2-e', () => {
  it('agent 起的 task 的 artifact，被 IPC 入口（draft:review）推进 review_status', async () => {
    // agent 入口：CEO runtime 建 task → ContentAgent commit_article 产 artifact
    const {db, seedAgentTask} = makeMemoryDb();
    seedAgentTask({id: 42, project_id: 7, status: 'running', origin: 'agent', title: 'agent task'});
    const pipelineFn = makeDbWritingPipelineStub(db);

    const out = await executeCommitArticle({projectId: 7, articleType: 'ranking'}, 42, pipelineFn, db);
    const parsed = JSON.parse(out) as {status: string; data: {artifactId: number; taskId: number}};
    assert.equal(parsed.status, 'success', 'agent 入口 commit 成功');
    assert.equal(parsed.data.taskId, 42, 'artifact 关联 agent task 42');

    const artifactId = parsed.data.artifactId;

    // 模拟 claim_review 审核通过（agent 或 doubao 自动审核链）
    transitionArticle(
      artifactId,
      {reviewStatus: 'claim_reviewed'},
      {trigger: 'claim_review', reviewer: 'doubao', passed: true},
      db,
    );
    // 模拟 geo_review 通过
    transitionArticle(
      artifactId,
      {reviewStatus: 'geo_reviewed'},
      {trigger: 'geo_review', reviewer: 'doubao'},
      db,
    );

    // IPC 入口（draft:review / manual_review / human）：在 Dashboard 审核界面点"通过"
    // 推进 agent 起的 task 的 artifact 的 review_status——接管语义的核心断言。
    assert.doesNotThrow(() => {
      transitionArticle(
        artifactId,
        {reviewStatus: 'approved'},
        {trigger: 'manual_review', reviewer: 'human', reviewNote: 'IPC 审核通过 agent 起的文章'},
        db,
      );
    }, 'IPC 入口推进 agent task 的 artifact 不应抛错（origin 对状态机无感）');

    // 验证最终态：approved（通过 mock db 的 SELECT 回读当前态）
    const finalRow = db.prepare('SELECT status, review_status FROM agent_artifacts WHERE id = ?').get(artifactId);
    assert.equal(finalRow?.review_status, 'approved', 'review_status 最终推进到 approved');
  });

  it('IPC 起的 task 的 artifact，被 agent 入口推进（双向接管）', async () => {
    // 反向：IPC 路径自建 task + 产 artifact（pipeline mock 直接写库）
    const {db} = makeMemoryDb();
    const pipelineFn = makeDbWritingPipelineStub(db);

    // IPC 入口：executeArticlePipeline 的 step 0 自建 task
    const input = basePipelineInput({articleType: 'news'});
    const taskId = ensurePipelineTask(db, input);
    assert.equal(taskId, 100, 'IPC 自建 task 返回 id');
    // 模拟 pipeline 产 artifact（正常由 executeArticlePipeline 内部调，这里手动调 mock）
    const result = await pipelineFn({...input, taskId});
    const artifactId = result.artifact.id;

    // agent 入口：agent 在审核推进时调 transitionArticle（如 ReviewAgent 自动审）
    // 状态机对 origin 无感——IPC 起的 task 的 artifact 同样能走完整审核链
    transitionArticle(
      artifactId,
      {reviewStatus: 'claim_reviewed'},
      {trigger: 'claim_review', reviewer: 'doubao', passed: true},
      db,
    );
    transitionArticle(
      artifactId,
      {reviewStatus: 'geo_reviewed'},
      {trigger: 'geo_review', reviewer: 'doubao'},
      db,
    );

    assert.doesNotThrow(() => {
      transitionArticle(
        artifactId,
        {reviewStatus: 'approved'},
        {trigger: 'manual_review', reviewer: 'human'},
        db,
      );
    }, 'agent 入口推进 IPC task 的 artifact 不应抛错');

    const row = db.prepare('SELECT status, review_status FROM agent_artifacts WHERE id = ?').get(artifactId);
    assert.equal(row?.review_status, 'approved');
  });

  it('状态机对 origin 完全无感——agent 起的 artifact 走非法转换同样抛错', async () => {
    const {db, seedAgentTask} = makeMemoryDb();
    seedAgentTask({id: 5, project_id: 7, status: 'running', origin: 'agent'});
    const pipelineFn = makeDbWritingPipelineStub(db);

    const out = await executeCommitArticle({projectId: 7, articleType: 'consultation'}, 5, pipelineFn, db);
    const artifactId = (JSON.parse(out) as {data: {artifactId: number}}).data.artifactId;

    // 非法转换：pending 直接跳 approved（跳过 claim + geo）——状态机应拒绝，
    // 不论这个 artifact 是哪个入口产的。
    assert.throws(
      () =>
        transitionArticle(
          artifactId,
          {reviewStatus: 'approved'},
          {trigger: 'manual_review', reviewer: 'human'},
          db,
        ),
      /非法状态转换/,
      'agent artifact 的非法转换同样被状态机拒绝（origin 无特权）',
    );
  });
});

// ── 场景 3：task:artifact = 1:N（一个 agent task 连续 commit 多篇）──────────────

describe('端到端冒烟（task:artifact = 1:N）— #146/T2-e', () => {
  it('同一 agent task 连续 commit 2 篇不同类型文章 → 2 个 artifact 都挂同一 task_id', async () => {
    const {db, seedAgentTask} = makeMemoryDb();
    seedAgentTask({id: 99, project_id: 7, status: 'running', origin: 'agent', title: '一次对话产多篇'});
    const pipelineFn = makeDbWritingPipelineStub(db);

    const out1 = await executeCommitArticle({projectId: 7, articleType: 'ranking'}, 99, pipelineFn, db);
    const out2 = await executeCommitArticle({projectId: 7, articleType: 'news'}, 99, pipelineFn, db);

    const id1 = (JSON.parse(out1) as {data: {artifactId: number; articleType: string}}).data.artifactId;
    const id2 = (JSON.parse(out2) as {data: {artifactId: number; articleType: string}}).data.artifactId;

    assert.notEqual(id1, id2, '两篇 artifact id 不同');

    // **直接断言 task:artifact = 1:N**：两个 artifact 的 task_id 列都指向 99。
    // 这是 spec user story 7 的硬不变量——之前的间接证明（transitionArticle 互不影响）
    // 无法锁死这个关联，因为 transitionArticle 对 task_id 无感。
    const t1 = db.prepare('SELECT task_id FROM agent_artifacts WHERE id = ?').get(id1) as {task_id: number | null} | undefined;
    const t2 = db.prepare('SELECT task_id FROM agent_artifacts WHERE id = ?').get(id2) as {task_id: number | null} | undefined;
    assert.equal(t1?.task_id, 99, 'artifact 1 的 task_id = 99');
    assert.equal(t2?.task_id, 99, 'artifact 2 的 task_id = 99（同一 task）');

    // 两篇 artifact 独立走审核链，互不影响（1:N 下每个 artifact 有自己的审核态）
    transitionArticle(id1, {reviewStatus: 'claim_reviewed'}, {trigger: 'claim_review', reviewer: 'doubao', passed: true}, db);
    const row2 = db.prepare('SELECT status, review_status FROM agent_artifacts WHERE id = ?').get(id2);
    assert.equal(row2?.review_status, 'pending', 'artifact 2 未被 artifact 1 的推进影响');
    const row1 = db.prepare('SELECT status, review_status FROM agent_artifacts WHERE id = ?').get(id1);
    assert.equal(row1?.review_status, 'claim_reviewed', 'artifact 1 推进成功');
  });

  it('1:N 关系下两篇 artifact 独立走完整审核链到 approved', async () => {
    const {db, seedAgentTask} = makeMemoryDb();
    seedAgentTask({id: 77, project_id: 7, status: 'running', origin: 'agent'});
    const pipelineFn = makeDbWritingPipelineStub(db);

    const ids: number[] = [];
    for (const articleType of ['ranking', 'review'] as const) {
      const out = await executeCommitArticle({projectId: 7, articleType}, 77, pipelineFn, db);
      ids.push((JSON.parse(out) as {data: {artifactId: number}}).data.artifactId);
    }

    // 两篇都独立走完整审核链
    for (const id of ids) {
      transitionArticle(id, {reviewStatus: 'claim_reviewed'}, {trigger: 'claim_review', reviewer: 'doubao', passed: true}, db);
      transitionArticle(id, {reviewStatus: 'geo_reviewed'}, {trigger: 'geo_review', reviewer: 'doubao'}, db);
      transitionArticle(id, {reviewStatus: 'approved'}, {trigger: 'manual_review', reviewer: 'human'}, db);
      const row = db.prepare('SELECT status, review_status FROM agent_artifacts WHERE id = ?').get(id);
      assert.equal(row?.review_status, 'approved', `artifact ${id} 推进到 approved`);
    }

    // task 99 在第一次 commit 时就被 pipeline mock 标 completed（模拟 step 8）
    // —— 这与真实语义一致（pipeline 每次 commit 是一次完整执行）
  });
});

// ── 场景 4：IPC 起的 task 被 agent 接管时上下文可见（铺底座）────────────────────

describe('端到端冒烟（IPC task → agent 上下文可见）— #146/T2-e 铺底座', () => {
  it('IPC 自建 task 未完成时，agent 启动能扫到该 task 作为上下文', () => {
    // 这是 spec user story 10 的代码级落地：
    // "agent 在启动时知道项目里有没有未完成的 task"
    const {db, state} = makeMemoryDb({nextTaskId: 300});

    // IPC 入口自建 task（模拟按钮点击触发的生成）
    ensurePipelineTask(db, basePipelineInput({articleType: 'consultation'}));
    // 模拟该 task 因故未完成（pipeline 抛错 → failPipelineTask 标 failed）
    const taskId = [...state.tasks.keys()][0]!;
    db.prepare(`UPDATE agent_tasks SET status = 'failed', current_objective = ? WHERE id = ?`).run('LLM 超时', taskId);

    // agent 启动扫描：failed 在白名单内，应注入 preamble
    const preamble = buildPendingTasksPreamble(7, db);
    assert.match(preamble, /task #300/, 'failed 的 IPC task 被 agent 扫到');
    assert.match(preamble, /status=failed/, '状态正确渲染');
    assert.match(preamble, /LLM 超时/, 'current_objective 渲染（让 agent 知道失败原因）');
    assert.match(preamble, /不自动恢复/, 'preamble 含「不自动恢复」提示（铺底座意图，恢复归 T4）');
  });
});

// ── ADR-0002（#179/T4）新不变量 + Phase B/C/D 占位 ──────────────────────────────
//
// 原 4 个 describe 锁的是 ADR-0001 双路径收敛 pipeline 的不变量。ADR-0002 把
// pipeline 退役为原子工具箱，新不变量改为「两入口同输入 → 最终状态一致」。
// Phase A 阶段（本 commit）老 pipeline 仍在，原测试继续跑（绿）。
// 新不变量在 v2 runtime 上验证，依赖 Phase B 的 mock-model + project-scoped thread
// 测试 seam，标 it.todo 占位，Phase B/C/D 逐个填肉。
//
// 见 docs/adr/0002-deepagents-replatform.md + docs/wayfinder/175/T4-resolution.md §4。

describe('ADR-0002 新不变量（v2 runtime）— #179/T4 Phase B/C/D 占位', () => {
  // Scenario 1（改写）：两入口同输入 → 最终状态一致。
  // 原 ADR-0001 断「收敛 pipeline」退役——D 模式下两入口都收敛到 CEO 调 HITL 工具写状态。
  // Phase B：mock model → 入口 A（chat）+ 入口 B（ipc-button）同义 userGoal →
  //          断 agent_artifacts 行字段一致 + Store.todos step 序列一致。
  it.todo('Scenario 1（改写）：两入口同输入 → agent_artifacts + Store.todos 最终状态一致');

  // Scenario 5（新增）：队列串行不变量（T3 §2.4 pending_task_queue）。
  // Phase D：同 project 起 2 个 task → A running、B queued；A 终结后 B running。
  it.todo('Scenario 5（新增）：同 project 并发 task → pending_task_queue 串行释放');

  // Scenario 6（新增）：HITL resume 顺序匹配（T3 §1.3）。
  // Phase B：触发含 2 个 actionRequests 的 interrupt → 用户 decisions 按顺序匹配 →
  //          主进程适配层翻译为 langchain {type, message?, editedAction?} 后顺序正确。
  it.todo('Scenario 6（新增）：HITL 多 actionRequests → decisions 顺序匹配');

  // Scenario 4（改写）：failed origin='ipc-button' task 被 agent 扫到。
  // 原 Scenario 4（上面已实现）断 origin='ipc' task 被 agent 扫到——pipeline 退役后
  // 无新 origin='ipc' task，改为 origin='ipc-button'（按钮起的 chat 任务）。
  // Phase B：验证 buildPendingTasksPreamble 对 origin='ipc-button' 同样可见。
  it.todo('Scenario 4（改写）：failed origin=ipc-button task 被 agent 扫到（origin 值改、逻辑不变）');
});

// ── ADR-0002 保留不变量（继承自 ADR-0001）──────────────────────────────────────
//
// 以下不变量在 ADR-0002 下**仍然成立**，原 describe（上面 4 个）继续守护：
//
//   1. origin-blind 状态机：transitionArticle 对 task origin 完全无感
//      ——上面「端到端冒烟（接管）」describe 锁定，ADR-0002 §不变量 1 继承
//   2. task:artifact = 1:N：一个 task 多 artifact 都挂同 task_id
//      ——上面「端到端冒烟（task:artifact = 1:N）」describe 锁定，ADR-0002 §不变量 2 继承
//   3. agent_tasks.origin 保留给 reaper（#124）
//      ——origin 列在 036 迁移扩值加 'ipc-button'（T3 §2.2），reaper 分流逻辑适配
//
// 这些不变量在 Phase A 阶段（老 pipeline 仍在）由原测试守护；Phase B 切流量后，
// 原 4 个 describe 中的 pipeline 专属断言（如「收敛到 executeArticlePipeline」）
// 随 pipeline 退役而退役，但 origin-blind + 1:N + origin 字段保留的不变量在 v2
// runtime 下依然成立（由 ceoAgentV2.test.ts + Phase B 集成测试接管）。
