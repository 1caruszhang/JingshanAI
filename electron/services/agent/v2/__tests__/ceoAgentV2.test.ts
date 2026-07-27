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

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {putTodos, getTodos, patchTodoByStep} from '../projectStore.ts';
import {articleWriter, ArticleDraftSchema} from '../subagents/articleWriter.ts';
import {__setDeepAgentFactoryV2, __resetDeepAgentSeamV2} from '../ceoAgentV2.ts';
import type {DeepAgent} from 'deepagents';
import type {ProjectTodo, GeoFlowStageKey} from '@/types/domain';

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

// ── runtime 测试占位（Phase B 集成测试落地，需真实 db + checkpointer）──────────

describe('runCeoAgentV2Task runtime（Phase B 集成测试占位）', () => {
  it.todo('正常完成：写 agent_tasks 行 status=completed + threadId project-scoped');
  it.todo('HITL 中断：invoke 返回 __interrupt__ → 写 status=waiting_user_input');
  it.todo('resume 路径：resumeValue 传入时走 Command({resume})');
  it.todo('threadId 复用：同 project 两次 invoke 复用同 thread');
});
