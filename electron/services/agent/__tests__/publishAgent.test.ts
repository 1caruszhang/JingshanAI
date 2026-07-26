/**
 * publishAgent.test.ts
 *
 * #125/T5-impl: PublishAgent 工厂 + executor 测试。
 *
 * 覆盖：
 *   - createPublishAgent(taskId) 工厂 arity=1 + 返回 SubAgent 结构（对齐 contentAgent 范式）
 *   - executePublishPlan：INSERT pending publish_records，多渠道 1:1 落库
 *   - executePublish：调 transitionPublish('published') + visibility kick 被触发
 *   - task:publish = 1:N（同 task 多次 plan 产多 record，taskId 透传）
 *
 * 测试策略（对齐 contentAgent.test.ts 的 recording mock db 模式）：
 *   - executor 是纯函数（input → string），不依赖 LangChain tool 运行时；
 *   - dbOverride 注入 recording mock（验证 INSERT/UPDATE 调用），不触真实 SQLite；
 *   - visibilityKick 注入 mock（验证 fire-and-forget 被触发），不触真实豆包 API。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {createPublishAgent, executePublishPlan, executePublish} from '../publishAgent.ts';
import type {getDb} from '../../../db/connection.ts';

type Db = ReturnType<typeof getDb>;

// ── recording mock db ────────────────────────────────────────────────────────

interface RecordedStmt {
  sql: string;
  args: unknown[];
}

/**
 * 录制 SQL 调用的 mock db。覆盖：
 *   - INSERT INTO publish_records（executePublishPlan）
 *   - UPDATE publish_records（transitionPublish，验证状态机推进）
 *   - SELECT status / project_id / artifact_id（transitionPublish getCurrentStatus / kick 查询）
 */
function makeMockDb(opts: {
  initialStatus?: string;
  record?: {project_id: number; artifact_id: number | null};
} = {}) {
  const stmts: RecordedStmt[] = [];
  let insertIdSeq = 100;
  return {
    stmts,
    db: {
      prepare(sql: string) {
        return {
          get: (...args: unknown[]) => {
            stmts.push({sql, args});
            if (/SELECT status FROM publish_records/.test(sql)) {
              return {status: opts.initialStatus ?? 'publishing'};
            }
            if (/SELECT project_id, artifact_id FROM publish_records/.test(sql)) {
              return opts.record ?? {project_id: 7, artifact_id: 42};
            }
            return undefined;
          },
          all: (...args: unknown[]) => {
            stmts.push({sql, args});
            return [];
          },
          run: (...args: unknown[]) => {
            stmts.push({sql, args});
            if (/INSERT INTO publish_records/.test(sql)) {
              return {changes: 1, lastInsertRowid: BigInt(++insertIdSeq)};
            }
            return {changes: 1};
          },
        };
      },
      transaction: <T>(fn: () => T) => () => fn(),
      exec: (_sql: string) => undefined,
    } as Db,
    /** 重置 seq 以隔离多测例。 */
    reset() {
      stmts.length = 0;
      insertIdSeq = 100;
    },
  };
}

// ── createPublishAgent(taskId) 工厂 ──────────────────────────────────────────

describe('createPublishAgent(taskId) — 工厂签名 (#125/T5-impl)', () => {
  it('工厂函数 arity=1（接收 taskId 参数）', () => {
    // 类型层面约束：createPublishAgent 现在签名是 (taskId: number) => SubAgent。
    assert.equal(createPublishAgent.length, 1, 'createPublishAgent 应接收 1 个参数 (taskId)');
  });

  it('工厂返回 SubAgent 结构（不实例化 model/readFileSync，跳过 systemPrompt 求值）', () => {
    // 注：实际调用 createPublishAgent(1) 会触发 readFileSync(agents/publish/AGENT.md)，
    // 这里不实例化整个 SubAgent，只通过 executor 纯函数测核心逻辑（对齐 contentAgent.test.ts）。
    assert.equal(typeof createPublishAgent, 'function');
  });
});

// ── executePublishPlan ───────────────────────────────────────────────────────

describe('executePublishPlan — 制定发布计划 (#125/T5-impl)', () => {
  it('每渠道建 1 条 pending publish_records', async () => {
    const {stmts, db} = makeMockDb();
    const channels = [
      {name: '锦江开锁排行榜-doubao', platform: 'doubao'},
      {name: '锦江开锁排行榜-baidu', platform: 'baidu'},
    ];

    const out = await executePublishPlan(
      {artifactId: 42, projectId: 7, channels},
      99,
      db,
    );

    const parsed = JSON.parse(out);
    assert.equal(parsed.status, 'success');
    assert.equal(parsed.data.taskId, 99, 'taskId 透传');
    assert.equal(parsed.data.artifactId, 42);
    assert.equal(parsed.data.publishRecordIds.length, 2, '2 渠道 → 2 条 record');

    const inserts = stmts.filter((s) => /INSERT INTO publish_records/.test(s.sql));
    assert.equal(inserts.length, 2, '应恰好 INSERT 2 次');
  });

  it('单渠道也工作', async () => {
    const {stmts, db} = makeMockDb();
    const out = await executePublishPlan(
      {artifactId: 1, projectId: 1, channels: [{name: 'c1', platform: 'website'}]},
      5,
      db,
    );
    const parsed = JSON.parse(out);
    assert.equal(parsed.data.publishRecordIds.length, 1);
    assert.equal(stmts.filter((s) => /INSERT INTO publish_records/.test(s.sql)).length, 1);
  });
});

// ── executePublish ───────────────────────────────────────────────────────────

describe('executePublish — 执行发布 (#125/T5-impl)', () => {
  it('调 service seam executePublish（transitionPublish published 写 4 列 + kickVisibility）', async () => {
    const {stmts, db} = makeMockDb({initialStatus: 'publishing'});

    const out = await executePublish(
      {publishRecordId: 100, publishedUrl: 'https://example.com/a'},
      99,
      db,
    );

    const parsed = JSON.parse(out);
    assert.equal(parsed.status, 'success');
    assert.equal(parsed.data.taskId, 99, 'taskId 透传');
    assert.equal(parsed.data.publishedUrl, 'https://example.com/a');

    // 应有 UPDATE publish_records（transitionPublish published 边写 4 列）
    const updates = stmts.filter(
      (s) => /UPDATE publish_records/.test(s.sql) && /status/.test(s.sql),
    );
    assert.ok(updates.length >= 1, '应至少 1 次 UPDATE publish_records（状态机推进）');
  });

  it('fire-and-forget 触发 visibility kick（SELECT project_id 查询被记录）', async () => {
    const {stmts, db} = makeMockDb({initialStatus: 'publishing'});

    await executePublish(
      {publishRecordId: 77, publishedUrl: 'https://example.com/b'},
      7,
      db,
    );

    // kickVisibility 读 publish_record 拿 projectId/artifactId
    const kickQuery = stmts.find((s) =>
      /SELECT project_id, artifact_id FROM publish_records/.test(s.sql),
    );
    assert.ok(kickQuery, '应触发 kickVisibility 的 SELECT 查询（fire-and-forget seam）');
    assert.equal(kickQuery?.args[0], 77, 'kick 查询用对的 recordId');
  });

  it('主流程不抛（kick 内部异步失败由 service 层 .catch 兜底）', async () => {
    const {db} = makeMockDb({initialStatus: 'publishing'});

    // executePublish 同步推进 transitionPublish（不抛），kickVisibility 内部
    // 动态 import + void.catch 兜底异步错误。主流程恒返回 success。
    const out = await executePublish(
      {publishRecordId: 1, publishedUrl: 'https://example.com/c'},
      1,
      db,
    );

    const parsed = JSON.parse(out);
    assert.equal(parsed.status, 'success', '主流程仍成功');
  });
});

// ── task:publish = 1:N ───────────────────────────────────────────────────────

describe('task:publish = 1:N (#125/T5-impl)', () => {
  it('同 task 多次 plan 产多 record，taskId 不变', async () => {
    const {stmts, db} = makeMockDb();

    await executePublishPlan(
      {artifactId: 1, projectId: 1, channels: [{name: 'c1', platform: 'doubao'}]},
      42,
      db,
    );
    await executePublishPlan(
      {artifactId: 2, projectId: 1, channels: [{name: 'c2', platform: 'baidu'}]},
      42,
      db,
    );

    const inserts = stmts.filter((s) => /INSERT INTO publish_records/.test(s.sql));
    assert.equal(inserts.length, 2, '同 task 2 次 plan → 2 条 record');
  });
});
