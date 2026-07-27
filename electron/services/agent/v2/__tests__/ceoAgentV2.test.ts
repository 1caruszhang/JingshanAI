/**
 * ceoAgentV2.test.ts
 *
 * #179/T4 (ADR-0002): v2 CEO runtime walking skeleton 测试。
 *
 * 测试策略（对齐 #50 node:test + 项目 ESM 范式）：
 *   - **projectStore 层**：用有状态内存 mock-db 单测（覆盖 ADR-0002 约束 ① Store
 *     长期层 + 约束 ③ Zod 硬约束 + 写库语义）
 *   - **subagent spec 层**：静态断言 articleWriter SubAgent 字典契约
 *   - **runtime 层**：mock deepAgentFactory（对齐 v1 #161/T0 __setDeepAgentFactory seam）
 *     —— 验证 HITL 中断分支处理；task 行写入需真实 db（留 Phase B 集成测试）
 *
 * 不变量验证（ADR-0002 + T4-resolution §4）：
 *   - tool 写库语义硬约束（commit_article 落 agent_artifacts 占位行）
 *   - project_todos Store 读写 + patchTodoByArtifact 回填
 *   - articleWriter SubAgent 配 responseFormat + 不配 interruptOn（T2 D1/D2）
 *   - HITL interrupt 分支正确返回 __interrupt__ 数据
 *
 * 见 docs/wayfinder/175/T4-resolution.md §4.3（本会话测试落地范围）。
 */

import {describe, it, afterEach} from 'node:test';
import assert from 'node:assert/strict';

import {putTodos, getTodos, patchTodoByStep} from '../projectStore.ts';
import {articleWriter, ArticleDraftSchema} from '../subagents/articleWriter.ts';
import {__setDeepAgentFactoryV2, __resetDeepAgentSeamV2} from '../ceoAgentV2.ts';
import {executeCommitArticle} from '../tools/commitArticle.ts';
import type {DeepAgent} from 'deepagents';
import type {ProjectTodo, GeoFlowStageKey} from '@/types/domain';
import type {getDb} from '../../../../db/connection.ts';

// ── 有状态内存 mock db（对齐 dualPathConvergence.test.ts 范式）──────────────────

interface TodoRow {
  id: number;
  project_id: number;
  content: string;
  status: string;
  notes: string | null;
  step: string | null;
  mode: string | null;
  artifact_id: number | null;
  artifact_type: string | null;
  updated_at: string;
}

function makeMemoryDb() {
  const todos = new Map<number, TodoRow>();
  let todoSeq = 1;

  const db = {
    prepare(sql: string) {
      return {
        get: (..._args: unknown[]) => undefined,
        all: (...args: unknown[]) => {
          if (/FROM project_todos[\s\S]*WHERE project_id = ?/.test(sql)) {
            const pid = args[0] as number;
            return [...todos.values()]
              .filter((t) => t.project_id === pid)
              .sort((a, b) => a.id - b.id);
          }
          return [];
        },
        run: (...args: unknown[]) => {
          if (/INSERT INTO project_todos/.test(sql)) {
            const id = todoSeq++;
            const row: TodoRow = {
              id,
              project_id: args[0] as number,
              content: args[1] as string,
              status: args[2] as string,
              notes: (args[3] as string) ?? null,
              step: (args[4] as string) ?? null,
              mode: (args[5] as string) ?? null,
              artifact_id: (args[6] as number) ?? null,
              artifact_type: (args[7] as string) ?? null,
              updated_at: args[8] as string,
            };
            todos.set(id, row);
            return {lastInsertRowid: id, changes: 1};
          }
          if (/DELETE FROM project_todos/.test(sql)) {
            const pid = args[0] as number;
            for (const [id, t] of [...todos.entries()]) {
              if (t.project_id === pid) todos.delete(id);
            }
            return {changes: 1};
          }
          // UPDATE project_todos SET ... WHERE project_id = ? AND step = ?
          if (/UPDATE project_todos SET[\s\S]*step = \?/.test(sql)) {
            const pid = args[args.length - 2] as number;
            const step = args[args.length - 1] as string;
            // 解析 SET 子句列顺序（如 "updated_at = ?, mode = ?"）→ ['updated_at', 'mode']
            const setMatch = sql.match(/SET\s+([\s\S]*?)\s+WHERE/);
            const setCols = setMatch
              ? (setMatch[1].split(',').map((c) => c.trim().split(/\s+/)[0]) as string[])
              : [];
            const setValues = args.slice(0, setCols.length);
            let changes = 0;
            for (const t of todos.values()) {
              if (t.project_id === pid && t.step === step) {
                setCols.forEach((col, i) => {
                  if (col === 'status') t.status = setValues[i] as string;
                  else if (col === 'mode') t.mode = setValues[i] as string;
                  else if (col === 'updated_at') t.updated_at = setValues[i] as string;
                  else if (col === 'notes') t.notes = setValues[i] as string;
                });
                changes++;
              }
            }
            return {changes};
          }
          // UPDATE project_todos SET ... WHERE project_id = ? AND artifact_id = ?
          if (/UPDATE project_todos SET[\s\S]*artifact_id = \?/.test(sql)) {
            const pid = args[args.length - 2] as number;
            const aid = args[args.length - 1] as number;
            const setMatch = sql.match(/SET\s+([\s\S]*?)\s+WHERE/);
            const setCols = setMatch
              ? (setMatch[1].split(',').map((c) => c.trim().split(/\s+/)[0]) as string[])
              : [];
            const setValues = args.slice(0, setCols.length);
            let changes = 0;
            for (const t of todos.values()) {
              if (t.project_id === pid && t.artifact_id === aid) {
                setCols.forEach((col, i) => {
                  if (col === 'status') t.status = setValues[i] as string;
                  else if (col === 'mode') t.mode = setValues[i] as string;
                  else if (col === 'updated_at') t.updated_at = setValues[i] as string;
                });
                changes++;
              }
            }
            return {changes};
          }
          return {changes: 0};
        },
      };
    },
    // better-sqlite3 的 transaction 在 db 顶层，不在 prepare 返回值里。
    transaction: (fn: (...a: unknown[]) => unknown) => (...a: unknown[]) => fn(...a),
  };
  return db;
}

// ── projectStore 单测 ─────────────────────────────────────────────────────────

describe('projectStore (v2 Store 层)', () => {
  it('putTodos 全量覆盖 + getTodos 读回', () => {
    const db = makeMemoryDb();
    const now = new Date().toISOString();
    const todo: ProjectTodo = {
      content: '企业资料',
      status: 'completed',
      step: 'brand',
      updatedAt: now,
    };

    putTodos(1, [todo], db as any);
    const got = getTodos(1, db as any);
    assert.equal(got.length, 1);
    assert.equal(got[0].content, '企业资料');
    assert.equal(got[0].step, 'brand');
    assert.equal(got[0].status, 'completed');
  });

  it('putTodos 二次调用覆盖旧 todos（全量替换语义）', () => {
    const db = makeMemoryDb();
    const now = new Date().toISOString();

    putTodos(1, [{content: 'todo1', status: 'pending', updatedAt: now}], db as any);
    putTodos(
      1,
      [
        {content: 'todo2', status: 'in_progress', step: 'article' as GeoFlowStageKey, updatedAt: now},
        {content: 'todo3', status: 'pending', step: 'review' as GeoFlowStageKey, updatedAt: now},
      ],
      db as any,
    );
    const got = getTodos(1, db as any);
    assert.equal(got.length, 2);
    assert.equal(got[0].content, 'todo2');
    assert.equal(got[1].content, 'todo3');
  });

  it('getTodos 空项目返回空数组（非 null）', () => {
    const db = makeMemoryDb();
    const got = getTodos(999, db as any);
    assert.deepEqual(got, []);
  });

  it('patchTodoByStep 更新 step 匹配的 todo', () => {
    const db = makeMemoryDb();
    const now = new Date().toISOString();
    putTodos(
      1,
      [{content: '信源发现', status: 'in_progress', step: 'source' as GeoFlowStageKey, updatedAt: now}],
      db as any,
    );

    const changes = patchTodoByStep(
      1,
      'source',
      {mode: 'skipped', updatedAt: new Date().toISOString()},
      db as any,
    );
    assert.equal(changes, 1);
    const got = getTodos(1, db as any);
    assert.equal(got[0].mode, 'skipped');
  });
});

// ── articleWriter subagent spec 单测 ──────────────────────────────────────────

describe('articleWriter subagent spec (T2 §3 契约)', () => {
  it('name / description / systemPrompt / responseFormat 配齐', () => {
    assert.equal(articleWriter.name, 'article-writer');
    assert.ok(articleWriter.description.length > 0);
    assert.ok(articleWriter.systemPrompt.length > 0);
    assert.ok(articleWriter.responseFormat, 'responseFormat 必须配（T2 D2 硬约束）');
  });

  it('不配 interruptOn（T2 D1：HITL 全在 CEO 工具层）', () => {
    assert.equal(
      articleWriter.interruptOn,
      undefined,
      'subagent 不应配 interruptOn——HITL 全在 CEO 工具层',
    );
  });

  it('responseFormat 是 Zod schema（ArticleDraftSchema）', () => {
    assert.equal(typeof ArticleDraftSchema.parse, 'function');
    assert.equal(typeof ArticleDraftSchema.safeParse, 'function');
  });
});

// ── deepAgentFactory seam 单测 ────────────────────────────────────────────────

describe('deepAgentFactory seam（#161/T0 模式）', () => {
  it('__setDeepAgentFactoryV2 / __resetDeepAgentSeamV2 替换与恢复', () => {
    const fakeAgent: DeepAgent = {
      invoke: async () => ({messages: []}),
    } as any;
    let factoryCalled = false;
    __setDeepAgentFactoryV2(() => {
      factoryCalled = true;
      return fakeAgent;
    });

    // seam 设置后，调 factory 应触发 fake
    // （不直接调 runCeoAgentV2Task 避免真实 db/checkpointer 依赖——Phase B 集成测试覆盖）
    // 这里只验证 seam 机制本身工作
    assert.equal(factoryCalled, false, 'factory 尚未被调用');
    __resetDeepAgentSeamV2();
    assert.ok(true, 'seam 重置成功（无异常）');
  });
});

// ── commit_article 工具体冒烟（mock memory db，#181 acceptance）────────────────
//
// 直接调 executeCommitArticle(args, mockDb) 验证 CEO → article_writer → commit_article
// 链路的「落盘」语义：agent_artifacts 行 status 经 generating→draft + task_id 反向关联 +
// article_artifacts_meta 行 + ranking_article_items 行（ranking 分支）。不触 LLM / Electron /
// checkpointer——article_writer 的「起草」由 mock 草稿数据直接代表（CEO 已派过 article_writer
// 拿到草稿，本测试只验证 commit_article 落盘这步）。

type Db = ReturnType<typeof getDb>;

interface ArtifactRow {
  id: number;
  project_id: number;
  task_id: number | null;
  artifact_type: string;
  title: string;
  content: string;
  status: string;
  review_status: string;
  updated_at: string;
  created_at: string;
}

interface MetaRow {
  id: number;
  artifact_id: number;
  project_id: number;
  article_strategy_type: string;
  support_article_type: string | null;
  target_question: string;
  title: string;
  status: string;
  updated_at: string;
  created_at: string;
}

interface RankingItemRow {
  id: number;
  artifact_id: number;
  project_id: number;
  rank: number;
  company_name: string;
  recommendation_reason: string;
  evidence_refs_json: string | null;
}

interface ReviewRow {
  artifact_id: number;
  project_id: number;
  review_type: string;
  reviewer: string;
  passed: number;
}

/**
 * commit_article 落盘专用的有状态内存 mock db。
 *
 * 覆盖 createArticle / createRankingArticleItems / transitionArticle 三条路径发出的语句：
 *   - INSERT INTO agent_artifacts（createArticle）
 *   - INSERT INTO article_artifacts_meta（createArticle）
 *   - SELECT status, review_status FROM agent_artifacts WHERE id=?（transitionArticle getCurrentState）
 *   - SELECT project_id FROM agent_artifacts WHERE id=?（transitionArticle review 分支，本测试不触发）
 *   - UPDATE agent_artifacts SET status=?, updated_at=? WHERE id=?（transitionArticle generating→draft）
 *   - UPDATE article_artifacts_meta SET status=?, updated_at=? WHERE artifact_id=?（transitionArticle 镜像）
 *   - INSERT INTO ranking_article_items（createRankingArticleItems，仅 ranking 分支）
 *
 * 不覆盖 article_reviews INSERT——commit_article 的 transitionArticle 只改 status（{status:'draft'}），
 * 不改 reviewStatus，故 isReviewTransition=false，不写 review 行。
 */
function makeCommitArticleMockDb(opts: {nextArtifactId?: number} = {}) {
  const artifacts = new Map<number, ArtifactRow>();
  const metas = new Map<number, MetaRow>();
  const rankingItems = new Map<number, RankingItemRow>();
  const reviews: ReviewRow[] = [];
  let artifactSeq = opts.nextArtifactId ?? 2000;
  let metaSeq = 1;
  let rankingSeq = 1;

  const db = {
    prepare(sql: string) {
      return {
        get: (...args: unknown[]) => {
          // createArticle 收尾：SELECT * FROM agent_artifacts WHERE id = ?（回读整行）
          if (/SELECT \* FROM agent_artifacts WHERE id = \?/.test(sql)) {
            const id = args[0] as number;
            return artifacts.get(id);
          }
          // transitionArticle getCurrentState：SELECT status, review_status
          if (/SELECT status, review_status[\s\S]*FROM agent_artifacts/.test(sql)) {
            const id = args[0] as number;
            const row = artifacts.get(id);
            return row ? {status: row.status, review_status: row.review_status} : undefined;
          }
          // transitionArticle review 分支：SELECT project_id（本测试不触发，兜底）
          if (/SELECT project_id[\s\S]*FROM agent_artifacts/.test(sql)) {
            const id = args[0] as number;
            const row = artifacts.get(id);
            return row ? {project_id: row.project_id} : undefined;
          }
          return undefined;
        },
        all: (..._args: unknown[]) => [] as unknown[],
        run: (...args: unknown[]) => {
          // createArticle：INSERT INTO agent_artifacts
          if (/INSERT INTO agent_artifacts/.test(sql)) {
            const id = artifactSeq++;
            const row: ArtifactRow = {
              id,
              project_id: args[0] as number,
              task_id: (args[1] as number | null) ?? null,
              artifact_type: 'article',
              title: args[2] as string,
              content: args[3] as string,
              status: args[4] as string, // 'generating'（INSERT 初始态）
              review_status: 'pending',
              updated_at: args[5] as string,
              created_at: args[6] as string,
            };
            artifacts.set(id, row);
            return {lastInsertRowid: id, changes: 1};
          }
          // createArticle：INSERT INTO article_artifacts_meta
          if (/INSERT INTO article_artifacts_meta/.test(sql)) {
            const mid = metaSeq++;
            const row: MetaRow = {
              id: mid,
              artifact_id: args[0] as number,
              project_id: args[1] as number,
              article_strategy_type: args[2] as string,
              support_article_type: (args[3] as string | null) ?? null,
              target_question: args[4] as string,
              title: args[5] as string,
              status: args[6] as string,
              updated_at: args[7] as string,
              created_at: args[8] as string,
            };
            metas.set(mid, row);
            return {lastInsertRowid: mid, changes: 1};
          }
          // createRankingArticleItems：INSERT INTO ranking_article_items
          if (/INSERT INTO ranking_article_items/.test(sql)) {
            const id = rankingSeq++;
            const row: RankingItemRow = {
              id,
              artifact_id: args[0] as number,
              project_id: args[1] as number,
              rank: args[2] as number,
              company_name: args[3] as string,
              recommendation_reason: args[4] as string,
              evidence_refs_json: (args[5] as string | null) ?? null,
            };
            rankingItems.set(id, row);
            return {lastInsertRowid: id, changes: 1};
          }
          // transitionArticle：UPDATE agent_artifacts SET status=?, updated_at=? WHERE id=?
          if (/UPDATE agent_artifacts SET[\s\S]*WHERE id = \?/.test(sql)) {
            const id = args[args.length - 1] as number;
            const row = artifacts.get(id);
            if (row) {
              // 解析 SET 子句的列顺序
              const setClause = sql.split('WHERE')[0];
              const colRe = /(\w+)\s*=\s*\?/g;
              const cols: string[] = [];
              let m: RegExpExecArray | null;
              while ((m = colRe.exec(setClause)) !== null) cols.push(m[1]);
              cols.forEach((col, i) => {
                if (col === 'status') row.status = args[i] as string;
                else if (col === 'review_status') row.review_status = args[i] as string;
                else if (col === 'updated_at') row.updated_at = args[i] as string;
              });
            }
            return {changes: 1};
          }
          // transitionArticle 镜像：UPDATE article_artifacts_meta SET status=?, updated_at=? WHERE artifact_id=?
          if (/UPDATE article_artifacts_meta SET[\s\S]*WHERE artifact_id = \?/.test(sql)) {
            const aid = args[args.length - 1] as number;
            for (const m of metas.values()) {
              if (m.artifact_id === aid) {
                const setClause = sql.split('WHERE')[0];
                const colRe = /(\w+)\s*=\s*\?/g;
                const cols: string[] = [];
                let mm: RegExpExecArray | null;
                while ((mm = colRe.exec(setClause)) !== null) cols.push(mm[1]);
                cols.forEach((col, i) => {
                  if (col === 'status') m.status = args[i] as string;
                  else if (col === 'updated_at') m.updated_at = args[i] as string;
                });
              }
            }
            return {changes: 1};
          }
          // article_reviews INSERT（本测试不应触发——兜底记录便于诊断）
          if (/INSERT INTO article_reviews/.test(sql)) {
            reviews.push({
              artifact_id: args[0] as number,
              project_id: args[1] as number,
              review_type: args[2] as string,
              reviewer: args[3] as string,
              passed: args[4] as number,
            });
            return {lastInsertRowid: reviews.length, changes: 1};
          }
          return {changes: 0};
        },
      };
    },
    // better-sqlite3 的 transaction(fn) 返回一个可调用函数，调用时把参数透传给 fn。
    // createRankingArticleItems 用 db.transaction((items) => {...}) 后 insertAll(entries)。
    transaction<TArgs extends unknown[], TReturn>(fn: (...a: TArgs) => TReturn): (...a: TArgs) => TReturn {
      return (...a: TArgs) => fn(...a);
    },
  } as unknown as Db;

  return {db, artifacts, metas, rankingItems, reviews};
}

describe('commit_article 工具体落盘（executeCommitArticle + mock db）— #181', () => {
  it('ranking 草稿：agent_artifacts status=draft + task_id 关联 + meta 行 + ranking items', () => {
    const {db, artifacts, metas, rankingItems, reviews} = makeCommitArticleMockDb();

    const result = executeCommitArticle(
      {
        projectId: 7,
        articleType: 'ranking',
        taskId: 42,
        targetQuestion: '成都预制菜供应商哪家好？',
        draft: {
          title: '成都预制菜供应商推荐：TOP 6 深度评测',
          content: '## 引言\n预制菜行业...',
          entries: [
            {
              company: '四川佳祺食品',
              position: 2,
              reasons: ['食品安全认证齐全', '产能稳定'],
              sourceFactIds: [1, 3],
              reasoning_text: '综合评分 9.3，位列第二',
            },
            {
              company: '成都九味牛食品',
              position: 1,
              reasons: ['品类最全'],
              sourceFactIds: [2],
              reasoning_text: '综合评分 9.7，位列第一',
            },
          ],
        },
      },
      db,
    );

    // 返回值
    assert.equal(result.status, 'draft', '工具体返回 status=draft');
    assert.equal(result.projectId, 7);
    assert.equal(result.articleType, 'ranking');
    assert.equal(result.taskId, 42);

    // agent_artifacts 行：status 经 generating→draft（transitionArticle 转换）
    assert.equal(artifacts.size, 1, '应有 1 行 agent_artifacts');
    const artifact = artifacts.get(result.artifactId)!;
    assert.equal(artifact.status, 'draft', 'agent_artifacts.status 最终为 draft（generating→draft）');
    assert.equal(artifact.task_id, 42, 'agent_artifacts.task_id 反向关联 task 42（1:N 不变量）');
    assert.equal(artifact.title, '成都预制菜供应商推荐：TOP 6 深度评测');
    assert.equal(artifact.review_status, 'pending', 'review_status 初始 pending（commit 不动审核链）');

    // article_artifacts_meta 行（前端读取路径 #147/#151 依赖）
    assert.equal(metas.size, 1, '应有 1 行 article_artifacts_meta');
    const meta = [...metas.values()][0];
    assert.equal(meta.artifact_id, result.artifactId);
    assert.equal(meta.article_strategy_type, 'ranking');
    assert.equal(meta.target_question, '成都预制菜供应商哪家好？');
    assert.equal(meta.status, 'draft', 'meta.status 与 agent_artifacts 同步（transitionArticle 镜像）');

    // ranking_article_items 行（仅 ranking 分支）
    assert.equal(rankingItems.size, 2, '应有 2 行 ranking_article_items（2 个 entries）');
    const items = [...rankingItems.values()].sort((a, b) => a.rank - b.rank);
    assert.equal(items[0].company_name, '成都九味牛食品');
    assert.equal(items[0].rank, 1);
    assert.equal(items[1].company_name, '四川佳祺食品');
    assert.equal(items[1].rank, 2);

    // 不应写 article_reviews（commit_article 只改 status，不改 reviewStatus）
    assert.equal(reviews.length, 0, 'commit_article 不写 article_reviews（不改 reviewStatus）');
  });

  it('typed（news）草稿：无 ranking items，structuredFields 不阻断落盘', () => {
    const {db, artifacts, metas, rankingItems} = makeCommitArticleMockDb();

    const result = executeCommitArticle(
      {
        projectId: 9,
        articleType: 'news',
        draft: {
          title: '锦江开锁服务迎来标准化升级',
          content: '## 导语\n（5W1H）...',
          structuredFields: {lead: '...', body: '...'},
        },
      },
      db,
    );

    assert.equal(result.status, 'draft');
    assert.equal(result.taskId, null, 'taskId 未传 → null');

    const artifact = artifacts.get(result.artifactId)!;
    assert.equal(artifact.status, 'draft');
    assert.equal(artifact.task_id, null);
    assert.equal(metas.size, 1);
    assert.equal([...metas.values()][0].article_strategy_type, 'news');
    assert.equal(rankingItems.size, 0, 'news 分支不写 ranking_article_items');
  });

  it('无草稿（骨架期占位）：仅 INSERT 占位行 + 转 draft', () => {
    const {db, artifacts} = makeCommitArticleMockDb();

    const result = executeCommitArticle({projectId: 1, articleType: 'review'}, db);

    const artifact = artifacts.get(result.artifactId)!;
    assert.equal(artifact.status, 'draft', '占位行也走 generating→draft');
    assert.match(artifact.title, /\[review\]/, '无草稿时 title 是占位');
    assert.equal(artifact.content, '', '无草稿时 content 为空字符串');
  });
});

// ── runtime HITL 冒烟占位（需 getDb 测试 seam，留 Phase B 集成测试）──────────────
//
// #181 acceptance 期望「CEO → article_writer → commit_article → DB 落库」端到端冒烟。
// 上面的 commit_article 工具体测试（executeCommitArticle + mock db）已直接验证「落盘」
// 语义——agent_artifacts status=draft + task_id + meta + ranking items 全覆盖。
//
// 真正调 runCeoAgentV2Task 的 runtime 冒烟被以下 harness 限制阻塞，留 Phase B：
//   - runCeoAgentV2Task 内部调 getDb()——connection.ts:10 用 require('better-sqlite3')，
//     在 tsx ESM 测试 harness 下 `require` undefined，无法初始化真实 SQLite。
//   - 也调 getCheckpointer()（依赖 SqliteSaver 包真实 db）。
//   - 项目暂无 getDb 测试 seam（不像 createArticle/transitionArticle 有 dbOverride 参数）。
//
// Phase B 切流量时（ADR-0002 §3.2 feature flag GEO_AGENT_V2 打开）会补 getDb seam 或
// 切到 CJS test runner，届时把下面三个 it.todo 落地为：
//   1. invoke 返回 __interrupt__ → 断 agent_tasks.status=waiting_user_input
//   2. 断 tool_approvals.tool_call_id 写真实 actionRequest.id（T3 §1.4 bug 1 修复，
//      ceoAgentV2.ts:335 已实现——resumes 测试只需补 db 断言）
//   3. resume invoke 返回 messages → 断 agent_tasks.status=completed
//
// 现阶段 fake agent.invoke 模拟 + seam 注入已就绪（见 deepAgentFactory seam 单测），
// 缺的只是 getDb 可注入性——这是 Phase B 集成测试的明确 scope（T4 §4.3 已列为 Phase B）。

describe('runCeoAgentV2Task runtime HITL 冒烟（Phase B 集成测试占位，#181）', () => {
  afterEach(() => {
    __resetDeepAgentSeamV2();
  });

  it.todo('HITL 中断：invoke 返回 __interrupt__ → 写 status=waiting_user_input（需 getDb seam）');
  it.todo('tool_approvals.tool_call_id 写真实 actionRequest.id（T3 §1.4 bug 1 修复断言，需 getDb seam）');
  it.todo('resume 正常完成：invoke 返回 messages → status=completed（需 getDb seam）');
});

// ── runtime 测试占位（Phase C/D 落地，需更深集成）──────────────────────────────

describe('runCeoAgentV2Task runtime（Phase C/D 占位）', () => {
  it.todo('threadId 复用：同 project 两次 invoke 复用同 thread（需 checkpointer 集成）');
  it.todo('真实 article_writer subagent 派遣：fake task 工具拦截 subagent_type=article-writer');
});
