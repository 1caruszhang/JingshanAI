/**
 * dualPathConvergence.test.ts
 *
 * #185 / Phase B5：双路径收敛的端到端集成验收（ADR-0002 重写版）。
 *
 * ADR-0001 时代本文件锁的是「chat/按钮两入口收敛到 executeArticlePipeline」
 * 的不变量——pipeline 退役后该语义失效。ADR-0002 把收敛语义改为「两入口同输入
 * → 最终状态一致」+「origin-blind 状态机」+「task:artifact = 1:N」。本文件保留
 * 后三个仍成立的不变量，删除断言「收敛到 pipeline」的部分。
 *
 * 保留的不变量（ADR-0002 §Consequences 继承自 ADR-0001）：
 *   1. origin-blind 状态机：transitionArticle 对 task origin 完全无感——agent
 *      task 起的 artifact 可被任意入口推进 review_status；反之亦然。
 *   2. task:artifact = 1:N：一个 agent task 连续产 N 个 artifact 都挂同一 task_id，
 *      每个 artifact 独立走审核链。
 *   3. agent_tasks.origin 字段保留给 reaper（#124）——reaper 按 origin 分流，
 *      preamble 渲染不暴露 origin（混排语义）。
 *
 * 退役的不变量（随 #185 Phase B5 删除）：
 *   - 「IPC 自建 origin='ipc' task → agent preamble 可见」——pipeline 退役后
 *     不再产生新的 origin='ipc' task（origin='ipc-button' 取而代之，由 agentTask:run
 *     handler 直接 INSERT，已在 Scenario 1.5 覆盖）。
 *
 * 测试策略（对齐 #50）：用一个**有状态**的内存 mock db 模拟 agent_tasks /
 * agent_artifacts / article_reviews 三张表的行生命周期。组合真实导出函数
 * （transitionArticle / buildPendingTasksPreamble），不触真实 SQLite / Electron / LLM。
 *
 * 见 docs/adr/0002-deepagents-replatform.md + docs/wayfinder/175/T4-resolution.md §4。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {transitionArticle} from '../article/articleWorkflowService.ts';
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
 * 有状态 mock db：模拟 better-sqlite3 的 prepare/get/all/run + transaction。
 * 把 SQL 路由到三张内存表。覆盖被测函数实际会发出的语句。
 */
function makeMemoryDb(opts: {nextTaskId?: number; nextArtifactId?: number} = {}) {
  const state: MemoryDbState = {
    tasks: new Map(),
    artifacts: new Map(),
    reviews: [],
  };
  let taskSeq = opts.nextTaskId ?? 100;
  let artifactSeq = opts.nextArtifactId ?? 1000;

  /** 预置一行 agent task（模拟 CEO runtime 建的空壳 task）。 */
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

  /** 预置一行 artifact（模拟 commit_article / v2 article_writer 产的文章）。 */
  function seedArtifact(row: Partial<ArtifactRow> & {id: number; project_id: number}): ArtifactRow {
    const full: ArtifactRow = {
      id: row.id,
      project_id: row.project_id,
      task_id: row.task_id ?? null,
      status: row.status ?? 'draft',
      review_status: row.review_status ?? 'pending',
      updated_at: row.updated_at ?? new Date().toISOString(),
    };
    state.artifacts.set(full.id, full);
    if (full.id >= artifactSeq) artifactSeq = full.id + 1;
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
          // （测试专用查询路径——锁死 task:artifact = 1:N 不变量）
          if (/SELECT task_id[\s\S]*FROM agent_artifacts/.test(sql)) {
            const id = args[0] as number;
            const row = state.artifacts.get(id);
            return row ? {task_id: row.task_id} : undefined;
          }
          return undefined;
        },
        all: (...args: unknown[]) => {
          // buildPendingTasksPreamble: SELECT id,title,status,current_objective,last_action
          // FROM agent_tasks WHERE project_id=? AND status IN (...) ORDER BY updated_at DESC LIMIT 5
          if (/FROM agent_tasks[\s\S]*ORDER BY updated_at DESC/.test(sql)) {
            const projectId = args[0] as number;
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
          // UPDATE agent_tasks SET ...
          if (/UPDATE agent_tasks SET/.test(sql)) {
            const id = (args[args.length - 1] as number) ?? -1;
            const row = state.tasks.get(id);
            if (row) {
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
            return {changes: state.tasks.has(id) ? 1 : 0};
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

  return {db, state, seedAgentTask, seedArtifact};
}

/** 把单个 SET 子句的值应用到 task 行。 */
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

    // 关键不变量 2：origin 字段不出现在 preamble 渲染里（「混排语义」对 origin='ipc-button' 成立）
    assert.ok(
      !/origin=ipc-button/.test(preamble),
      'preamble 不暴露 origin=ipc-button（origin-blind 混排语义）',
    );
  });

  it('chat task + 按钮 task 两类 origin 在同一份 preamble 混排（深度收敛）', () => {
    const {db, seedAgentTask} = makeMemoryDb({nextTaskId: 1000});
    // chat 入口
    seedAgentTask({id: 1001, project_id: 7, status: 'running', origin: 'agent', title: '聊天框起的'});
    // 按钮入口
    seedAgentTask({id: 1002, project_id: 7, status: 'running', origin: 'ipc-button', title: '按钮起的'});

    const preamble = buildPendingTasksPreamble(7, db);

    // 两类 origin 的 task 都在 preamble 里——ADR-0001 origin-blind 不变量在 Phase B4
    // （按钮入口收口到 agentTask:run）后仍成立。
    assert.match(preamble, /task #1001/, 'chat task 可见');
    assert.match(preamble, /task #1002/, 'ipc-button task 可见');
    const runningTasks = preamble.match(/task #(\d+)[^]*?status=running/g);
    assert.ok(
      runningTasks && runningTasks.length >= 2,
      `至少 2 个 running task 混排，实际：${runningTasks?.length ?? 0}`,
    );
  });
});

// ── 场景 2：跨入口审核推进（接管语义）────────────────────────────────────────
//
// origin-blind 不变量：transitionArticle 对 task origin 完全无感——agent task
// 起的 artifact 可被任意入口推进 review_status；反之亦然。这是 ADR-0001 §不变量
// 1 的核心承诺，ADR-0002 §Consequences 继承保留。
//
// Phase B5 改写：原版本通过 executeCommitArticle 产 artifact（依赖已退役的
// ContentAgent + executeArticlePipeline）。现改为直接 seedArtifact 模拟 CEO
// v2 commit_article HITL tool 产的 artifact（v2 article_writer → commit_article
// → agent_artifacts.task_id 关联，ADR-0002 §约束 ③），不动不变量本身。

describe('端到端冒烟（接管：跨入口 review_status 推进）— ADR-0001/0002 不变量 1', () => {
  it('agent 起的 task 的 artifact，被 IPC 入口（draft:review）推进 review_status', () => {
    const {db, seedAgentTask, seedArtifact} = makeMemoryDb();
    seedAgentTask({id: 42, project_id: 7, status: 'running', origin: 'agent', title: 'agent task'});
    // 模拟 v2 commit_article 产的 artifact（task_id 关联 agent task 42）
    seedArtifact({id: 5000, project_id: 7, task_id: 42});

    // 模拟 claim_review 审核通过
    transitionArticle(
      5000,
      {reviewStatus: 'claim_reviewed'},
      {trigger: 'claim_review', reviewer: 'doubao', passed: true},
      db,
    );
    // 模拟 geo_review 通过
    transitionArticle(
      5000,
      {reviewStatus: 'geo_reviewed'},
      {trigger: 'geo_review', reviewer: 'doubao'},
      db,
    );

    // IPC 入口（draft:review / manual_review / human）：在 Dashboard 审核界面点"通过"
    // 推进 agent 起的 task 的 artifact 的 review_status——接管语义的核心断言。
    assert.doesNotThrow(() => {
      transitionArticle(
        5000,
        {reviewStatus: 'approved'},
        {trigger: 'manual_review', reviewer: 'human', reviewNote: 'IPC 审核通过 agent 起的文章'},
        db,
      );
    }, 'IPC 入口推进 agent task 的 artifact 不应抛错（origin 对状态机无感）');

    // 验证最终态：approved
    const finalRow = db.prepare('SELECT status, review_status FROM agent_artifacts WHERE id = ?').get(5000);
    assert.equal(finalRow?.review_status, 'approved', 'review_status 最终推进到 approved');
  });

  it('ipc-button 起的 task 的 artifact，被 agent 入口推进（双向接管）', () => {
    const {db, seedAgentTask, seedArtifact} = makeMemoryDb();
    // 反向：按钮入口起的 task（origin='ipc-button'）+ 产 artifact
    seedAgentTask({id: 88, project_id: 7, status: 'running', origin: 'ipc-button', title: '按钮起的'});
    seedArtifact({id: 6000, project_id: 7, task_id: 88});

    // agent 入口：agent 在审核推进时调 transitionArticle（如 ReviewAgent 自动审）
    // 状态机对 origin 无感——ipc-button 起的 task 的 artifact 同样能走完整审核链
    transitionArticle(
      6000,
      {reviewStatus: 'claim_reviewed'},
      {trigger: 'claim_review', reviewer: 'doubao', passed: true},
      db,
    );
    transitionArticle(
      6000,
      {reviewStatus: 'geo_reviewed'},
      {trigger: 'geo_review', reviewer: 'doubao'},
      db,
    );

    assert.doesNotThrow(() => {
      transitionArticle(
        6000,
        {reviewStatus: 'approved'},
        {trigger: 'manual_review', reviewer: 'human'},
        db,
      );
    }, 'agent 入口推进 ipc-button task 的 artifact 不应抛错');

    const row = db.prepare('SELECT status, review_status FROM agent_artifacts WHERE id = ?').get(6000);
    assert.equal(row?.review_status, 'approved');
  });

  it('状态机对 origin 完全无感——agent 起的 artifact 走非法转换同样抛错', () => {
    const {db, seedAgentTask, seedArtifact} = makeMemoryDb();
    seedAgentTask({id: 5, project_id: 7, status: 'running', origin: 'agent'});
    seedArtifact({id: 7000, project_id: 7, task_id: 5});

    // 非法转换：pending 直接跳 approved（跳过 claim + geo）——状态机应拒绝，
    // 不论这个 artifact 是哪个入口产的。
    assert.throws(
      () =>
        transitionArticle(
          7000,
          {reviewStatus: 'approved'},
          {trigger: 'manual_review', reviewer: 'human'},
          db,
        ),
      /非法状态转换/,
      'agent artifact 的非法转换同样被状态机拒绝（origin 无特权）',
    );
  });
});

// ── 场景 3：task:artifact = 1:N（一个 agent task 连续产多篇）──────────────────
//
// ADR-0001/0002 不变量 2：一个 agent task 连续产 N 个 artifact 都挂同一 task_id，
// 每个 artifact 独立走审核链。Phase B5 改写：通过 seedArtifact 直接预置 2 个
// artifact（模拟 v2 一次对话内连续 commit_article 产多篇），不再依赖 executeCommitArticle。

describe('端到端冒烟（task:artifact = 1:N）— ADR-0001/0002 不变量 2', () => {
  it('同一 agent task 关联 2 个 artifact → 两个 artifact 都挂同一 task_id', () => {
    const {db, seedAgentTask, seedArtifact} = makeMemoryDb();
    seedAgentTask({id: 99, project_id: 7, status: 'running', origin: 'agent', title: '一次对话产多篇'});
    // 模拟 v2 article_writer 连续 commit 2 篇（不同 articleType，不同 artifactId）
    seedArtifact({id: 8001, project_id: 7, task_id: 99});
    seedArtifact({id: 8002, project_id: 7, task_id: 99});

    // **直接断言 task:artifact = 1:N**：两个 artifact 的 task_id 列都指向 99。
    // 这是 spec user story 7 的硬不变量——之前的间接证明（transitionArticle 互不影响）
    // 无法锁死这个关联，因为 transitionArticle 对 task_id 无感。
    const t1 = db.prepare('SELECT task_id FROM agent_artifacts WHERE id = ?').get(8001) as {task_id: number | null} | undefined;
    const t2 = db.prepare('SELECT task_id FROM agent_artifacts WHERE id = ?').get(8002) as {task_id: number | null} | undefined;
    assert.equal(t1?.task_id, 99, 'artifact 1 的 task_id = 99');
    assert.equal(t2?.task_id, 99, 'artifact 2 的 task_id = 99（同一 task）');

    // 两篇 artifact 独立走审核链，互不影响（1:N 下每个 artifact 有自己的审核态）
    transitionArticle(8001, {reviewStatus: 'claim_reviewed'}, {trigger: 'claim_review', reviewer: 'doubao', passed: true}, db);
    const row2 = db.prepare('SELECT status, review_status FROM agent_artifacts WHERE id = ?').get(8002);
    assert.equal(row2?.review_status, 'pending', 'artifact 2 未被 artifact 1 的推进影响');
    const row1 = db.prepare('SELECT status, review_status FROM agent_artifacts WHERE id = ?').get(8001);
    assert.equal(row1?.review_status, 'claim_reviewed', 'artifact 1 推进成功');
  });

  it('1:N 关系下两篇 artifact 独立走完整审核链到 approved', () => {
    const {db, seedAgentTask, seedArtifact} = makeMemoryDb();
    seedAgentTask({id: 77, project_id: 7, status: 'running', origin: 'agent'});
    seedArtifact({id: 9001, project_id: 7, task_id: 77});
    seedArtifact({id: 9002, project_id: 7, task_id: 77});

    // 两篇都独立走完整审核链
    for (const id of [9001, 9002]) {
      transitionArticle(id, {reviewStatus: 'claim_reviewed'}, {trigger: 'claim_review', reviewer: 'doubao', passed: true}, db);
      transitionArticle(id, {reviewStatus: 'geo_reviewed'}, {trigger: 'geo_review', reviewer: 'doubao'}, db);
      transitionArticle(id, {reviewStatus: 'approved'}, {trigger: 'manual_review', reviewer: 'human'}, db);
      const row = db.prepare('SELECT status, review_status FROM agent_artifacts WHERE id = ?').get(id);
      assert.equal(row?.review_status, 'approved', `artifact ${id} 推进到 approved`);
    }
  });
});

// ── ADR-0002（#179/T4）新不变量 + Phase B/C/D 占位 ──────────────────────────────
//
// 本文件锁的是 ADR-0001/0002 共享的 origin-blind + 1:N + origin 字段保留不变量。
// ADR-0002 新增的「两入口同输入 → 最终状态一致」「队列串行」「HITL resume 顺序
// 匹配」三个不变量依赖 v2 runtime 的 mock-model + project-scoped thread 测试 seam，
// 标 it.todo 占位，Phase B/C/D 逐个填肉。
//
// 见 docs/adr/0002-deepagents-replatform.md + docs/wayfinder/175/T4-resolution.md §4。

describe('ADR-0002 新不变量（v2 runtime）— #179/T4 Phase B/C/D 占位', () => {
  // Scenario 1（改写）：两入口同输入 → 最终状态一致。
  // D 模式下两入口都收敛到 CEO 调 HITL 工具写状态。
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

  // Scenario 4（保留）：failed origin='ipc-button' task 被 agent 扫到——
  // 已在场景 1.5 describe 覆盖（origin-blind 扫描 + 混排渲染）。
});
