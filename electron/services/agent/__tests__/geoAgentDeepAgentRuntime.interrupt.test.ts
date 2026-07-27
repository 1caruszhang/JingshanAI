/**
 * geoAgentDeepAgentRuntime.interrupt.test.ts
 *
 * #182/T3 §1.4 bug 1 回归测试：v1 runtime 在 GraphInterrupt catch 块中写
 * tool_approvals 审计时，必须用 actionRequests[i].id（langchain 生成的真实
 * tool_call_id）而非 taskId，approval_type 必须用 actionRequests[i].name。
 *
 * 旧 bug（修复前）：
 *   - irValue.toolName / irValue.tool_name 都是 undefined（langchain 不 emit）
 *   - 兜底 'unknown' → approval_type 恒为 'unknown'
 *   - INSERT 用 taskId 作为 tool_call_id → 与 resume 时 UPDATE 的 WHERE 不匹配
 *
 * 修复后（对齐 ceoAgentV2.ts:332-345）：
 *   - 读 ir.value.actionRequests[] 数组
 *   - 每条写一行审计：tool_call_id = req.id, approval_type = req.name
 *
 * 测试策略（对齐 modelSeam.test.ts 的命名 seam 范式）：
 *   - __setDeepAgentFactory 注入 fake：streamEvents 抛 GraphInterrupt
 *   - __setDeepAgentDbContext 注入 recording mock：prepare.run 录制所有 INSERT/UPDATE
 *   - 断言 tool_approvals INSERT 的参数：第 1 个是 actionRequest.id（非 taskId），
 *     第 3 个是 actionRequest.name（非 'unknown'）
 */

import {describe, it, beforeEach, afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {GraphInterrupt} from '@langchain/langgraph';
import type {DeepAgent} from 'deepagents';

import {
  runDeepAgentTask,
  __setDeepAgentFactory,
  __setDeepAgentDbContext,
  __setCheckpointerOverride,
  __resetDeepAgentSeam,
  type DeepAgentFactory,
  type DeepAgentDbContext,
} from '../geoAgentDeepAgentRuntime.ts';

// ── fake：抛 GraphInterrupt 的 agent ──────────────────────────────────────────
// streamEvents 返回的 Promise 立即 reject——触发 runDeepAgentTask 的 catch 块。

function makeInterruptThrowingFactory(): DeepAgentFactory {
  const factory: DeepAgentFactory = () => {
    return {
      streamEvents: () => {
        // 构造 langchain GraphInterrupt——携带一个含 actionRequests 的 interrupt value。
        // 形状对齐 ceoAgentV2.ts / langchain HITLResponse：
        //   interrupts: [{value: {actionRequests: [{id, name, args}], reviewConfigs: [...]}}]
        const interrupt = new GraphInterrupt([
          {
            value: {
              actionRequests: [
                {
                  id: 'tc_real_id_1',
                  name: 'commit_article',
                  args: {projectId: 3, articleType: 'ranking'},
                },
              ],
              reviewConfigs: [
                {description: '为项目 3 创建 ranking 文章'},
              ],
            },
          },
        ]);
        return Promise.reject(interrupt);
      },
    } as unknown as DeepAgent;
  };
  return factory;
}

// ── recording mock db ────────────────────────────────────────────────────────
// 录制所有 prepare(sql).run(...) 调用，断言点即 tool_approvals INSERT 的参数。

interface RecordedRun {
  sql: string;
  args: unknown[];
}

function makeRecordingDb(): DeepAgentDbContext & {runs: RecordedRun[]} {
  const runs: RecordedRun[] = [];
  const stubStatement = {
    run: (...args: unknown[]) => {
      // 录制（sql 由最近的 prepare 调用捕获，见下面闭包）
      runs.push({sql: currentSql, args});
      return {lastInsertRowid: 1, changes: 1};
    },
    get: () => ({
      id: 1,
      status: 'waiting_user_input',
      user_goal: 'test goal',
      current_objective: '等待用户审批以继续',
      last_action: 'graph_interrupted',
      risk_level: 'low',
      failure_count: 0,
      loop_count: 0,
      max_loop_count: 12,
      session_id: null,
      project_id: 3,
      title: 'test',
      interrupt_data_json: null,
    }),
    all: () => [],
  };
  let currentSql = '';
  const db = {
    prepare: (sql: string) => {
      currentSql = sql;
      return stubStatement;
    },
  };
  return Object.assign(db as unknown as DeepAgentDbContext, {runs});
}

// ── 测试 ────────────────────────────────────────────────────────────────────

const FAKE_DEEPSEEK_KEY = 'test-key-for-interrupt-test';

describe('#182/T3 §1.4 bug 1 runDeepAgentTask tool_approvals 审计写入', () => {
  let hadKey: string | undefined;
  let recordingDb: ReturnType<typeof makeRecordingDb>;

  beforeEach(() => {
    recordingDb = makeRecordingDb();
    __setDeepAgentFactory(makeInterruptThrowingFactory());
    __setDeepAgentDbContext(recordingDb);
    __setCheckpointerOverride({__fakeCheckpointer: true});
    hadKey = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = FAKE_DEEPSEEK_KEY;
  });

  afterEach(() => {
    __resetDeepAgentSeam();
    if (hadKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = hadKey;
  });

  it('tool_approvals 审计写入用 actionRequest.id（真实 tool_call_id）而非 taskId', async () => {
    // runDeepAgentTask 会 catch GraphInterrupt 并写审计。
    // taskId=1（由 mock db INSERT 的 lastInsertRowid 决定）。
    await runDeepAgentTask('测试 goal', {projectId: 3});

    // 找到 tool_approvals INSERT 调用
    const approvalInserts = recordingDb.runs.filter(
      (r) => r.sql.includes('INSERT INTO tool_approvals'),
    );
    assert.ok(
      approvalInserts.length >= 1,
      `应至少写一条 tool_approvals 审计，实际 ${approvalInserts.length}`,
    );

    const first = approvalInserts[0]!;
    // INSERT INTO tool_approvals (tool_call_id, requested_by, approval_type, status, requested_at)
    //   VALUES (?, 'agent', ?, 'requested', datetime('now'))
    // 参数顺序：[tool_call_id, approval_type]
    const toolCallId = first.args[0];
    const approvalType = first.args[1];

    // 核心回归断言（T3 §1.4 bug 1）：
    assert.equal(
      toolCallId,
      'tc_real_id_1',
      `tool_call_id 必须是 actionRequest.id ('tc_real_id_1')，不能是 taskId。实际: ${toolCallId}`,
    );
    assert.notEqual(toolCallId, 1, 'tool_call_id 不能是 taskId (1)');

    assert.equal(
      approvalType,
      'commit_article',
      `approval_type 必须是 actionRequest.name ('commit_article')，不能是 'unknown'。实际: ${approvalType}`,
    );
  });

  it('interrupt_data_json 写入包含 actionRequests 结构（供 resume 适配层解析）', async () => {
    await runDeepAgentTask('测试 goal', {projectId: 3});

    // 找到 agent_tasks UPDATE interrupt_data_json 的调用
    const interruptUpdates = recordingDb.runs.filter(
      (r) => r.sql.includes('UPDATE agent_tasks') && r.sql.includes('interrupt_data_json'),
    );
    assert.ok(interruptUpdates.length >= 1, '应写入 interrupt_data_json');

    const interruptData = interruptUpdates[0]!.args[0] as string;
    const parsed = JSON.parse(interruptData);
    assert.ok(Array.isArray(parsed), 'interrupt_data_json 应是数组');
    // 存储格式：JSON.stringify(interrupts.map(i => i.value))——数组元素是 value
    // 本身（含 actionRequests / reviewConfigs），不再包一层 .value。
    assert.equal(parsed[0]?.actionRequests?.[0]?.id, 'tc_real_id_1');
    assert.equal(parsed[0]?.actionRequests?.[0]?.name, 'commit_article');
  });
});
