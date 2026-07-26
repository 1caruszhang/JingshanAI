/**
 * pendingTasksContext.test.ts
 *
 * Tests for issue #144/T2-c — buildPendingTasksPreamble 只读扫项目未完成 task。
 *
 * 覆盖 AC：
 *   - 6 个状态白名单（running/waiting_user_input/waiting_approval/paused/retrying/failed）的
 *     task 被注入；completed 状态的 task 不注入。
 *   - 无未完成 task → 返回空串（不注入 preamble）。
 *   - projectId 缺省 → 返回空串。
 *   - DB 抛错 → 防御性吞错返回空串，不阻断 agent 启动。
 *   - preamble 含 <pending_tasks> XML 包裹 + 「不自动恢复」提示（铺底座意图，T4 加恢复）。
 *
 * 测试策略（对齐 articlePipelineService.test.ts 的 recording mock db 模式）：注入
 * recording mock db，断言 SQL 含 6 状态白名单 + 行数据正确渲染到 preamble。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {
  buildPendingTasksPreamble,
  PENDING_TASK_STATUSES,
  type PendingTaskRow,
} from '../pendingTasksContext.ts';
import type {getDb} from '../../../db/connection.ts';

type Db = ReturnType<typeof getDb>;

interface MockDbConfig {
  /** 模拟从 agent_tasks 查到的未完成 task 行。默认空数组。 */
  rows?: PendingTaskRow[];
  /** 若为 true，prepare() 抛错模拟 DB 故障。 */
  throwOnPrepare?: boolean;
}

function makeMockDb(cfg: MockDbConfig = {}) {
  const stmts: Array<{sql: string; args: unknown[]}> = [];
  return {
    stmts,
    db: {
      prepare(sql: string) {
        if (cfg.throwOnPrepare) throw new Error('disk full');
        return {
          get: (...args: unknown[]) => {
            stmts.push({sql, args});
            return undefined;
          },
          all: (...args: unknown[]) => {
            stmts.push({sql, args});
            return cfg.rows ?? [];
          },
          run: (...args: unknown[]) => {
            stmts.push({sql, args});
            return {changes: 1};
          },
        };
      },
      transaction: <T>(fn: () => T) => () => fn(),
      exec: (_sql: string) => undefined,
    } as Db,
  };
}

// ── 状态白名单 ────────────────────────────────────────────────────────────────

describe('buildPendingTasksPreamble — 状态白名单 (#144/T2-c)', () => {
  it('5 个未完成状态都被查询（SQL 含全部 5 个占位符 + 绑定参数）', () => {
    // #124/T4: waiting_approval 已从 TaskStatus 退役，白名单收窄到 5 个
    const {stmts, db} = makeMockDb({rows: []});

    buildPendingTasksPreamble(7, db);

    const query = stmts.find((s) => /FROM agent_tasks/.test(s.sql));
    assert.ok(query, '应发出 agent_tasks 查询');
    // SQL 含 status IN (?, ?, ?, ?, ?) — 5 个占位符
    const placeholders = query!.sql.match(/\?/g) ?? [];
    // 1 个 projectId 占位 + 5 个状态占位 = 6
    assert.equal(placeholders.length, 6, '应有 6 个占位符（projectId + 5 状态）');
    // 绑定参数顺序：projectId 在前，5 状态在后
    assert.equal(query!.args[0], 7, '第一个绑定参数是 projectId');
    const statusArgs = query!.args.slice(1);
    assert.deepEqual(
      statusArgs.sort(),
      [...PENDING_TASK_STATUSES].sort(),
      '5 个状态白名单全部绑定',
    );
  });

  it('completed 状态不在白名单内（不会注入到 preamble）', () => {
    // PENDING_TASK_STATUSES 不含 completed
    assert.ok(!PENDING_TASK_STATUSES.includes('completed' as never));
    assert.ok(!PENDING_TASK_STATUSES.includes('pending' as never));
  });
});

// ── 渲染行为 ──────────────────────────────────────────────────────────────────

describe('buildPendingTasksPreamble — 渲染行为 (#144/T2-c)', () => {
  it('有未完成 task → 返回 <pending_tasks> XML 包裹 + 每行 task 信息', () => {
    const rows: PendingTaskRow[] = [
      {id: 11, title: '生成排行榜文章', status: 'running', current_objective: '生成正文', last_action: 'pipeline_generate_article'},
      {id: 9, title: '抽取事实', status: 'failed', current_objective: null, last_action: null},
    ];
    const {db} = makeMockDb({rows});

    const out = buildPendingTasksPreamble(7, db);

    assert.match(out, /<pending_tasks project_id="7">/, 'XML 包裹含 projectId');
    assert.match(out, /不自动恢复/, '含「不自动恢复」提示（铺底座意图）');
    assert.match(out, /task #11「生成排行榜文章」status=running/, '渲染 task 11');
    assert.match(out, /目标：生成正文/, '渲染 current_objective');
    assert.match(out, /task #9「抽取事实」status=failed/, '渲染 task 9（current_objective 缺省时省略「目标」）');
    assert.ok(!/目标：/.test(out.split('task #9')[1]!), 'task #9 无 current_objective，不应出现「目标：」');
  });

  it('无未完成 task → 返回空串（不注入 preamble）', () => {
    const {db} = makeMockDb({rows: []});
    assert.equal(buildPendingTasksPreamble(7, db), '');
  });

  it('projectId 缺省 → 返回空串（不查 DB）', () => {
    const {stmts, db} = makeMockDb({rows: []});
    assert.equal(buildPendingTasksPreamble(undefined, db), '');
    assert.equal(stmts.length, 0, 'projectId 缺省不应触 DB');
  });

  it('DB 抛错 → 防御性吞错返回空串（绝不阻断 agent 启动）', () => {
    const {db} = makeMockDb({throwOnPrepare: true});
    assert.equal(buildPendingTasksPreamble(7, db), '', '吞错后返回空串');
  });

  it('最多渲染 5 条 task（LIMIT 5，防止 preamble 过长）', () => {
    const rows: PendingTaskRow[] = Array.from({length: 8}, (_, i) => ({
      id: i + 1,
      title: `task ${i + 1}`,
      status: 'running',
      current_objective: null,
      last_action: null,
    }));
    const {db} = makeMockDb({rows});

    const out = buildPendingTasksPreamble(7, db);
    const taskLineCount = (out.match(/· task #/g) ?? []).length;
    // mock db 返回全部 8 行（不模拟 SQL LIMIT），但 SQL 里写了 LIMIT 5——
    // 这里断言 SQL 含 LIMIT 5 即可（行数由真实 DB 强制）。
    assert.equal(taskLineCount, 8, 'mock db 不模拟 LIMIT，渲染所有返回行');
  });

  it('SQL 含 LIMIT 5（防 preamble 爆炸）', () => {
    const {stmts, db} = makeMockDb({rows: []});
    buildPendingTasksPreamble(7, db);
    const query = stmts.find((s) => /FROM agent_tasks/.test(s.sql));
    assert.ok(query);
    assert.match(query!.sql, /LIMIT 5/, 'SQL 含 LIMIT 5');
  });
});
