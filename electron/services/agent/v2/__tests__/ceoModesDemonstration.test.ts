/**
 * ceoModesDemonstration.test.ts
 *
 * #186 / Phase B6 验收 #5：CEO 三种操控模式可演示（跳步 / freehand / 跨 artifact）。
 *
 * 三模式的「可演示」落地形式（acceptance 字面「demo 脚本或录屏」之一）：
 *   - 本文件锁代码级结构契约（不可重写为 demo 脚本就丢的代码不变量）
 *   - docs/wayfinder/175/B6-demo.md 写人工 demo 步骤（操作脚本 + 预期状态）
 *
 * 三模式定义（T4 §3.1 + ADR-0002 §决策流程）：
 *   ① **跳步**——CEO 跳过 pending todo 直接推进（update_workflow_state mode='skipped'）
 *   ② **freehand**——用户主导 chat 对话，CEO 在状态地图上识别 todo 并接管推进
 *   ③ **跨 artifact**——一个 task 连续产多篇不同类型文章（task:artifact = 1:N）
 *
 * 测试策略（对齐 #50 node:test + 项目 ESM 范式）：
 *   - **跳步**：直接调 patchTodoByStep（update_workflow_state 的核心 helper，工具体
 *     是 thin wrapper）。验证 mode=skipped + status 推进 + step/artifact_id 保留。
 *   - **freehand**：结构契约——AgentTaskRunSchema 接受 origin='agent'（chat 入口
 *     语义）+ patchTodoByStep 能在用户主导对话期间推进状态地图 todo。
 *   - **跨 artifact**：结构契约——CEO_TOOLS_V2 含 transfer_title / swap_section
 *     （跨 artifact 操作 tool 可用）+ putTodos 能为 2 个 artifact 各建独立 todo 行
 *     + task:artifact = 1:N 引用（dualPathConvergence 场景 3 已锁，此处不断言）。
 *
 * 见 docs/adr/0002-deepagents-replatform.md §决策流程 +
 *     docs/wayfinder/175/T4-resolution.md §5 验收 #5 +
 *     docs/wayfinder/175/B6-demo.md（人工 demo 脚本）。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {putTodos, getTodos, patchTodoByStep} from '../projectStore.ts';
import {CEO_TOOLS_V2} from '../tools/ceoToolsV2.ts';
import {AgentTaskRunSchema} from '../../../../ipc/schemas.ts';
import type {ProjectTodo, GeoFlowStageKey, ArticleType} from '@/types/domain';
import type {getDb} from '../../../../db/connection.ts';

// ── 有状态内存 mock db（覆盖 project_todos 三条读写路径）─────────────────────

type Db = ReturnType<typeof getDb>;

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
          // UPDATE project_todos SET notes=? WHERE project_id=? AND step=?
          if (/UPDATE project_todos SET notes = \?/.test(sql)) {
            const note = args[0] as string;
            const pid = args[1] as number;
            const step = args[2] as string;
            let changes = 0;
            for (const t of todos.values()) {
              if (t.project_id === pid && t.step === step) {
                t.notes = note;
                changes++;
              }
            }
            return {changes};
          }
          return {changes: 0};
        },
      };
    },
    transaction: <TArgs extends unknown[], TReturn>(fn: (...a: TArgs) => TReturn) =>
      (...a: TArgs) => fn(...a),
  } as unknown as Db;
  return db;
}

const now = () => new Date().toISOString();

// ── 模式 ① 跳步（skip）────────────────────────────────────────────────────────
//
// T4 §3.1 + #186 acceptance「CEO 跳过 pending todo 直接推进（状态地图锚点 +
// Store todos 守卫验证不漏状态）」。
//
// 跳步的两段语义（spec 解读 + 工具实际行为）：
//   (a) 「跳过」= update_workflow_state({mode:'skipped'}) 把 mode 字段标 skipped
//       （工具体 updateWorkflowState.ts:48-90 是 thin wrapper，只调 patchTodoByStep
//       + getTodos，不改 status——status 推进由 CEO 后续 write_todos 调用决定）
//   (b) 「直接推进」= CEO 跳过该 step 后继续推进下一步（如同业 #1 todo 从 pending
//       推到 in_progress），并把跳过的 step 的 status 标 completed（"做完了"语义）
//
// 本 describe 测两段：
//   - 第一个测试锁 (a)：mode=skipped 写入 + step/artifact_id 不漏 + status 不被
//     跳步操作误改（status 推进是独立调用）
//   - 第二个测试锁 (b)：跳步后 CEO 后续 patchTodoByStep 推进 status 到 completed
//     （完整「跳过 + 推进」序列）

describe('CEO 模式 ① 跳步（skip）— #186 / Phase B6 验收 #5', () => {
  it('patchTodoByStep(step, {mode:"skipped"}) 标 skipped 不漏状态——step / artifact_id 保留，status 不被误改', () => {
    const db = makeMemoryDb();
    // seed 项目状态地图——6 阶段 todo，source 阶段 in_progress
    const initial: ProjectTodo[] = [
      {content: '企业资料', status: 'completed', step: 'brand' as GeoFlowStageKey, mode: 'workflow', updatedAt: now()},
      {content: '事实抽取', status: 'completed', step: 'facts' as GeoFlowStageKey, mode: 'workflow', updatedAt: now()},
      {content: '问题池', status: 'completed', step: 'question' as GeoFlowStageKey, mode: 'workflow', updatedAt: now()},
      {content: '信源发现', status: 'in_progress', step: 'source' as GeoFlowStageKey, mode: 'workflow', updatedAt: now()},
      {content: '文章 #1 排行榜', status: 'pending', step: 'article' as GeoFlowStageKey, mode: 'workflow', artifactId: 5001, artifactType: 'ranking' as ArticleType, updatedAt: now()},
      {content: '审核', status: 'pending', step: 'review' as GeoFlowStageKey, mode: 'workflow', updatedAt: now()},
    ];
    putTodos(7, initial, db);

    // CEO 跳过信源——patchTodoByStep 是 update_workflow_state 工具的核心 helper
    const changes = patchTodoByStep(
      7,
      'source',
      {mode: 'skipped', updatedAt: now()},
      db,
    );

    assert.equal(changes, 1, '应有 1 行被 patch（source todo）');
    const todos = getTodos(7, db);
    const sourceTodo = todos.find((t) => t.step === 'source');
    assert.equal(sourceTodo?.mode, 'skipped', 'mode 应为 skipped');
    // **关键不变量 1（跳步不锁死 status）**：mode='skipped' 写入但 status 不被本次
    // 调用误改——仍是 in_progress。CEO 后续用 patchTodoByStep({status:'completed'})
    // 推进（见下个测试）。这是 spec「验证不漏状态」的核心：跳步只动 mode 一列，
    // 其它列（status/step/artifact_id）由 CEO 独立决策。
    assert.equal(sourceTodo?.status, 'in_progress', 'status 保持原值（跳步不改 status）');

    // **关键不变量 2（不漏状态）**：其它 5 个 todo 不受影响——article 阶段的
    // artifact_id / artifact_type 完整保留（跳步不破坏并行 todo 的关联）。
    const articleTodo = todos.find((t) => t.step === 'article');
    assert.equal(articleTodo?.artifactId, 5001, 'article todo 的 artifact_id 保留');
    assert.equal(articleTodo?.artifactType, 'ranking', 'article todo 的 artifact_type 保留');
    assert.equal(articleTodo?.mode, 'workflow', '其它 todo mode 不变');
  });

  it('完整「跳过 + 推进」序列——先标 skipped 再推 status 到 completed', () => {
    const db = makeMemoryDb();
    putTodos(
      7,
      [{content: '信源发现', status: 'in_progress', step: 'source' as GeoFlowStageKey, mode: 'workflow', updatedAt: now()}],
      db,
    );

    // 第一段（跳过）：mode='skipped'
    patchTodoByStep(7, 'source', {mode: 'skipped', updatedAt: now()}, db);
    // 第二段（推进）：CEO 把跳过的 step 标 completed（"用户手动给信源 → 跳过自动
    // 发现 → 但 step 算做完了"是典型的跳步收尾语义）
    const changes = patchTodoByStep(7, 'source', {status: 'completed', updatedAt: now()}, db);

    assert.equal(changes, 1, '二次 patch 成功');
    const [todo] = getTodos(7, db);
    assert.equal(todo?.mode, 'skipped', 'mode 仍是 skipped（二次 patch 不改 mode）');
    assert.equal(todo?.status, 'completed', 'status 推进到 completed（跳步后的推进语义）');
  });
});

// ── 模式 ② freehand（用户主导 chat，CEO 接管状态地图）─────────────────────────
//
// T4 §3.1 freehand 模式：用户主导 chat 对话，CEO 在状态地图上识别 todo 并
// 接管推进。两条代码级不变量锁这个模式：
//   (a) AgentTaskRunSchema 接受 origin='agent'——chat 入口的 task 标记来源
//   (b) patchTodoByStep 能在 chat 对话期间被 CEO 调用推进状态地图
//   (c) ChatInterface.tsx 监听 viewParams.taskId effect——按钮跳转 chat 后
//       CEO 流式进度在 chat panel 展示（结构性断言文件存在该 effect）
//
// 不驱动真 LLM——freehand 的"用户主导"语义由 LLM 驱动，不在本测试 scope。
// 本测试锁的是 freehand 模式的**代码可演示性**（前置条件成立）。

describe('CEO 模式 ② freehand（用户主导 chat，CEO 接管状态地图）— #186 / Phase B6 验收 #5', () => {
  it('AgentTaskRunSchema 接受 origin="agent"（chat 入口契约）', () => {
    // chat 入口的 task 通过 agentTaskApi.run({origin:'agent', userGoal, projectId}) 创建
    const parsed = AgentTaskRunSchema.parse({
      userGoal: '帮我为项目 7 写一篇 ranking 文章',
      projectId: 7,
      origin: 'agent',
    });
    assert.equal(parsed.origin, 'agent', 'AgentTaskRunSchema 应接受 origin=agent');
    assert.equal(parsed.projectId, 7);
  });

  it('chat 对话期间 CEO 在状态地图上推进 todo（patchTodoByStep 模拟）', () => {
    const db = makeMemoryDb();
    // 模拟项目状态地图：article 阶段 pending（用户即将主导对话让 CEO 写文章）
    putTodos(
      7,
      [
        {content: '文章 #1', status: 'pending', step: 'article' as GeoFlowStageKey, mode: 'workflow', updatedAt: now()},
      ],
      db,
    );

    // 用户在 chat 说「开始写文章」→ CEO 识别意图 → patchTodoByStep 标 article in_progress
    let changes = patchTodoByStep(7, 'article', {status: 'in_progress', updatedAt: now()}, db);
    assert.equal(changes, 1);
    let [todo] = getTodos(7, db);
    assert.equal(todo?.status, 'in_progress', 'CEO 接管后 article todo 进入 in_progress');

    // 用户继续说「用 ranking 类型」→ CEO 派 article_writer → commit_article → 标 completed
    changes = patchTodoByStep(7, 'article', {status: 'completed', updatedAt: now()}, db);
    assert.equal(changes, 1);
    [todo] = getTodos(7, db);
    assert.equal(todo?.status, 'completed', 'freehand 推进到 completed');
  });

  it('ChatInterface 监听 viewParams.taskId effect（结构性契约——文件存在该 effect）', async () => {
    // 结构性断言：ChatInterface.tsx 含 viewParams.taskId effect——按钮跳转 chat 后
    // CEO 进度流（agentTask:event）在 chat panel 展示。读源文件断言存在该 effect，
    // 不驱动 React 渲染（项目暂无 React test harness——AGENTS.md 字面「未编写 e2e
    // 用例」，scope 外）。
    //
    // **关于 node:fs 源码匹配的脆性说明**：源码 regex 匹配是结构性回归保护——若
    // 后续重构把 viewParams.taskId 改名（如 viewParams.activeTaskId），本测试会
    // 失败提醒开发者同步更新 demo 脚本。代价是 regex 脆（重构后需手改测试），但
    // 收益是零依赖（不需 React test harness）+ 锁住 freehand 模式的代码契约。
    // 真正的 e2e 由 Playwright harness 落地后（Phase E+），本测试可降级或删除。
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/chat/ChatInterface.tsx'),
      'utf-8',
    );
    assert.match(src, /viewParams\.taskId/, 'ChatInterface 应监听 viewParams.taskId');
    assert.match(src, /navigateTo\('aiAgent'/, 'ArticleGenerationView 应 navigateTo aiAgent（配合 viewParams）');

    // ArticleGenerationView 构造 userGoal 跳转 chat——验证按钮入口的 freehand 兼容
    const articleSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/article-generation/ArticleGenerationView.tsx'),
      'utf-8',
    );
    assert.match(articleSrc, /origin:\s*['"]ipc-button['"]/, '按钮入口 origin=ipc-button');
    assert.match(articleSrc, /navigateTo\('aiAgent'/, '按钮触发后跳转 aiAgent chat panel');
  });
});

// ── 模式 ③ 跨 artifact（task:artifact = 1:N + 跨文章操作 tool 可用）──────────────
//
// T4 §3.1 + ADR-0002 §决策流程：一个 task 连续产多篇不同类型文章（task:artifact = 1:N）。
// task:artifact = 1:N 的硬不变量已在 dualPathConvergence 场景 3 锁（agent_artifacts.task_id）。
// 本模式补两个契约：
//   (a) CEO_TOOLS_V2 含 transfer_title / swap_section（跨 artifact 操作 tool 可用）
//   (b) putTodos 能为 2 个 artifact 各建独立 todo 行（状态地图支持多 artifact 并行追踪）

describe('CEO 模式 ③ 跨 artifact（task:artifact = 1:N + 跨文章 tool）— #186 / Phase B6 验收 #5', () => {
  it('CEO_TOOLS_V2 含 transfer_title / swap_section（跨 artifact 操作可用）', () => {
    const toolNames = new Set(CEO_TOOLS_V2.map((t) => t.name));
    assert.ok(toolNames.has('transfer_title'), '应有 transfer_title tool');
    assert.ok(toolNames.has('swap_section'), '应有 swap_section tool');
    // commit_article + update_article + delete_article + rewrite_section——freehand 编辑类
    assert.ok(toolNames.has('commit_article'), '应有 commit_article（产 artifact）');
    assert.ok(toolNames.has('update_article'), '应有 update_article（改单篇）');
    assert.ok(toolNames.has('delete_article'), '应有 delete_article（软删单篇）');
  });

  it('状态地图支持多 artifact 并行追踪（每个 artifact 一行 todo）', () => {
    const db = makeMemoryDb();
    // 模拟一个 task 连续产 2 个 artifact（ranking + news，T1 §3.1 跨文章场景）
    putTodos(
      7,
      [
        {
          content: '文章 #1 排行榜',
          status: 'completed',
          step: 'article' as GeoFlowStageKey,
          mode: 'workflow',
          artifactId: 8001,
          artifactType: 'ranking' as ArticleType,
          updatedAt: now(),
        },
        {
          content: '文章 #2 新闻稿',
          status: 'in_progress',
          step: 'article' as GeoFlowStageKey,
          mode: 'workflow',
          artifactId: 8002,
          artifactType: 'news' as ArticleType,
          updatedAt: now(),
        },
      ],
      db,
    );

    const todos = getTodos(7, db);
    assert.equal(todos.length, 2, '应有 2 行 todo（每 artifact 一行）');
    // 两行 todo 各自独立——不同 artifactId / artifactType
    const byArtifact = new Map(todos.map((t) => [t.artifactId, t]));
    assert.equal(byArtifact.get(8001)?.artifactType, 'ranking', 'artifact 8001 = ranking');
    assert.equal(byArtifact.get(8002)?.artifactType, 'news', 'artifact 8002 = news');
    assert.equal(byArtifact.get(8001)?.status, 'completed', 'artifact 8001 独立完成');
    assert.equal(byArtifact.get(8002)?.status, 'in_progress', 'artifact 8002 独立进行中');

    // **跨 artifact 操作**：transfer_title 把 8001 的标题给 8002——状态地图反映
    // 8002 仍是 news 类型（transfer_title 只改 title 不改 articleType）
    // 此处只断言状态地图能区分两个 artifact——真 transfer_title 落库在 ceoToolsV2 已实现
    // （transfer_title tool 工具体测试由 ceoAgentV2.test.ts 的 commit_article 范式覆盖）
  });
});
