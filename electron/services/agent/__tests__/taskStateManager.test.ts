/**
 * taskStateManager.test.ts
 *
 * #124/T4: transitionTask 状态机测试（参照 articleWorkflowService.test.ts 风格）。
 *
 * 测试策略：注入 mock db（内存状态 + prepare 按 SQL 模式分发 get/all/run + transaction）。
 * 覆盖：合法转换 / 非法转换抛 InvalidTaskTransitionError / 终态无出边 /
 *   safeTransitionTask 吞错 / markTaskFailed 便捷方法 / touchHeartbeat 单点 /
 *   getRetryBudget / incrementAttemptCount / created+cancelled 带外态拒绝作为 target。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {
  transitionTask,
  safeTransitionTask,
  markTaskFailed,
  touchHeartbeat,
  getRetryBudget,
  incrementAttemptCount,
  isLegalTaskTransition,
  InvalidTaskTransitionError,
  ACTIVE_TASK_STATUSES,
} from '../taskStateManager.ts';

/** 内存 db：模拟 better-sqlite3 的 prepare/get/run + transaction。 */
function makeDb(initial: {
  status: string;
  attempt_count?: number;
  max_retry_count?: number;
}) {
  const state = {
    status: initial.status,
    attempt_count: initial.attempt_count ?? 0,
    max_retry_count: initial.max_retry_count ?? 3,
    last_heartbeat_at: null as string | null,
    last_action: null as string | null,
    current_objective: null as string | null,
    completed_at: null as string | null,
  };

  return {
    state,
    prepare(sql: string) {
      return {
        get: (..._args: unknown[]) => {
          if (/SELECT status FROM agent_tasks/.test(sql)) {
            return {status: state.status};
          }
          if (/SELECT attempt_count, max_retry_count/.test(sql)) {
            return {attempt_count: state.attempt_count, max_retry_count: state.max_retry_count};
          }
          if (/SELECT origin FROM agent_tasks/.test(sql)) {
            return {origin: 'agent'};
          }
          return undefined;
        },
        all: () => [] as unknown[],
        run: (...args: unknown[]) => {
          // 解析 SET 子句列序：按 ? 出现顺序匹配
          // 典型：UPDATE agent_tasks SET status=?, updated_at=?, last_action=?, current_objective=?, completed_at=? WHERE id=?
          // 或 touchHeartbeat: UPDATE agent_tasks SET last_heartbeat_at = datetime('now') WHERE id = ?
          // 或 incrementAttemptCount: UPDATE ... attempt_count = attempt_count + 1, updated_at = ... WHERE id = ?
          if (/UPDATE agent_tasks/.test(sql)) {
            if (/last_heartbeat_at/.test(sql) && !sql.includes('status')) {
              state.last_heartbeat_at = new Date().toISOString();
              return {changes: 1};
            }
            if (/attempt_count = attempt_count \+ 1/.test(sql)) {
              state.attempt_count += 1;
              return {changes: 1};
            }
            // 解析 SET 子句
            const setClause = sql.split('WHERE')[0];
            const colOrder: string[] = [];
            const re = /(\w+)\s*=\s*\?/g;
            let m: RegExpExecArray | null;
            while ((m = re.exec(setClause)) !== null) colOrder.push(m[1]);
            // datetime('now') 内联的列也要跳过对应 ? 位置——这里简化：按 colOrder 顺序赋值 args
            // 但需排除 SET col = datetime('now') 的内联（无 ? 占位）
            let argIdx = 0;
            for (const col of colOrder) {
              const val = args[argIdx];
              argIdx++;
              if (col === 'status') state.status = val as string;
              else if (col === 'last_action') state.last_action = val as string;
              else if (col === 'current_objective') state.current_objective = val as string;
              else if (col === 'completed_at') state.completed_at = val as string;
            }
            return {changes: 1};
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

// ── isLegalTaskTransition 纯函数 ────────────────────────────────────────────

describe('isLegalTaskTransition — 转换图', () => {
  it('running → 5 个活跃目标都合法', () => {
    for (const t of ['waiting_user_input', 'paused', 'retrying', 'failed', 'completed'] as const) {
      assert.equal(isLegalTaskTransition('running', t), true);
    }
  });

  it('waiting_user_input → running/failed 合法，其他非法', () => {
    assert.equal(isLegalTaskTransition('waiting_user_input', 'running'), true);
    assert.equal(isLegalTaskTransition('waiting_user_input', 'failed'), true);
    assert.equal(isLegalTaskTransition('waiting_user_input', 'completed'), false);
  });

  it('paused → running/failed 合法', () => {
    assert.equal(isLegalTaskTransition('paused', 'running'), true);
    assert.equal(isLegalTaskTransition('paused', 'failed'), true);
    assert.equal(isLegalTaskTransition('paused', 'completed'), false);
  });

  it('retrying → running/failed 合法', () => {
    assert.equal(isLegalTaskTransition('retrying', 'running'), true);
    assert.equal(isLegalTaskTransition('retrying', 'failed'), true);
  });

  it('completed 终态：无任何合法出边', () => {
    for (const t of ['running', 'failed', 'paused'] as const) {
      assert.equal(isLegalTaskTransition('completed', t), false, `completed → ${t} 应非法`);
    }
  });

  it('failed 终态：无任何合法出边', () => {
    for (const t of ['running', 'retrying', 'completed'] as const) {
      assert.equal(isLegalTaskTransition('failed', t), false, `failed → ${t} 应非法`);
    }
  });
});

// ── transitionTask ───────────────────────────────────────────────────────────

describe('transitionTask — 合法转换', () => {
  it('running → completed（pipeline 成功）', () => {
    const db = makeDb({status: 'running'});
    const result = transitionTask(1, 'completed', {trigger: 'pipeline_completed'}, db);
    assert.equal(result.status, 'completed');
    assert.equal(db.state.status, 'completed');
    assert.notEqual(db.state.completed_at, null, 'completed_at 应被写入');
  });

  it('running → retrying（reaper 自动重派）', () => {
    const db = makeDb({status: 'running'});
    transitionTask(1, 'retrying', {trigger: 'reaper_stuck', currentObjective: 'reaper 自动重派'}, db);
    assert.equal(db.state.status, 'retrying');
    assert.equal(db.state.current_objective, 'reaper 自动重派');
  });

  it('waiting_user_input → running（resume）', () => {
    const db = makeDb({status: 'waiting_user_input'});
    transitionTask(1, 'running', {trigger: 'manual_resume'}, db);
    assert.equal(db.state.status, 'running');
  });

  it('lastAction 写入 last_action 列', () => {
    const db = makeDb({status: 'running'});
    transitionTask(1, 'paused', {trigger: 'manual_pause', lastAction: 'user_paused'}, db);
    assert.equal(db.state.last_action, 'user_paused');
  });
});

describe('transitionTask — 非法转换', () => {
  it('completed → running 抛 InvalidTaskTransitionError', () => {
    const db = makeDb({status: 'completed'});
    assert.throws(
      () => transitionTask(1, 'running', {trigger: 'bug'}, db),
      (err: unknown) => err instanceof InvalidTaskTransitionError,
    );
    // 状态不变
    assert.equal(db.state.status, 'completed');
  });

  it('failed → retrying 抛错（终态不可复活）', () => {
    const db = makeDb({status: 'failed'});
    assert.throws(
      () => transitionTask(1, 'retrying', {trigger: 'reaper_stuck'}, db),
      (err: unknown) => err instanceof InvalidTaskTransitionError,
    );
  });

  it('created / cancelled 作为 target 被拒绝（带外态）', () => {
    const db = makeDb({status: 'running'});
    assert.throws(
      () => transitionTask(1, 'created', {trigger: 'bug'}, db),
      /非法 target/,
    );
    assert.throws(
      () => transitionTask(1, 'cancelled', {trigger: 'bug'}, db),
      /非法 target/,
    );
  });

  it('task 不存在抛错', () => {
    const db = makeDb({status: 'running'});
    // 模拟 task 不存在：get 返回 undefined
    (db as any).prepare = (sql: string) => ({
      get: () => undefined,
      all: () => [],
      run: () => ({changes: 0}),
    });
    assert.throws(
      () => transitionTask(999, 'failed', {trigger: 'test'}, db),
      /不存在/,
    );
  });
});

// ── safeTransitionTask ───────────────────────────────────────────────────────

describe('safeTransitionTask — 吞错', () => {
  it('非法转换不抛错（吞掉）', () => {
    const db = makeDb({status: 'completed'});
    // 不抛
    safeTransitionTask(1, 'running', {trigger: 'bug'}, db);
    assert.equal(db.state.status, 'completed', '状态不应被非法转换改变');
  });

  it('合法转换正常执行', () => {
    const db = makeDb({status: 'running'});
    safeTransitionTask(1, 'failed', {trigger: 'pipeline_error'}, db);
    assert.equal(db.state.status, 'failed');
  });
});

// ── markTaskFailed ───────────────────────────────────────────────────────────

describe('markTaskFailed — 失败终态便捷方法', () => {
  it('running → failed，reason 写入 current_objective（截断 120）', () => {
    const db = makeDb({status: 'running'});
    const longReason = 'x'.repeat(200);
    markTaskFailed(1, longReason, 'reaper_stuck', db);
    assert.equal(db.state.status, 'failed');
    assert.equal(db.state.current_objective?.length, 120, '应截断到 120 字符');
  });

  it('从任意活跃态都能到 failed', () => {
    for (const start of ['running', 'waiting_user_input', 'paused', 'retrying'] as const) {
      const db = makeDb({status: start});
      markTaskFailed(1, 'test', 'test', db);
      assert.equal(db.state.status, 'failed', `${start} → failed 应成功`);
    }
  });

  it('从 failed 调 markTaskFailed 吞错（不抛）', () => {
    const db = makeDb({status: 'failed'});
    // safeTransitionTask 内部吞错
    markTaskFailed(1, 'again', 'test', db);
    assert.equal(db.state.status, 'failed');
  });
});

// ── touchHeartbeat ───────────────────────────────────────────────────────────

describe('touchHeartbeat — 单点更新', () => {
  it('更新 last_heartbeat_at', () => {
    const db = makeDb({status: 'running'});
    assert.equal(db.state.last_heartbeat_at, null);
    touchHeartbeat(1, db);
    assert.notEqual(db.state.last_heartbeat_at, null);
  });

  it('DB 错误吞掉不抛', () => {
    const db = makeDb({status: 'running'});
    (db as any).prepare = () => {
      throw new Error('simulated db error');
    };
    // 不抛
    touchHeartbeat(1, db);
  });
});

// ── getRetryBudget / incrementAttemptCount ──────────────────────────────────

describe('getRetryBudget / incrementAttemptCount', () => {
  it('读 attempt_count + max_retry_count', () => {
    const db = makeDb({status: 'running', attempt_count: 2, max_retry_count: 3});
    const budget = getRetryBudget(1, db);
    assert.equal(budget.attemptCount, 2);
    assert.equal(budget.maxRetryCount, 3);
  });

  it('incrementAttemptCount 自增', () => {
    const db = makeDb({status: 'running', attempt_count: 1});
    incrementAttemptCount(1, db);
    assert.equal(db.state.attempt_count, 2);
  });

  it('getRetryBudget task 不存在抛错', () => {
    const db = makeDb({status: 'running'});
    (db as any).prepare = () => ({get: () => undefined, all: () => [], run: () => ({changes: 0})});
    assert.throws(() => getRetryBudget(999, db), /不存在/);
  });
});

// ── ACTIVE_TASK_STATUSES ────────────────────────────────────────────────────

describe('ACTIVE_TASK_STATUSES — reaper 扫描范围', () => {
  it('包含 3 个活跃态（不含 waiting_user_input），不含终态', () => {
    // #124/T4 code-review 修复：waiting_user_input 是 HITL 中断态（等用户），
    // 不是 stuck——reaper 不应扫。详见 taskStateManager.ts 注释。
    assert.deepEqual([...ACTIVE_TASK_STATUSES], ['running', 'paused', 'retrying']);
    assert.equal(ACTIVE_TASK_STATUSES.includes('waiting_user_input'), false, 'waiting_user_input 不应被 reap');
    assert.equal(ACTIVE_TASK_STATUSES.includes('completed'), false);
    assert.equal(ACTIVE_TASK_STATUSES.includes('failed'), false);
  });
});
