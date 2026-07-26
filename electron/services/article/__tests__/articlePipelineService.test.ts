/**
 * articlePipelineService.test.ts
 *
 * #135/T3c: pipeline 骨架的纯函数层测试（步骤 5/6/7 + 类型解析）。
 * #142/T2-a: task 生命周期 helpers 测试（ensurePipelineTask / progress / complete / fail）。
 * #150: news/review/consultation 空 content 兜底重试（generateTypedArticleWithRetry）测试。
 *
 * 测试策略（#50）：
 *   - checkCompliance / checkGeoSignals / countWords / resolveArticleType：纯函数，直接断言。
 *   - task helpers + createArticle 的 task_id 关联：注入 recording mock db
 *     （参考 articleWorkflowService.test.ts 的 makeDb 模式），断言发出的 SQL 语句 +
 *     参数，无需真 SQLite / LLM。
 *   - generateTypedArticleWithRetry（#150）：接受注入式 llmFn stub，覆盖 attempt 1
 *     命中 / 空 content 触发重试 / 重试仍空抛带上下文错误 / null 触发重试 4 条路径。
 *
 * executeArticlePipeline 主入口的端到端串联（getProject / buildEvidencePack /
 * callSkillLlm 等外部依赖）靠 reading-the-code 保证——8 步线性调用，每个 task
 * helper 调用都被 `if (taskId)` 守卫。generateRankingSequence 的测试见
 * rankingSequence.test.ts。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {
  checkCompliance,
  checkGeoSignals,
  countWords,
  resolveArticleType,
  ensurePipelineTask,
  updateTaskProgress,
  completePipelineTask,
  failPipelineTask,
  generateTypedArticleWithRetry,
  type ExecuteArticlePipelineInput,
} from '../articlePipelineService.ts';
import {createArticle} from '../articleRepository.ts';
import type {BrandConfig} from '@/types/domain';
import type {getDb} from '../../../db/connection.ts';
import type {EvidencePack} from '../../ragService.ts';
import type {callSkillLlm} from '../../agent/skillLlm.ts';

type Db = ReturnType<typeof getDb>;

function emptyBrandConfig(overrides: Partial<BrandConfig> = {}): BrandConfig {
  return {
    projectId: 1,
    targetBrand: null,
    competitors: [],
    scoreTiers: {},
    coreKeywords: [],
    longTailKeywords: [],
    forbiddenWords: [],
    industry: null,
    articleTypes: [],
    ...overrides,
  };
}

// ── resolveArticleType（三层 fallback）──────────────────────────────────────────

describe('resolveArticleType — 三层 fallback', () => {
  it('显式传优先', () => {
    const bc = emptyBrandConfig({articleTypes: ['news', 'ranking']});
    assert.equal(resolveArticleType('review', bc), 'review');
  });

  it('未传 → brandConfig.articleTypes[0]', () => {
    const bc = emptyBrandConfig({articleTypes: ['news', 'ranking']});
    assert.equal(resolveArticleType(undefined, bc), 'news');
  });

  it('未传 + 空 articleTypes → 全局默认 ranking', () => {
    const bc = emptyBrandConfig({articleTypes: []});
    assert.equal(resolveArticleType(undefined, bc), 'ranking');
  });
});

// ── 步骤 5：checkCompliance（静默改写，不阻断）──────────────────────────────────

describe('checkCompliance — 静默改写', () => {
  it('全局替换表命中的禁用词被改写', () => {
    const result = checkCompliance('这是最快的服务，唯一首选', []);
    assert.equal(result.content, '这是较快的服务，少见优选');
    assert.equal(result.rewritten.length, 3);
  });

  it('brandConfig 自定义禁用词（无替换表）被删除', () => {
    const result = checkCompliance('本产品万能开锁绝对安全', ['万能开锁', '绝对安全']);
    assert.equal(result.content, '本产品');
    assert.equal(result.rewritten.length, 2);
  });

  it('无禁用词时不改写', () => {
    const result = checkCompliance('普通文本内容', []);
    assert.equal(result.content, '普通文本内容');
    assert.equal(result.rewritten.length, 0);
  });

  it('同一禁用词多次出现全部改写', () => {
    const result = checkCompliance('最快最快最快', []);
    assert.equal(result.content, '较快较快较快');
    assert.equal(result.rewritten.length, 1);
  });

  it('去重：全局表与 brandConfig 重叠词只改一次', () => {
    const result = checkCompliance('最快', ['最快']);
    assert.equal(result.content, '较快');
    assert.equal(result.rewritten.length, 1);
  });
});

// ── 步骤 6：checkGeoSignals（软警告）────────────────────────────────────────────

describe('checkGeoSignals — 软警告', () => {
  it('H2 不足记 warning', () => {
    const warnings = checkGeoSignals('无分段正文');
    assert.ok(warnings.some((w) => w.includes('H2')));
  });

  it('H2 充足不记该 warning', () => {
    const warnings = checkGeoSignals('## 段一\n内容\n## 段二\n内容');
    assert.ok(!warnings.some((w) => w.includes('H2')));
  });

  it('核心关键词未出现记 warning', () => {
    const warnings = checkGeoSignals('正文无关键词', ['锦江开锁']);
    assert.ok(warnings.some((w) => w.includes('锦江开锁')));
  });

  it('有 FAQ/问答格式不记问答 warning', () => {
    const warnings = checkGeoSignals('## 段一\n内容\n常见问题：答');
    assert.ok(!warnings.some((w) => w.includes('FAQ')));
  });

  it('软警告不抛错（只返回数组）', () => {
    assert.doesNotThrow(() => checkGeoSignals('', []));
  });
});

// ── 步骤 7：countWords（软警告，不截断）─────────────────────────────────────────

describe('countWords — 软警告不截断', () => {
  it('正常字数无 warning', () => {
    const result = countWords('这是一段普通正文');
    assert.equal(result.warning, undefined);
    assert.ok(result.count > 0);
  });

  it('超限记 warning 但不截断（count 反映真实长度）', () => {
    const long = '字'.repeat(2500);
    const result = countWords(long);
    assert.ok(result.warning);
    assert.ok(result.count > 2000);
  });

  it('剥离 Markdown 语法符号后计字', () => {
    const result = countWords('## 标题\n**加粗**`代码`');
    // 剥离 ## ** ` 后剩「标题加粗代码」6 字
    assert.equal(result.count, 6);
  });
});

// ── #142/T2-a：task 生命周期 helpers（recording mock db）──────────────────────

/** 录制的单条 SQL 语句（语句 + 绑定参数）。 */
interface RecordedStmt {
  sql: string;
  args: unknown[];
}

/**
 * recording mock db：模拟 better-sqlite3 的 prepare/get/all/run + transaction，
 * 记录所有发出的 SQL + 绑定参数。INSERT INTO agent_tasks 返回自增 lastInsertRowid；
 * 其余 run 返回 {changes:1}。mirror articleWorkflowService.test.ts 的 makeDb 模式。
 */
function makeRecordingDb(opts: {nextTaskId?: number} = {}) {
  const stmts: RecordedStmt[] = [];
  let taskSeq = opts.nextTaskId ?? 100;
  let artifactSeq = 1;
  let metaSeq = 1;
  return {
    stmts,
    db: {
      prepare(sql: string) {
        return {
          get: (..._args: unknown[]) => undefined,
          all: (..._args: unknown[]) => [],
          run: (...args: unknown[]) => {
            stmts.push({sql, args});
            if (/INSERT INTO agent_tasks/.test(sql)) {
              return {lastInsertRowid: taskSeq++, changes: 1};
            }
            if (/INSERT INTO agent_artifacts/.test(sql)) {
              return {lastInsertRowid: artifactSeq++, changes: 1};
            }
            if (/INSERT INTO article_artifacts_meta/.test(sql)) {
              return {lastInsertRowid: metaSeq++, changes: 1};
            }
            return {changes: 1};
          },
        };
      },
      transaction<T>(fn: () => T): () => T {
        return () => fn();
      },
      exec: (_sql: string) => undefined,
    } as Db,
  };
}

/** 统计录制到的对 agent_tasks 的 INSERT/UPDATE 次数。 */
function countTaskStmts(stmts: RecordedStmt[], kind: 'INSERT' | 'UPDATE' | 'any' = 'any'): number {
  return stmts.filter((s) => {
    if (!/INTO agent_tasks|agent_tasks SET/.test(s.sql)) return false;
    if (kind === 'any') return true;
    return s.sql.startsWith(kind);
  }).length;
}

function baseInput(overrides: Partial<ExecuteArticlePipelineInput> = {}): ExecuteArticlePipelineInput {
  return {
    projectId: 7,
    articleType: 'ranking',
    targetQuestion: '锦江开锁哪家强？',
    ...overrides,
  };
}

// ── ensurePipelineTask ────────────────────────────────────────────────────────

describe('ensurePipelineTask — taskId 复用 vs 自建（#142/T2-a）', () => {
  it('taskId 传了 → 复用：UPDATE current_objective/last_action，不新建行', () => {
    const {stmts, db} = makeRecordingDb();
    const input = baseInput({taskId: 42});

    const taskId = ensurePipelineTask(db, input);

    assert.equal(taskId, 42, '复用传入的 taskId');
    assert.equal(countTaskStmts(stmts, 'INSERT'), 0, '不应 INSERT 新行');
    assert.equal(countTaskStmts(stmts, 'UPDATE'), 1, '应 UPDATE 一次');
    const upd = stmts.find((s) => s.sql.startsWith('UPDATE'));
    assert.ok(upd, '存在 UPDATE agent_tasks 语句');
    assert.ok(/current_objective/.test(upd!.sql) && /last_action/.test(upd!.sql), 'UPDATE 含 current_objective + last_action');
    assert.equal(upd!.args[1], 'pipeline_executeArticlePipeline', 'last_action = pipeline_executeArticlePipeline');
    assert.equal(upd!.args[2], 42, 'WHERE id = 传入的 taskId');
  });

  it('taskId 没传 → 自建：INSERT 一行 origin=ipc status=running，返回新 id', () => {
    const {stmts, db} = makeRecordingDb({nextTaskId: 500});

    const taskId = ensurePipelineTask(db, baseInput());

    assert.equal(taskId, 500, '返回自建行的 lastInsertRowid');
    assert.equal(countTaskStmts(stmts, 'INSERT'), 1, '应 INSERT 一行');
    assert.equal(countTaskStmts(stmts, 'UPDATE'), 0, '不应 UPDATE');
    const ins = stmts.find((s) => s.sql.startsWith('INSERT'));
    assert.ok(ins, '存在 INSERT agent_tasks 语句');
    // INSERT SQL 必须显式列 origin + status='running'
    assert.match(ins!.sql, /'ipc'/, 'INSERT 的 origin 列写死为 ipc');
    assert.match(ins!.sql, /'running'/, 'INSERT 的 status 列写死为 running');
    // 第一个绑定参数是 project_id
    assert.equal(ins!.args[0], 7, '第一个绑定参数是 projectId');
  });

  it('DB 抛错 → 防御性吞错，返回 undefined（不阻断 pipeline）', () => {
    const throwingDb = {
      prepare: () => {
        throw new Error('disk full');
      },
      transaction: <T>(fn: () => T) => () => fn(),
      exec: () => undefined,
    } as unknown as Db;

    const taskId = ensurePipelineTask(throwingDb, baseInput());

    assert.equal(taskId, undefined, '吞错后返回 undefined，pipeline 继续');
  });
});

// ── updateTaskProgress ────────────────────────────────────────────────────────

describe('updateTaskProgress — 关键节点 last_action 更新（#142/T2-a）', () => {
  it('taskId 有值 → UPDATE last_action', () => {
    const {stmts, db} = makeRecordingDb();

    updateTaskProgress(db, 9, 'pipeline_generate_article');

    const upd = stmts.find((s) => /agent_tasks SET last_action/.test(s.sql));
    assert.ok(upd, '应发出 UPDATE agent_tasks SET last_action');
    assert.equal(upd!.args[0], 'pipeline_generate_article', 'last_action 参数');
    assert.equal(upd!.args[1], 9, 'WHERE id = taskId');
  });

  it('taskId undefined → 静默跳过（不触 DB）', () => {
    const {stmts, db} = makeRecordingDb();

    updateTaskProgress(db, undefined, 'pipeline_generate_article');

    assert.equal(stmts.length, 0, 'taskId 缺省不发出任何 SQL');
  });

  it('DB 抛错 → 吞错不抛（pipeline 主流程不被进度标签失败阻断）', () => {
    const throwingDb = {
      prepare: () => {
        throw new Error('locked');
      },
      transaction: <T>(fn: () => T) => () => fn(),
      exec: () => undefined,
    } as unknown as Db;

    assert.doesNotThrow(() => updateTaskProgress(throwingDb, 9, 'x'));
  });
});

// ── completePipelineTask（步骤 8 成功）────────────────────────────────────────

describe('completePipelineTask — 步骤 8 成功转换（#142/T2-a）', () => {
  it('taskId 有值 → UPDATE status=completed + completed_at', () => {
    const {stmts, db} = makeRecordingDb();

    completePipelineTask(db, 33);

    const upd = stmts.find((s) => /agent_tasks SET status = 'completed'/.test(s.sql));
    assert.ok(upd, '应 UPDATE status = completed');
    assert.match(upd!.sql, /completed_at = datetime/, 'UPDATE 含 completed_at = datetime(now)');
    assert.match(upd!.sql, /current_objective = '文章生成完成'/, 'current_objective = 文章生成完成');
    assert.match(upd!.sql, /last_action = 'pipeline_completed'/, 'last_action = pipeline_completed');
    assert.equal(upd!.args[0], 33, 'WHERE id = taskId');
  });

  it('taskId undefined → 静默跳过', () => {
    const {stmts, db} = makeRecordingDb();

    completePipelineTask(db, undefined);

    assert.equal(stmts.length, 0);
  });
});

// ── failPipelineTask（catch 失败转换）─────────────────────────────────────────

describe('failPipelineTask — catch 块失败转换（#142/T2-a）', () => {
  it('taskId 有值 → UPDATE status=failed，current_objective 写错误信息', () => {
    const {stmts, db} = makeRecordingDb();
    const err = new Error('LLM 超时');

    failPipelineTask(db, 33, err);

    const upd = stmts.find((s) => /agent_tasks SET status = 'failed'/.test(s.sql));
    assert.ok(upd, '应 UPDATE status = failed');
    assert.equal(upd!.args[0], 'LLM 超时', 'current_objective 写错误信息');
    assert.equal(upd!.args[1], 33, 'WHERE id = taskId');
  });

  it('非 Error 对象 → current_objective 回退为「pipeline 失败」', () => {
    const {stmts, db} = makeRecordingDb();

    failPipelineTask(db, 33, 'string error');

    const upd = stmts.find((s) => /status = 'failed'/.test(s.sql));
    assert.equal(upd!.args[0], 'pipeline 失败');
  });

  it('超长错误信息截断到 120 字符（避免 current_objective 爆字段）', () => {
    const {stmts, db} = makeRecordingDb();
    const longMsg = 'x'.repeat(500);

    failPipelineTask(db, 33, new Error(longMsg));

    const upd = stmts.find((s) => /status = 'failed'/.test(s.sql));
    assert.equal((upd!.args[0] as string).length, 120, 'current_objective 截断到 120 字符');
  });

  it('taskId undefined → 静默跳过（pipeline 无 task 时不影响失败分支）', () => {
    const {stmts, db} = makeRecordingDb();

    failPipelineTask(db, undefined, new Error('x'));

    assert.equal(stmts.length, 0);
  });

  it('DB 抛错 → 吞错不抛（绝不掩盖原始 pipeline throw）', () => {
    const throwingDb = {
      prepare: () => {
        throw new Error('disk full');
      },
      transaction: <T>(fn: () => T) => () => fn(),
      exec: () => undefined,
    } as unknown as Db;

    assert.doesNotThrow(() => failPipelineTask(throwingDb, 33, new Error('original')));
  });
});

// ── createArticle 的 task_id 关联（agent_artifacts.task_id 非 NULL）────────────

describe('createArticle — task_id 关联 agent_artifacts（#142/T2-a）', () => {
  it('传 taskId → INSERT agent_artifacts 的 task_id 列绑定为该 id', () => {
    const {stmts, db} = makeRecordingDb({nextTaskId: 1});

    createArticle(
      {
        projectId: 7,
        strategy: 'ranking_article',
        targetQuestion: '锦江开锁',
        title: '生成中...',
        content: '',
        status: 'generating',
        taskId: 42,
      },
      db,
    );

    const ins = stmts.find((s) => /INSERT INTO agent_artifacts/.test(s.sql));
    assert.ok(ins, 'INSERT agent_artifacts 被发出');
    assert.match(ins!.sql, /task_id/, 'INSERT 列表含 task_id');
    // 绑定参数顺序：(project_id, task_id, title, content, status, created_at, updated_at)
    assert.equal(ins!.args[0], 7, 'projectId');
    assert.equal(ins!.args[1], 42, 'task_id 绑定为传入的 taskId');
    assert.equal(ins!.args[2], '生成中...', 'title');
  });

  it('不传 taskId → task_id 绑定为 NULL（顶层 IPC 自建任务由 pipeline step 0 串）', () => {
    const {stmts, db} = makeRecordingDb({nextTaskId: 1});

    createArticle(
      {
        projectId: 7,
        strategy: 'ranking_article',
        targetQuestion: '锦江开锁',
        title: '生成中...',
        content: '',
        status: 'generating',
      },
      db,
    );

    const ins = stmts.find((s) => /INSERT INTO agent_artifacts/.test(s.sql));
    assert.ok(ins);
    assert.equal(ins!.args[1], null, 'task_id 绑定为 null');
  });
});

// ── generateTypedArticleWithRetry — news/review/consultation 空 content 兜底（#150）──

/** 最小 EvidencePack（重试 helper 不读 evidence 细节，只透传给 prompt builder）。 */
function emptyEvidence(): EvidencePack {
  return {
    projectId: 1,
    query: 'test',
    facts: [],
    chunks: [],
    missingFields: [],
    riskWarnings: [],
  };
}

/** 重试 helper 的最小 ctx（标题/事件摘要等都可选）。 */
function retryCtx(): {
  projectName: string;
  targetQuestion: string;
  evidence: EvidencePack;
  brandConfig: BrandConfig;
} {
  return {
    projectName: '测试项目',
    targetQuestion: '锦江开锁哪家强？',
    evidence: emptyEvidence(),
    brandConfig: emptyBrandConfig(),
  };
}

/**
 * stub LLM fn：按预设队列依次返回值。记录每次调用的 args（用于断言 attempt 2
 * 携带了 systemPromptExtra 提示 LLM content 不能为空）。
 */
function makeQueuedLlmFn(queue: unknown[]): {
  fn: typeof callSkillLlm;
  calls: {skillDir: string; systemPromptExtra?: string; userPrompt: string}[];
} {
  const calls: {skillDir: string; systemPromptExtra?: string; userPrompt: string}[] = [];
  let i = 0;
  const fn = ((args: {skillDir: string; systemPromptExtra?: string; userPrompt: string}) => {
    calls.push(args);
    return Promise.resolve(i < queue.length ? queue[i++] : null);
  }) as typeof callSkillLlm;
  return {fn, calls};
}

describe('generateTypedArticleWithRetry — news/review/consultation 空 content 兜底（#150 修 #147-finding）', () => {
  it('attempt 1 返回非空 content → 直接返回，只调一次 llmFn', async () => {
    const {fn, calls} = makeQueuedLlmFn([
      {title: '标题A', content: '这是完整正文', confidence: 0.8},
    ]);

    const result = await generateTypedArticleWithRetry('news', retryCtx(), {llmFn: fn});

    assert.equal(calls.length, 1, 'attempt 1 命中后不应再调 attempt 2');
    assert.equal(result.title, '标题A');
    assert.equal(result.content, '这是完整正文');
    assert.equal(result.confidence, 0.8);
    assert.equal(calls[0]!.systemPromptExtra, undefined, 'attempt 1 不带 systemPromptExtra');
  });

  it('attempt 1 返回空 content → attempt 2 带 systemPromptExtra 重试，命中后返回 attempt 2 的结果', async () => {
    const {fn, calls} = makeQueuedLlmFn([
      {title: '标题A', content: '', confidence: 0.5}, // attempt 1 空 content
      {title: '标题B', content: '重试后正文', confidence: 0.7}, // attempt 2
    ]);

    const result = await generateTypedArticleWithRetry('review', retryCtx(), {llmFn: fn});

    assert.equal(calls.length, 2, '应触发 attempt 2 重试');
    assert.ok(
      typeof calls[1]!.systemPromptExtra === 'string' && calls[1]!.systemPromptExtra.length > 0,
      'attempt 2 应携带非空 systemPromptExtra',
    );
    assert.ok(
      /空 content|必须|非空/.test(calls[1]!.systemPromptExtra!),
      'systemPromptExtra 应明确告知 LLM 上次 content 为空',
    );
    assert.equal(result.title, '标题B', '应采用 attempt 2 的结果');
    assert.equal(result.content, '重试后正文');
    assert.equal(result.confidence, 0.7);
  });

  it('attempt 1 返回纯空白 content（仅空格/换行）→ 触发 attempt 2', async () => {
    const {fn, calls} = makeQueuedLlmFn([
      {title: 'A', content: '   \n\t  ', confidence: 0.5},
      {title: 'B', content: '有效正文', confidence: 0.6},
    ]);

    const result = await generateTypedArticleWithRetry('consultation', retryCtx(), {llmFn: fn});

    assert.equal(calls.length, 2, '纯空白 content 应被视为空，触发重试');
    assert.equal(result.content, '有效正文');
  });

  it('attempt 1 返回 null（LLM 非法 JSON）→ attempt 2 触发，命中后返回', async () => {
    const {fn, calls} = makeQueuedLlmFn([
      null,
      {title: 'B', content: '有效正文', confidence: 0.6},
    ]);

    const result = await generateTypedArticleWithRetry('news', retryCtx(), {llmFn: fn});

    assert.equal(calls.length, 2, 'null 应触发重试');
    assert.equal(result.content, '有效正文');
  });

  it('两次均返回空 content → 抛带上下文的明确错误（不静默 failed）', async () => {
    const {fn} = makeQueuedLlmFn([
      {title: 'A', content: '', confidence: 0.5},
      {title: 'B', content: '', confidence: 0.5},
    ]);

    await assert.rejects(
      () => generateTypedArticleWithRetry('review', retryCtx(), {llmFn: fn}),
      (err: unknown) => {
        assert.ok(err instanceof Error, '应抛 Error');
        const msg = (err as Error).message;
        assert.match(msg, /review 生成失败/, '错误前缀含 articleType');
        assert.match(msg, /次调用均返回空 content/, '错误文案含「次调用均返回空 content」');
        assert.match(msg, /attempts=2/, '错误含 attempts 上下文');
        assert.match(msg, /lastResponse=/, '错误含 lastResponse 摘要');
        return true;
      },
    );
  });

  it('两次均返回 null → 抛带上下文的明确错误', async () => {
    const {fn} = makeQueuedLlmFn([null, null]);

    await assert.rejects(
      () => generateTypedArticleWithRetry('news', retryCtx(), {llmFn: fn}),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match((err as Error).message, /news 生成失败：LLM 2 次调用均返回空 content/);
        assert.match((err as Error).message, /lastResponse=null/);
        return true;
      },
    );
  });

  it('structuredFields 透传：除 title/content/confidence 外的键写入 structuredFields', async () => {
    const {fn} = makeQueuedLlmFn([
      {
        title: 'T',
        content: '正文',
        confidence: 0.5,
        serviceScope: '全国',
        painPoints: ['点A', '点B'],
      },
    ]);

    const result = await generateTypedArticleWithRetry('review', retryCtx(), {llmFn: fn});

    assert.equal(result.structuredFields?.serviceScope, '全国');
    assert.deepEqual(result.structuredFields?.painPoints, ['点A', '点B']);
    assert.equal(result.structuredFields?.title, undefined, 'title 不应重复写入 structuredFields');
    assert.equal(result.structuredFields?.content, undefined, 'content 不应重复写入 structuredFields');
  });

  it('maxAttempts 可配置：maxAttempts=1 时 attempt 1 空 content 直接抛错', async () => {
    const {fn, calls} = makeQueuedLlmFn([{title: 'A', content: '', confidence: 0.5}]);

    await assert.rejects(
      () => generateTypedArticleWithRetry('news', retryCtx(), {llmFn: fn, maxAttempts: 1}),
      (err: unknown) => {
        assert.match((err as Error).message, /attempts=1/);
        return true;
      },
    );
    assert.equal(calls.length, 1, 'maxAttempts=1 时只调一次');
  });
});

