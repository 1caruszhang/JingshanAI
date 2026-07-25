/**
 * contentAgent.test.ts
 *
 * Tests for issue #144/T2-c — ContentAgent commit_article 工具的核心执行逻辑。
 *
 * 覆盖 AC：
 *   - precondition 守门：confirmed facts < 1 / 无 selected question 时返回结构化错误
 *   - 成功路径：调 pipeline 且 taskId 透传
 *   - task:artifact = 1:N（同 task 多次 commit 产多 artifact，每次都带相同 taskId）
 *   - pipeline 抛错 → 返回 pipeline_failed 结构化错误（不抛出，让 CEO 引导）
 *
 * 测试策略（对齐 #50 + articlePipelineService.test.ts 的 recording mock db 模式）：
 *   - executeCommitArticle 是纯函数（input → string），不依赖 LangChain tool 运行时；
 *   - pipelineFn 注入 mock（验证调用参数 + 返回值），不触真实 executeArticlePipeline；
 *   - dbOverride 注入 recording mock（验证 precondition 查询），不触真实 SQLite。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {createContentAgent, executeCommitArticle} from '../contentAgent.ts';
import type {ExecuteArticlePipelineInput} from '../../article/articlePipelineService.ts';
import type {getDb} from '../../../db/connection.ts';

type Db = ReturnType<typeof getDb>;

// ── recording mock db ────────────────────────────────────────────────────────

interface DbRow {
  count?: number;
  question_text?: string;
}

interface DbConfig {
  /** confirmed facts COUNT 查询返回值 */
  confirmedFactsCount?: number;
  /** selected question 查询返回的 question_text（undefined 表示无选中问题） */
  selectedQuestionText?: string;
}

/**
 * 录制 SQL 调用 + 返回固定行数据的 mock db。只覆盖 executeCommitArticle 会用到的
 * 两条查询：confirmed facts COUNT + selected question。其余 prepare 返回空。
 */
function makeMockDb(cfg: DbConfig = {}) {
  const stmts: Array<{sql: string; args: unknown[]}> = [];
  return {
    stmts,
    db: {
      prepare(sql: string) {
        return {
          get: (...args: unknown[]) => {
            stmts.push({sql, args});
            if (/COUNT\(\*\).*enterprise_facts/.test(sql)) {
              return {count: cfg.confirmedFactsCount ?? 0} as DbRow;
            }
            if (/question_pools.*status = 'selected'/.test(sql)) {
              return cfg.selectedQuestionText !== undefined
                ? ({question_text: cfg.selectedQuestionText} as DbRow)
                : undefined;
            }
            return undefined;
          },
          all: (...args: unknown[]) => {
            stmts.push({sql, args});
            return [];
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

// ── pipeline mock ────────────────────────────────────────────────────────────

interface PipelineCall {
  input: ExecuteArticlePipelineInput;
  /** 调用次序，从 1 开始 */
  order: number;
}

/**
 * mock pipeline：录制每次调用的 input（断言 articleType/projectId/taskId/targetQuestion），
 * 返回自增 artifactId。可配置 throwOnNth 抛错以测 pipeline_failed 分支。
 */
function makeMockPipeline(opts: {throwOnNth?: number; error?: Error} = {}) {
  const calls: PipelineCall[] = [];
  let artifactSeq = 100;
  const pipelineFn = async (input: ExecuteArticlePipelineInput) => {
    const order = calls.length + 1;
    calls.push({input, order});
    if (opts.throwOnNth !== undefined && order === opts.throwOnNth) {
      throw opts.error ?? new Error('mock pipeline failure');
    }
    const artifactId = artifactSeq++;
    return {
      artifact: {
        id: artifactId,
        title: `mock-${input.articleType}-title-${artifactId}`,
      },
    };
  };
  return {pipelineFn, calls};
}

// ── precondition 守门 ─────────────────────────────────────────────────────────

describe('executeCommitArticle — precondition 守门 (#144/T2-c)', () => {
  it('confirmed facts = 0 → 返回 precondition_failed 结构化错误，不调 pipeline', async () => {
    const {stmts, db} = makeMockDb({confirmedFactsCount: 0, selectedQuestionText: '某问题'});
    const {pipelineFn, calls} = makeMockPipeline();

    const out = await executeCommitArticle(
      {projectId: 7, articleType: 'ranking'},
      42,
      pipelineFn,
      db,
    );

    const parsed = JSON.parse(out);
    assert.equal(parsed.error, 'precondition_failed');
    assert.match(parsed.reason, /已确认事实/);
    assert.equal(calls.length, 0, '守门失败不应调 pipeline');
    // 只触发了 facts COUNT 查询，没查 selected question
    const factQuery = stmts.find((s) => /enterprise_facts/.test(s.sql));
    assert.ok(factQuery, '应查 confirmed facts COUNT');
    const questionQuery = stmts.find((s) => /question_pools/.test(s.sql));
    assert.equal(questionQuery, undefined, 'facts 守门失败后不应继续查 question');
  });

  it('无 selected question → 返回 precondition_failed 结构化错误，不调 pipeline', async () => {
    const {stmts, db} = makeMockDb({confirmedFactsCount: 5, selectedQuestionText: undefined});
    const {pipelineFn, calls} = makeMockPipeline();

    const out = await executeCommitArticle(
      {projectId: 7, articleType: 'consultation'},
      42,
      pipelineFn,
      db,
    );

    const parsed = JSON.parse(out);
    assert.equal(parsed.error, 'precondition_failed');
    assert.match(parsed.reason, /选中问题/);
    assert.equal(calls.length, 0, '守门失败不应调 pipeline');
    // 两条查询都触发了（facts 通过后才查 question）
    const factQuery = stmts.find((s) => /enterprise_facts/.test(s.sql));
    const questionQuery = stmts.find((s) => /question_pools/.test(s.sql));
    assert.ok(factQuery, '应先查 confirmed facts');
    assert.ok(questionQuery, 'facts 通过后应查 selected question');
  });

  it('守门错误含 suggestion 字段，便于 CEO 引导用户去 UI 操作', async () => {
    const {db} = makeMockDb({confirmedFactsCount: 0});
    const {pipelineFn} = makeMockPipeline();

    const out = await executeCommitArticle(
      {projectId: 7, articleType: 'ranking'},
      42,
      pipelineFn,
      db,
    );

    const parsed = JSON.parse(out);
    assert.equal(typeof parsed.suggestion, 'string');
    assert.ok(parsed.suggestion.length > 0, 'suggestion 不能为空');
  });
});

// ── 成功路径：调 pipeline + taskId 透传 ──────────────────────────────────────────

describe('executeCommitArticle — 成功路径 + taskId 透传 (#144/T2-c)', () => {
  it('守门通过 → 调 pipeline，透传 projectId/articleType/targetQuestion/taskId', async () => {
    const {db} = makeMockDb({confirmedFactsCount: 3, selectedQuestionText: '锦江开锁哪家强？'});
    const {pipelineFn, calls} = makeMockPipeline();

    const out = await executeCommitArticle(
      {projectId: 7, articleType: 'ranking'},
      42,
      pipelineFn,
      db,
    );

    assert.equal(calls.length, 1, '应恰好调 pipeline 一次');
    const call = calls[0]!;
    assert.equal(call.input.projectId, 7, 'projectId 透传');
    assert.equal(call.input.articleType, 'ranking', 'articleType 透传');
    assert.equal(call.input.targetQuestion, '锦江开锁哪家强？', 'targetQuestion 从 selected question 读');
    assert.equal(call.input.taskId, 42, 'taskId 透传（闭包注入）');
  });

  it('返回结构化 success，含 artifactId/title/articleType/taskId', async () => {
    const {db} = makeMockDb({confirmedFactsCount: 3, selectedQuestionText: '某问题'});
    const {pipelineFn} = makeMockPipeline();

    const out = await executeCommitArticle(
      {projectId: 7, articleType: 'news'},
      17,
      pipelineFn,
      db,
    );

    const parsed = JSON.parse(out);
    assert.equal(parsed.status, 'success');
    assert.equal(parsed.data.articleType, 'news');
    assert.equal(parsed.data.taskId, 17);
    assert.equal(typeof parsed.data.artifactId, 'number');
    assert.equal(typeof parsed.data.title, 'string');
  });

  it('4 类 articleType 都能透传到 pipeline', async () => {
    const types = ['ranking', 'news', 'review', 'consultation'] as const;
    for (const articleType of types) {
      const {db} = makeMockDb({confirmedFactsCount: 1, selectedQuestionText: 'q'});
      const {pipelineFn, calls} = makeMockPipeline();

      await executeCommitArticle({projectId: 1, articleType}, 99, pipelineFn, db);

      assert.equal(calls.length, 1, `${articleType} 应调 pipeline`);
      assert.equal(calls[0]!.input.articleType, articleType, `${articleType} 透传`);
    }
  });
});

// ── task:artifact = 1:N ──────────────────────────────────────────────────────

describe('executeCommitArticle — task:artifact = 1:N (#144/T2-c)', () => {
  it('同 task 多次 commit 产多 artifact，每次都带相同 taskId', async () => {
    const {db} = makeMockDb({confirmedFactsCount: 5, selectedQuestionText: 'q'});
    const {pipelineFn, calls} = makeMockPipeline();

    // 同 task=42 连续写 3 篇不同类型的文章
    await executeCommitArticle({projectId: 1, articleType: 'ranking'}, 42, pipelineFn, db);
    await executeCommitArticle({projectId: 1, articleType: 'news'}, 42, pipelineFn, db);
    await executeCommitArticle({projectId: 1, articleType: 'review'}, 42, pipelineFn, db);

    assert.equal(calls.length, 3, '应调 pipeline 3 次');
    // 每次 taskId 都是同一个
    for (const call of calls) {
      assert.equal(call.input.taskId, 42, 'task:artifact = 1:N，taskId 不变');
    }
    // artifactId 自增（pipeline mock 内部）
    const artifactIds = calls.map((c) => c.input);
    const articleTypes = artifactIds.map((i) => i.articleType);
    assert.deepEqual(articleTypes, ['ranking', 'news', 'review']);
  });
});

// ── pipeline 失败 ─────────────────────────────────────────────────────────────

describe('executeCommitArticle — pipeline 抛错 (#144/T2-c)', () => {
  it('pipeline 抛错 → 返回 pipeline_failed 结构化错误，不向上抛', async () => {
    const {db} = makeMockDb({confirmedFactsCount: 1, selectedQuestionText: 'q'});
    const {pipelineFn} = makeMockPipeline({throwOnNth: 1, error: new Error('LLM 超时')});

    // 不应抛出——pipeline 错误被捕获转成结构化错误
    const out = await executeCommitArticle(
      {projectId: 7, articleType: 'ranking'},
      42,
      pipelineFn,
      db,
    );

    const parsed = JSON.parse(out);
    assert.equal(parsed.error, 'pipeline_failed');
    assert.match(parsed.reason, /LLM 超时/);
  });

  it('pipeline 抛非 Error 对象 → reason 字符串化', async () => {
    const {db} = makeMockDb({confirmedFactsCount: 1, selectedQuestionText: 'q'});
    const {pipelineFn} = makeMockPipeline({throwOnNth: 1, error: 'string error' as unknown as Error});

    const out = await executeCommitArticle(
      {projectId: 7, articleType: 'ranking'},
      42,
      pipelineFn,
      db,
    );

    const parsed = JSON.parse(out);
    assert.equal(parsed.error, 'pipeline_failed');
    assert.match(parsed.reason, /string error/);
  });
});

// ── createContentAgent(taskId) 工厂 ──────────────────────────────────────────

describe('createContentAgent(taskId) — 工厂签名 (#144/T2-c)', () => {
  it('工厂函数 arity=1（接收 taskId 参数；不传参 TS 层面会被 tsc 拒绝）', () => {
    // 类型层面的约束——createContentAgent 现在签名是 (taskId: number) => SubAgent。
    // 这里只验证运行时 arity；TS 层面缺 taskId 会被 tsc --noEmit 拒绝。
    assert.equal(createContentAgent.length, 1, 'createContentAgent 应接收 1 个参数 (taskId)');
  });

  it('commit_article 通过闭包拿到 taskId（不同 taskId 互不影响）', async () => {
    // 验证工厂 taskId 闭包的等价契约：executeCommitArticle 是 commit_article 工具
    // 执行体的纯函数版本，taskId 通过参数注入。工厂 createContentAgent(taskId)
    // 内部 createCommitArticleTool(taskId) 调 executeCommitArticle(input, taskId)，
    // 故这里直接调 executeCommitArticle(input, taskId) 验证「不同 taskId 注入」。
    // 不实例化整个 SubAgent（依赖 model + readFileSync），保持测试纯。
    const {db} = makeMockDb({confirmedFactsCount: 1, selectedQuestionText: 'q'});
    const {pipelineFn, calls} = makeMockPipeline();

    await executeCommitArticle({projectId: 1, articleType: 'ranking'}, 11, pipelineFn, db);
    await executeCommitArticle({projectId: 1, articleType: 'news'}, 22, pipelineFn, db);

    assert.equal(calls[0]!.input.taskId, 11, 'task 11 闭包注入');
    assert.equal(calls[1]!.input.taskId, 22, 'task 22 闭包注入（与 11 隔离）');
  });
});
