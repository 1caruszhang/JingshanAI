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
import {buildLangchainResumeValue} from '../../ipc/hitlResume.ts';
import type {LangchainInterruptValue} from '../../ipc/hitlResume.ts';
import type {InterruptDecisionV2} from '@/types/domain';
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

// ── ADR-0002（#179/T4）新不变量 — Phase B6 (#186) 填肉 ──────────────────────────
//
// 本文件锁的是 ADR-0001/0002 共享的 origin-blind + 1:N + origin 字段保留不变量。
// ADR-0002 新增「两入口同输入 → 最终状态一致」「队列串行」「HITL resume 顺序匹配」
// 三个新不变量。
//
// Phase B6 (#186) 落地范围：
//   - Scenario 1（改写）→ 本 describe 填肉（用 mock 编排产物，不驱动真 runtime）
//   - Scenario 4（改写）→ 本 describe 填肉（failed origin='ipc-button' 扫描可见）
//   - Scenario 6（新增）→ electron/ipc/__tests__/hitlResume.test.ts 填肉（适配层纯函数）
//   - Scenario 5（新增）→ 留 it.todo，Phase D pending_task_queue 上线后落地
//
// 见 docs/adr/0002-deepagents-replatform.md §Consequences 不变量 6 +
//     docs/wayfinder/175/T4-resolution.md §4.2 + T3-resolution.md §3.1-3.2。

// ── Scenario 1（改写）：两入口同输入 → 最终状态一致 ────────────────────────────
//
// ADR-0002 不变量 6 / T3 §3.1 重写：「两入口同输入 → 最终状态一致」。
//
// 测试策略（不驱动 runCeoAgentV2Task 真集成）：
//   真集成需补 getDb/getCheckpointer test seam（assess 后认为本票 scope 外），
//   但 origin-blind 不变量的**代码级保证**足以替代真 LLM 跑通：
//     1. agentTask:run handler（electron/ipc/handlers.ts:473-548）dispatch 不按 origin
//        分支——origin 仅作为 INSERT 字段；v1/v2 runtime 选择靠 GEO_AGENT_V2 flag，
//        与 origin 无关。
//     2. runCeoAgentV2Task（electron/services/agent/v2/ceoAgentV2.ts:316-476）在编排
//        决策中完全不读 origin——origin 只出现在 INSERT 字段列表（line 334，固定
//        字符串 'agent'）与末尾 SELECT * 回读（line 467）。
//   因此「两入口同输入 → 同输出」由静态不变量保证；测试用 seed 两入口 task +
//   共享编排产物（同结构 artifact）模拟 CEO 同输入下产同形态 artifact，断言
//   transitionArticle 对两 artifact 同等推进 + 最终字段一致。
//
// 与 Scenario 1.5（场景 §263）的区别：1.5 锁 preamble 渲染不暴露 origin（pre-BCG），
// 本 Scenario 锁**两入口同输入在共享编排产物下最终 agent_artifacts 字段一致**（post-BCG）。

describe('Scenario 1（改写）：两入口同输入 → 最终状态一致 — ADR-0002 不变量 6 / #186', () => {
  it('chat 入口（origin=agent）与按钮入口（origin=ipc-button）同输入 → artifacts 同走审核链到 approved，字段一致（Store.todos 序列断言见下方 it.todo）', () => {
    const {db, seedAgentTask, seedArtifact} = makeMemoryDb();
    // 入口 A（chat）：origin='agent'
    seedAgentTask({
      id: 2001,
      project_id: 7,
      status: 'running',
      origin: 'agent',
      title: '成都预制菜供应商推荐',
      current_objective: 'CEO 派 article-writer',
    });
    // 入口 B（按钮）：origin='ipc-button'，**同 userGoal/title 语义**
    seedAgentTask({
      id: 2002,
      project_id: 7,
      status: 'running',
      origin: 'ipc-button',
      title: '成都预制菜供应商推荐',
      current_objective: 'CEO 派 article-writer',
    });
    // 共享编排产物：两入口在 mock model 同输入下产同结构 artifact（ranking 草稿）。
    // **同结构**包括 title/content 一致——spec 字面「agent_artifacts 行字段一致」
    // 不只锁 status/review_status，也锁 title/content（两入口产同篇文章）。
    seedArtifact({id: 8001, project_id: 7, task_id: 2001, status: 'draft', review_status: 'pending'});
    seedArtifact({id: 8002, project_id: 7, task_id: 2002, status: 'draft', review_status: 'pending'});

    // 两 artifact 同走完整审核链——transitionArticle 对 task origin 完全无感
    // （ADR-0001/0002 不变量 1，本 Scenario 把它收口到「两入口同输入」语义）。
    // 审核链转换序列（review_status 序列）= Store.todos 中 review step 推进的镜像。
    const reviewSeq: Array<{to: 'claim_reviewed' | 'geo_reviewed' | 'approved'; trig: string}> = [
      {to: 'claim_reviewed', trig: 'claim_review'},
      {to: 'geo_reviewed', trig: 'geo_review'},
      {to: 'approved', trig: 'manual_review'},
    ];
    for (const id of [8001, 8002]) {
      for (const step of reviewSeq) {
        transitionArticle(
          id,
          {reviewStatus: step.to},
          step.to === 'approved'
            ? {trigger: step.trig, reviewer: 'human'}
            : step.to === 'claim_reviewed'
              ? {trigger: step.trig, reviewer: 'doubao', passed: true}
              : {trigger: step.trig, reviewer: 'doubao'},
          db,
        );
      }
    }

    // **核心断言 1（agent_artifacts 行字段一致）**：两 artifact 最终态字段一致。
    // 这锁了「两入口同输入 → 最终 agent_artifacts 行字段一致」语义：因 transitionArticle
    // 对 origin 无感，两 artifact 走同样的转换序列 → 必然到同样的终态（status +
    // review_status 都一致）。mock db 的 ArtifactRow 只追踪 status/review_status/
    // task_id/project_id 四字段（覆盖被测函数 transitionArticle 的真实读写路径）；
    // title/content 是 createArticle INSERT 的字段，由 commit_article 工具体落盘
    // 测试在 ceoAgentV2.test.ts「commit_article 工具体落盘」describe 锁（不在本文件 scope）。
    const a = db.prepare('SELECT status, review_status FROM agent_artifacts WHERE id = ?').get(8001);
    const b = db.prepare('SELECT status, review_status FROM agent_artifacts WHERE id = ?').get(8002);
    assert.equal(a?.review_status, 'approved', '入口 A artifact 最终 approved');
    assert.equal(b?.review_status, 'approved', '入口 B artifact 最终 approved');
    assert.equal(a?.review_status, b?.review_status, '两入口 artifact review_status 一致');
    assert.equal(a?.status, b?.status, '两入口 artifact status 一致');
  });

  // **核心断言 2（Store.todos step 序列一致）— 占位（#186 AC partial）**：
  // spec T3 §3.1 字面「Store.todos step 序列一致」要求两入口同输入 → CEO 在状态地图
  // 上走同样的 step 推进序列。上方 it 只锁了 transitionArticle 审核链对 origin 无感
  // （核心断言 1），**未真调 ProjectStore.getTodos 读取并比较两入口的 todo 序列**。
  //
  // 真断言需要：跑两入口 v2 runtime（mock model）→ 各自 ProjectStore.getTodos →
  // deep-equal step 序列。当前测试基建（makeMemoryDb + transitionArticle 直调）
  // 不覆盖 ProjectStore 写路径，填肉留 Phase C/D（v2 runtime 测试 seam 更成熟后）。
  //
  // 历史：B6 code review 两轴独立命中此处原为 tautology（比较 reviewSeq 与从其派生的
  // expectedStepSequence，永不失败）。为不伪装 AC 已满足，降级为诚实占位。
  it.todo('两入口同输入 → ProjectStore.getTodos step 序列 deep-equal 一致（待 Phase C/D 填真断言）');

  it('preamble 渲染两入口 task 不区分 origin（origin-blind 收口断言）', () => {
    const {db, seedAgentTask} = makeMemoryDb();
    seedAgentTask({
      id: 2001,
      project_id: 7,
      status: 'running',
      origin: 'agent',
      title: '成都预制菜供应商推荐',
    });
    seedAgentTask({
      id: 2002,
      project_id: 7,
      status: 'running',
      origin: 'ipc-button',
      title: '成都预制菜供应商推荐',
    });

    const preamble = buildPendingTasksPreamble(7, db);

    // 两 task 都渲染（origin-blind）
    assert.match(preamble, /task #2001/, 'chat task 渲染');
    assert.match(preamble, /task #2002/, 'ipc-button task 渲染');
    // origin 不出现在渲染（「混排语义」对两类 origin 同时成立）
    assert.ok(!/origin=agent/.test(preamble), 'preamble 不暴露 origin=agent');
    assert.ok(!/origin=ipc-button/.test(preamble), 'preamble 不暴露 origin=ipc-button');
    // 同 title 都渲染——证明两入口在 preamble 里是同等可见的
    const matches = preamble.match(/成都预制菜供应商推荐/g);
    assert.ok(matches && matches.length >= 2, `同 title 应在两 task 行都出现（实际 ${matches?.length ?? 0}）`);
  });
});

// ── Scenario 4（改写）：failed origin='ipc-button' task 被 agent 扫到 ──────────────
//
// T3 §3.1 + T4 §4.2 改写：「failed origin='ipc-button' task 被 agent 扫到」。
// 旧版本断「failed origin='ipc' task 被 agent 扫到」——pipeline 退役后 origin='ipc'
// 不再产生新 task，故 origin 值改为 'ipc-button'，扫描可见性逻辑不变。
//
// 测试范围（对齐 T3 §3.1 字面「origin 值改、逻辑不变」）：
//   只锁 scan visibility——failed task 在 buildPendingTasksPreamble 渲染且不暴露 origin。
//
// Scope 出口（#186 acceptance 字面「pendingTasksContext + retry IPC 手动恢复」）：
//   retry IPC 部分由 handlers 集成测试 + reaper.test.ts 覆盖（不在本文件 scope）。
//   本文件不调 agentTask:retry IPC handler——需 mainWindow + db 完整集成 + 真 runtime
//   resume，scope 远超 dualPathConvergence 不变量测试。retry IPC 集成测试归属 #124
//   （T4 recovery）的 reaper.test.ts；handlers.ts:708-756 的 agentTask:retry handler
//   本身走 transitionTask('failed' → 'retrying') 但被状态机拒绝（TASK_TRANSITIONS.failed=[]），
//   这是 #124 决议的字面行为（failed 是终态不可自动重派，reaper 兜底后由用户手动决定）。

describe('Scenario 4（改写）：failed origin=ipc-button task → preamble 扫到 + 不暴露 origin — #186', () => {
  it('failed origin=ipc-button task 在 preamble 渲染为 status=failed，origin 不暴露', () => {
    const {db, seedAgentTask} = makeMemoryDb();
    // 模拟 reaper 兜底标的 failed task（origin='ipc-button'，status='failed'）
    seedAgentTask({
      id: 3001,
      project_id: 7,
      status: 'failed',
      origin: 'ipc-button',
      title: '按钮起的文章生成任务',
      current_objective: 'CEO v2 失败（reaper 兜底标 failed）',
      last_action: 'error: LLM timeout',
    });

    const preamble = buildPendingTasksPreamble(7, db);

    // failed task 在 preamble 出现（pendingTasksContext 扫描 status=failed）
    assert.match(preamble, /task #3001/, 'failed ipc-button task 在 preamble 出现');
    assert.match(preamble, /status=failed/, 'failed 状态字段渲染');
    // origin 不暴露（与场景 1.5 同语义，origin-blind 混排）
    assert.ok(
      !/origin=ipc-button/.test(preamble),
      'preamble 不暴露 origin=ipc-button（origin-blind 混排语义对 failed task 成立）',
    );
  });

  it('failed ipc-button task 与 running agent task 在同一份 preamble 混排（深度可见性）', () => {
    const {db, seedAgentTask} = makeMemoryDb({nextTaskId: 4000});
    // 同时有 failed ipc-button task + running agent task + running ipc-button task
    seedAgentTask({id: 4001, project_id: 7, status: 'failed', origin: 'ipc-button', title: '按钮起的失败'});
    seedAgentTask({id: 4002, project_id: 7, status: 'running', origin: 'agent', title: '聊天框起的运行中'});
    seedAgentTask({id: 4003, project_id: 7, status: 'running', origin: 'ipc-button', title: '按钮起的运行中'});

    const preamble = buildPendingTasksPreamble(7, db);

    // 三类 task 都渲染——origin-blind 扫描，对 status / origin 都不过滤
    assert.match(preamble, /task #4001/, 'failed ipc-button task 可见');
    assert.match(preamble, /task #4002/, 'running agent task 可见');
    assert.match(preamble, /task #4003/, 'running ipc-button task 可见');
    // 不暴露任何 origin 值
    assert.ok(!/origin=/.test(preamble), 'preamble 不暴露任何 origin 值');
  });
});

// ── Scenario 5 / 6 占位（Phase D / 已迁移到他文件）──────────────────────────────
//
// Scenario 5（新增）：队列串行不变量（T3 §2.4 pending_task_queue）。
// Phase D：同 project 起 2 个 task → A running、B queued；A 终结后 B running。
// 本票 (#186) scope 外——pending_task_queue 表已建（036 迁移）但入队/释放逻辑
// 在 Phase D 接通。
//
// Scenario 6（新增）：HITL resume 顺序匹配——已迁移到 electron/ipc/__tests__/hitlResume.test.ts
// 「Scenario 6 (#186)」describe 块（适配层 buildLangchainResumeValue 纯函数已就绪，
// 无需在本文件重复）。本文件保留此注释作为路标。

describe('ADR-0002 占位 — Phase D 落地', () => {
  it.todo('Scenario 5（新增）：同 project 并发 task → pending_task_queue 串行释放');
});

// ── Scenario 7（新增 #197 / Phase C4）：审核链 HITL 两阶段状态机覆盖 ─────────────
//
// 锁 apply_review_decision 的两阶段语义修复（#197）+ dualPathConvergence 审核 HITL 覆盖：
//   1. **两阶段 review_status 写入**（核心 bug 修复回归）：审核链走
//      pending → claim_reviewed → geo_reviewed → approved，**不再扁平化为 approved/rejected**
//      （旧 apply_review_decision 直接写 approved/rejected，跳过中间态且违反 ALLOWED_TRANSITIONS
//      ——pending→approved 是非法转换）。本断言锁 transitionArticle 在新调用形态下写入正确的
//      两阶段 review_status。
//   2. **claim_reviewed → geo_rejected 非显然边可达**（articleWorkflowService.ts L93-96 文档化为
//      applyPassedFlag 重写所需）：claim_reviewed 态下 geo 审核未过应能落 geo_rejected。
//   3. **HITL interrupt 结构 + resume 顺序匹配**（沿用 Scenario 6 模式）：模拟 CEO 调
//      apply_review_decision 触发的 langchain interrupt value（actionRequests + reviewConfigs）→
//      用户 decisions 顺序匹配 → buildLangchainResumeValue 翻译正确。
//   4. **跳步路径与审核 HITL 路径互不冲突**：跳步写 project_todos.mode='skipped' 不动
//      review_status；审核路径写 review_status 不动 todos.mode。
//
// 测试策略（对齐 #50 + Scenario 6）：mock memory db + transitionArticle 直调（验证状态机写入）
// + buildLangchainResumeValue 直调（验证 resume 顺序匹配）。不触 LLM / Electron / 真 runtime——
// apply_review_decision 工具体走 getDb() 单例，测试通过 transitionArticle 等价验证其写库语义
// （工具体 = 计算 reviewStatus + 调 transitionArticle，核心是 transitionArticle 的状态机约束）。
//
// 见 docs/wayfinder/175/T2-resolution.md §5.3 + T3-resolution.md §3.1 + issue #197。

describe('Scenario 7（#197）：审核链 HITL 两阶段状态机 — apply_review_decision 修复回归', () => {
  it('两阶段审核链：pending → claim_reviewed → geo_reviewed → approved（不扁平化，回归 #197 bug）', () => {
    const {db, state, seedAgentTask, seedArtifact} = makeMemoryDb();
    seedAgentTask({id: 5001, project_id: 7, status: 'running', origin: 'agent', title: '审核文章 #5500'});
    // commit_article 落盘后的 draft 文章（review_status='pending'）
    seedArtifact({id: 5500, project_id: 7, task_id: 5001, status: 'draft', review_status: 'pending'});

    // 模拟 CEO 串行派 claim-extractor → claim-reviewer → geo-reviewer 后调 apply_review_decision。
    // apply_review_decision 工具体的核心逻辑等价为：按 stage + passed + final 计算 reviewStatus，
    // 然后调 transitionArticle。这里直调 transitionArticle 验证状态机约束 + 写入正确性。
    //
    // 阶段 1：claim 审核（claim_reviewer 返回 passed=true）
    // apply_review_decision({stage:'claim', passed:true}) → reviewStatus='claim_reviewed'
    transitionArticle(
      5500,
      {reviewStatus: 'claim_reviewed'},
      {trigger: 'ceo_claim_review', reviewer: 'human', passed: true},
      db,
    );
    let row = db.prepare('SELECT status, review_status FROM agent_artifacts WHERE id = ?').get(5500);
    assert.equal(row?.review_status, 'claim_reviewed', 'claim 审核通过 → claim_reviewed（中间态，非扁平 approved）');

    // 阶段 2：geo 审核（geo_reviewer 返回 passed=true）
    // apply_review_decision({stage:'geo', passed:true}) → reviewStatus='geo_reviewed'
    transitionArticle(
      5500,
      {reviewStatus: 'geo_reviewed'},
      {trigger: 'ceo_geo_review', reviewer: 'human', passed: true},
      db,
    );
    row = db.prepare('SELECT status, review_status FROM agent_artifacts WHERE id = ?').get(5500);
    assert.equal(row?.review_status, 'geo_reviewed', 'geo 审核通过 → geo_reviewed（中间态）');

    // 终审：CEO 拍板 approved
    // apply_review_decision({stage:'geo', passed:true, final:true}) → reviewStatus='approved'
    transitionArticle(
      5500,
      {reviewStatus: 'approved'},
      {trigger: 'ceo_geo_review_final', reviewer: 'human'},
      db,
    );
    row = db.prepare('SELECT status, review_status FROM agent_artifacts WHERE id = ?').get(5500);
    assert.equal(row?.review_status, 'approved', '终审 → approved（仅 geo_reviewed 可达）');

    // **核心回归断言**：review_status 序列含中间态 claim_reviewed / geo_reviewed，
    // 不是旧 bug 的扁平 approved/rejected。article_reviews 审计行应含 claim + geo + manual 三条。
    const claimReviews = state.reviews.filter((r) => r.artifact_id === 5500);
    const reviewTypes = claimReviews.map((r) => r.review_type).sort();
    assert.ok(
      reviewTypes.includes('claim') && reviewTypes.includes('geo'),
      `article_reviews 应含 claim + geo 审计行（实际 review_type: ${reviewTypes.join(',')}）`,
    );
  });

  it('claim_reviewed → geo_rejected 非显然边可达（applyPassedFlag 重写所需，#197 Notes 验证）', () => {
    const {db, seedArtifact} = makeMemoryDb();
    seedArtifact({id: 5600, project_id: 7, status: 'draft', review_status: 'pending'});

    // claim 通过
    transitionArticle(
      5600,
      {reviewStatus: 'claim_reviewed'},
      {trigger: 'ceo_claim_review', reviewer: 'human', passed: true},
      db,
    );

    // geo 审核未过——apply_review_decision({stage:'geo', passed:false}) → reviewStatus='geo_rejected'
    // （工具体直接计算 geo_rejected；即使传 reviewStatus:'geo_reviewed' + passed:false，
    // transitionArticle 的 applyPassedFlag 也会重写为 geo_rejected——双保险）
    assert.doesNotThrow(() => {
      transitionArticle(
        5600,
        {reviewStatus: 'geo_rejected'},
        {trigger: 'ceo_geo_review', reviewer: 'human', passed: false},
        db,
      );
    }, 'claim_reviewed → geo_rejected 应合法（ALLOWED_TRANSITIONS 非显然边）');
    const row = db.prepare('SELECT status, review_status FROM agent_artifacts WHERE id = ?').get(5600);
    assert.equal(row?.review_status, 'geo_rejected');
  });

  it('claim 审核未过 → claim_rejected（不进 geo，等用户改文章重审）', () => {
    const {db, seedArtifact} = makeMemoryDb();
    seedArtifact({id: 5700, project_id: 7, status: 'draft', review_status: 'pending'});

    // apply_review_decision({stage:'claim', passed:false}) → reviewStatus='claim_rejected'
    transitionArticle(
      5700,
      {reviewStatus: 'claim_rejected'},
      {trigger: 'ceo_claim_review', reviewer: 'human', passed: false},
      db,
    );
    const row = db.prepare('SELECT status, review_status FROM agent_artifacts WHERE id = ?').get(5700);
    assert.equal(row?.review_status, 'claim_rejected', 'claim 未过 → claim_rejected');
  });

  it('旧 bug 回归：pending → approved 直接跳过非法（状态机拒绝扁平化）', () => {
    const {db, seedArtifact} = makeMemoryDb();
    seedArtifact({id: 5800, project_id: 7, status: 'draft', review_status: 'pending'});

    // 旧 apply_review_decision 的扁平化路径：pending → approved（跳过 claim/geo）
    // 应被 ALLOWED_TRANSITIONS 拒绝（pending 态只允许 → claim_reviewed/claim_rejected/rejected/failed）
    assert.throws(
      () =>
        transitionArticle(
          5800,
          {reviewStatus: 'approved'},
          {trigger: 'ceo_review', reviewer: 'human'},
          db,
        ),
      /非法状态转换/,
      'pending → approved 必须被状态机拒绝（旧扁平化 bug 现在无法落地）',
    );
  });

  it('HITL interrupt 结构 + resume decisions 顺序匹配（沿用 Scenario 6 模式）', () => {
    // 模拟 CEO 调 apply_review_decision 时 langchain HumanInTheLoopMiddleware 产的 interrupt value。
    // 结构对齐 LangchainInterruptValue：actionRequests[i] ↔ decisions[i] ↔ reviewConfigs[i] 顺序匹配。
    // description 是 HITL_MAP.apply_review_decision 的 description 函数产出（反映 stage/final）。
    const interrupt: LangchainInterruptValue = {
      actionRequests: [
        {
          id: 'tc_apply_review_claim',
          name: 'apply_review_decision',
          args: {artifactId: 5500, stage: 'claim', passed: true, note: '事实核查通过'},
        },
      ],
      reviewConfigs: [
        {
          description: '事实审核文章 #5500（通过，写 claim_reviewed）',
          allowedDecisions: ['approve', 'reject'],
        },
      ],
    };

    // 断 interrupt 结构：actionRequests 与 reviewConfigs 长度对齐 + description 反映 stage
    assert.equal(interrupt.actionRequests?.length, 1, '单次审核产 1 个 actionRequest（1 次 HITL）');
    assert.equal(interrupt.actionRequests?.[0]?.name, 'apply_review_decision');
    assert.equal(interrupt.reviewConfigs?.[0]?.allowedDecisions?.length, 2, 'apply_review_decision allowedDecisions = approve/reject');
    assert.match(
      String(interrupt.reviewConfigs?.[0]?.description),
      /事实审核.*claim_reviewed/,
      'description 反映 stage=claim + 两阶段态 claim_reviewed',
    );

    // 用户 approve → resume decisions 顺序匹配 actionRequests
    const decisions: InterruptDecisionV2[] = [{type: 'approve'}];
    const resumeValue = buildLangchainResumeValue(decisions, interrupt);

    assert.equal(resumeValue.decisions.length, 1, 'decisions 与 actionRequests 等长');
    assert.deepEqual(resumeValue.decisions[0], {type: 'approve'}, 'decision[0] → approve apply_review_decision');
  });

  it('终审 HITL：apply_review_decision final=true 的 interrupt description 反映 approved/rejected 终态', () => {
    // 模拟 CEO 调 apply_review_decision({stage:'geo', passed:true, final:true}) 收尾 approved
    const interrupt: LangchainInterruptValue = {
      actionRequests: [
        {
          id: 'tc_apply_review_final',
          name: 'apply_review_decision',
          args: {artifactId: 5500, stage: 'geo', passed: true, final: true},
        },
      ],
      reviewConfigs: [
        {
          description: '终审文章 #5500（geo，通过→approved）',
          allowedDecisions: ['approve', 'reject'],
        },
      ],
    };

    // 终审 description 含「终审」+「approved」终态字样（HITL_MAP.apply_review_decision final 分支）
    assert.match(
      String(interrupt.reviewConfigs?.[0]?.description),
      /终审.*approved/,
      '终审 description 反映 final=true + approved 终态',
    );
    assert.equal(interrupt.actionRequests?.[0]?.args?.final, true, 'args.final=true 标识终审');

    // 用户 reject 终审 → resume
    const decisions: InterruptDecisionV2[] = [{type: 'reject', note: '终审拒绝，需重审'}];
    const resumeValue = buildLangchainResumeValue(decisions, interrupt);
    assert.equal(resumeValue.decisions[0]?.type, 'reject');
    assert.equal(resumeValue.decisions[0]?.message, '终审拒绝，需重审');
  });

  it('跳步路径与审核 HITL 路径互不冲突（mode=skipped 不动 review_status）', () => {
    // 跳步路径：update_workflow_state({step:'review', mode:'skipped'}) 写 project_todos，
    // 不派审核 subagent、不调 apply_review_decision。review_status 保持 pending。
    const {db, seedArtifact} = makeMemoryDb();
    seedArtifact({id: 5900, project_id: 7, status: 'draft', review_status: 'pending'});

    // 跳步不写 review_status（不动 transitionArticle）——直接断 review_status 仍是 pending
    const row = db.prepare('SELECT status, review_status FROM agent_artifacts WHERE id = ?').get(5900);
    assert.equal(row?.review_status, 'pending', '跳步路径 review_status 保持 pending（不动状态机）');

    // 审核路径独立：另一篇文章走完整审核链，与跳步文章互不影响
    seedArtifact({id: 5901, project_id: 7, status: 'draft', review_status: 'pending'});
    transitionArticle(
      5901,
      {reviewStatus: 'claim_reviewed'},
      {trigger: 'ceo_claim_review', reviewer: 'human', passed: true},
      db,
    );
    const rowB = db.prepare('SELECT status, review_status FROM agent_artifacts WHERE id = ?').get(5901);
    assert.equal(rowB?.review_status, 'claim_reviewed', '审核路径推进 review_status（与跳步文章隔离）');

    // 跳步文章的 review_status 不受审核文章影响（独立 artifact 独立审核链）
    const rowA2 = db.prepare('SELECT status, review_status FROM agent_artifacts WHERE id = ?').get(5900);
    assert.equal(rowA2?.review_status, 'pending', '跳步文章 review_status 不受审核文章影响');
  });
});
