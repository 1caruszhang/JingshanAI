/**
 * articleWorkflowService.test.ts
 *
 * #135/T3c: transitionArticle 状态机测试（T1 设计落地）。
 *
 * 测试策略（#50）：不依赖真 SQLite/Electron，注入 mock db（参考 contextManager.test.ts）。
 * mock db 持有内存状态（status + review_status + article_reviews 行），prepare() 按语句
 * 返回不同的 {get/all/run} 实现，模拟 better-sqlite3 的事务语义。
 *
 * 覆盖：合法转换通过 / 非法转换抛 InvalidTransitionError / passed=false 改写 *_rejected /
 * 审核类写 article_reviews 行 / 事务原子性 / safeTransition 吞错。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {
  transitionArticle,
  safeTransition,
  updateDraftContent,
  InvalidTransitionError,
} from '../articleWorkflowService.ts';

/** 内存 db：模拟 better-sqlite3 的 prepare/get/all/run + transaction。 */
function makeDb(initial: {status: string; review_status: string; project_id: number}) {
  const state = {...initial};
  const reviews: Array<Record<string, unknown>> = [];

  return {
    state,
    reviews,
    prepare(sql: string) {
      return {
        // 查当前态
        get: (..._args: unknown[]) => {
          if (/SELECT status, review_status/.test(sql)) {
            return {status: state.status, review_status: state.review_status};
          }
          if (/SELECT project_id/.test(sql)) {
            return {project_id: state.project_id};
          }
          return undefined;
        },
        all: () => reviews,
        run: (...args: unknown[]) => {
          if (/UPDATE agent_artifacts/.test(sql)) {
            // 按 SET 子句里 ? 的出现顺序解析：updated_at 总在前，其后按出现顺序
            // 形如 SET updated_at=?, status=?, review_status=? WHERE id=?
            // 或   SET updated_at=?, status=? WHERE id=?
            // 或   SET updated_at=?, review_status=? WHERE id=?
            const setClause = sql.split('WHERE')[0];
            const colOrder: string[] = [];
            const re = /(\w+)\s*=\s*\?/g;
            let m: RegExpExecArray | null;
            while ((m = re.exec(setClause)) !== null) colOrder.push(m[1]);
            for (let i = 0; i < colOrder.length; i++) {
              const col = colOrder[i];
              const val = args[i];
              if (col === 'status') state.status = val as string;
              else if (col === 'review_status') state.review_status = val as string;
            }
            return {changes: 1};
          }
          if (/INSERT INTO article_reviews/.test(sql)) {
            reviews.push({sql, args});
            return {lastInsertRowid: reviews.length, changes: 1};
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

// ── 合法转换 ──────────────────────────────────────────────────────────────────

describe('transitionArticle — 生成链（status）', () => {
  it('generating → draft 合法（finalize）', () => {
    const db = makeDb({status: 'generating', review_status: 'pending', project_id: 1});
    const result = transitionArticle(1, {status: 'draft'}, {trigger: 'worker_generation'}, db);
    assert.equal(result.status, 'draft');
    assert.equal(result.reviewStatus, 'pending');
  });

  it('generating → failed 合法（pipeline_error / reaper）', () => {
    const db = makeDb({status: 'generating', review_status: 'pending', project_id: 1});
    const result = transitionArticle(1, {status: 'failed'}, {trigger: 'pipeline_error'}, db);
    assert.equal(result.status, 'failed');
  });

  it('draft → failed 合法（reaper / 手动）', () => {
    const db = makeDb({status: 'draft', review_status: 'pending', project_id: 1});
    const result = transitionArticle(1, {status: 'failed'}, {trigger: 'reaper'}, db);
    assert.equal(result.status, 'failed');
  });

  it('failed → draft 非法（终态不可复活）', () => {
    const db = makeDb({status: 'failed', review_status: 'pending', project_id: 1});
    assert.throws(
      () => transitionArticle(1, {status: 'draft'}, {trigger: 'manual'}, db),
      InvalidTransitionError,
    );
  });

  // #147-finding / #151: pipeline 曾因 finalizeArticleAfterGeneration 先裸 UPDATE
  // status='draft' 再调 transitionArticle({status:'draft'}) 而 4 类全挂——artifact 已
  // 在 draft|pending 态，再次 {status:'draft'} 是无变化的非法转换。锁定此禁令，倒逼
  // finalize 不碰 status、只由 transitionArticle 单点改态。
  it('draft|pending → draft|pending 非法（status 无变化，禁止 no-op 转换）', () => {
    const db = makeDb({status: 'draft', review_status: 'pending', project_id: 1});
    assert.throws(
      () => transitionArticle(1, {status: 'draft'}, {trigger: 'worker_generation'}, db),
      InvalidTransitionError,
    );
  });
});

// ── 审核链（review_status）─────────────────────────────────────────────────────

describe('transitionArticle — 审核链（review_status）', () => {
  it('pending → claim_reviewed 合法', () => {
    const db = makeDb({status: 'draft', review_status: 'pending', project_id: 1});
    const result = transitionArticle(
      1,
      {reviewStatus: 'claim_reviewed'},
      {trigger: 'claim_review', reviewer: 'doubao', passed: true},
      db,
    );
    assert.equal(result.reviewStatus, 'claim_reviewed');
  });

  it('claim_review 审 passed=false → 自动改写为 claim_rejected', () => {
    const db = makeDb({status: 'draft', review_status: 'pending', project_id: 1});
    const result = transitionArticle(
      1,
      {reviewStatus: 'claim_reviewed'},
      {trigger: 'claim_review', reviewer: 'doubao', passed: false},
      db,
    );
    assert.equal(result.reviewStatus, 'claim_rejected');
  });

  it('claim_reviewed → geo_reviewed 合法', () => {
    const db = makeDb({status: 'draft', review_status: 'claim_reviewed', project_id: 1});
    const result = transitionArticle(
      1,
      {reviewStatus: 'geo_reviewed'},
      {trigger: 'geo_review', reviewer: 'doubao'},
      db,
    );
    assert.equal(result.reviewStatus, 'geo_reviewed');
  });

  it('geo_review 审 passed=false → 自动改写为 geo_rejected', () => {
    const db = makeDb({status: 'draft', review_status: 'claim_reviewed', project_id: 1});
    const result = transitionArticle(
      1,
      {reviewStatus: 'geo_reviewed'},
      {trigger: 'geo_review', passed: false},
      db,
    );
    assert.equal(result.reviewStatus, 'geo_rejected');
  });

  it('geo_reviewed → approved 合法', () => {
    const db = makeDb({status: 'draft', review_status: 'geo_reviewed', project_id: 1});
    const result = transitionArticle(
      1,
      {reviewStatus: 'approved'},
      {trigger: 'manual_review', reviewer: 'human'},
      db,
    );
    assert.equal(result.reviewStatus, 'approved');
  });

  it('claim_rejected → pending 合法（打回重审）', () => {
    const db = makeDb({status: 'draft', review_status: 'claim_rejected', project_id: 1});
    const result = transitionArticle(1, {reviewStatus: 'pending'}, {trigger: 'resubmit'}, db);
    assert.equal(result.reviewStatus, 'pending');
  });

  it('geo_rejected → pending 合法（打回重审）', () => {
    const db = makeDb({status: 'draft', review_status: 'geo_rejected', project_id: 1});
    const result = transitionArticle(1, {reviewStatus: 'pending'}, {trigger: 'resubmit'}, db);
    assert.equal(result.reviewStatus, 'pending');
  });

  it('pending → geo_reviewed 非法（跳过 claim）', () => {
    const db = makeDb({status: 'draft', review_status: 'pending', project_id: 1});
    assert.throws(
      () => transitionArticle(1, {reviewStatus: 'geo_reviewed'}, {trigger: 'geo_review'}, db),
      InvalidTransitionError,
    );
  });

  it('claim_rejected → approved 非法（未重审）', () => {
    const db = makeDb({status: 'draft', review_status: 'claim_rejected', project_id: 1});
    assert.throws(
      () => transitionArticle(1, {reviewStatus: 'approved'}, {trigger: 'manual_review'}, db),
      InvalidTransitionError,
    );
  });

  it('generating → approved 非法（跳过生成）', () => {
    const db = makeDb({status: 'generating', review_status: 'pending', project_id: 1});
    assert.throws(
      () => transitionArticle(1, {reviewStatus: 'approved'}, {trigger: 'manual_review'}, db),
      InvalidTransitionError,
    );
  });
});

// ── #143/T2-b: draft:review 走 transitionArticle 的语义 ──────────────────────────
//
// draft:review IPC handler 现在调 transitionArticle(id, {reviewStatus: approved?'approved':'rejected'},
// {trigger:'manual_review', reviewer:'human', reviewNote})。下面覆盖：
//   - approved=true → review_status='approved' + 写一行 article_reviews（reviewer='human'）
//   - approved=false → review_status='rejected'（终态）
//   - rejected 是终态：无 → pending 边（打回重审走 claim_rejected/geo_rejected 路径，见下）
//   - claim_rejected/geo_rejected → pending 仍可走（resubmit 能力保留）

describe('transitionArticle — draft:review (manual_review / human)', () => {
  it('approved=true → review_status=approved + 写 article_reviews 行（reviewer=human）', () => {
    // 前置：人工 approve 只能从 geo_reviewed 进入（状态机要求先过 claim + geo）
    const db = makeDb({status: 'draft', review_status: 'geo_reviewed', project_id: 7});
    const result = transitionArticle(
      1,
      {reviewStatus: 'approved'},
      {trigger: 'manual_review', reviewer: 'human', reviewNote: '内容准确，可以发布'},
      db,
    );
    assert.equal(result.reviewStatus, 'approved');
    const reviews = (db as unknown as {reviews: Array<{args: unknown[]}>}).reviews;
    assert.equal(reviews.length, 1);
    // article_reviews INSERT 参数顺序：artifact_id, project_id, review_type, reviewer,
    //   passed, score, review_json, risk_warnings_json, created_at
    assert.equal(reviews[0].args[3], 'human'); // reviewer
    assert.equal(reviews[0].args[4], 1); // passed
    assert.equal(reviews[0].args[5], null); // score（手动审核不填）
    const reviewJson = JSON.parse(reviews[0].args[6] as string) as Record<string, unknown>;
    assert.equal(reviewJson.note, '内容准确，可以发布');
    assert.equal(reviewJson.trigger, 'manual_review');
    assert.equal(reviewJson.toReviewStatus, 'approved');
    assert.equal(reviews[0].args[7], null); // risk_warnings_json（手动审核不填）
  });

  it('approved=false → review_status=rejected（终态）+ reviewer=human', () => {
    // 前置：rejected 可从任意审核中间态进入；这里从 geo_reviewed 拒绝
    const db = makeDb({status: 'draft', review_status: 'geo_reviewed', project_id: 7});
    const result = transitionArticle(
      1,
      {reviewStatus: 'rejected'},
      {trigger: 'manual_review', reviewer: 'human', reviewNote: '事实存疑，驳回'},
      db,
    );
    assert.equal(result.reviewStatus, 'rejected');
    const reviews = (db as unknown as {reviews: Array<{args: unknown[]}>}).reviews;
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0].args[3], 'human'); // reviewer
    // article_reviews.passed 仅在 opts.passed === false 时记 0（claim/geo 自动审核改写路径）。
    // 手动 draft:review 不设 passed，故 passed 列记 1——这是实现既定语义，手动拒绝
    // 的判定已由 review_status='rejected' 本身表达，passed 列服务于自动审核的统计。
    assert.equal(reviews[0].args[4], 1); // passed
    assert.equal(reviews[0].args[5], null); // score（手动审核不填）
    const reviewJson = JSON.parse(reviews[0].args[6] as string) as Record<string, unknown>;
    assert.equal(reviewJson.note, '事实存疑，驳回');
    assert.equal(reviewJson.toReviewStatus, 'rejected');
    assert.equal(reviews[0].args[7], null); // risk_warnings_json（手动审核不填）
  });

  it('rejected 是终态：rejected → pending 非法（无打回边）', () => {
    // 设计决策（T1 §4）：rejected 是人工硬拒绝的终态。
    // 打回重审的 resubmit 能力走 claim_rejected / geo_rejected（见下一测试），
    // 而非 terminal rejected。锁死此约束防止误加边破坏终态语义。
    const db = makeDb({status: 'draft', review_status: 'rejected', project_id: 1});
    assert.throws(
      () => transitionArticle(1, {reviewStatus: 'pending'}, {trigger: 'manual_review'}, db),
      InvalidTransitionError,
    );
  });

  it('claim_rejected → pending 合法（审核拒绝后打回重审）', () => {
    const db = makeDb({status: 'draft', review_status: 'claim_rejected', project_id: 1});
    const result = transitionArticle(
      1,
      {reviewStatus: 'pending'},
      {trigger: 'manual_review', reviewer: 'human'},
      db,
    );
    assert.equal(result.reviewStatus, 'pending');
  });

  it('geo_rejected → pending 合法（审核拒绝后打回重审）', () => {
    const db = makeDb({status: 'draft', review_status: 'geo_rejected', project_id: 1});
    const result = transitionArticle(
      1,
      {reviewStatus: 'pending'},
      {trigger: 'manual_review', reviewer: 'human'},
      db,
    );
    assert.equal(result.reviewStatus, 'pending');
  });
});

// ── #143/T2-b: updateDraftContent 只更 content，绝不碰 status 列 ─────────────────
//
// draft:update 之前的 bug 是 `status = COALESCE(?, status)`——绕过状态机的裸
// UPDATE。重构后抽出 updateDraftContent 统一入口，单测锁死契约：发出的 UPDATE
// 只含 content + updated_at，不含 status / review_status。

describe('updateDraftContent — draft:update 只更 content 不碰 status（#143/T2-b）', () => {
  it('发出的 UPDATE 只含 content，不含 status / review_status', () => {
    // 用 recording mock db 捕获 UPDATE 的原始 SQL
    let recordedSql = '';
    const recDb = {
      prepare(sql: string) {
        return {
          get: () => undefined,
          all: () => [],
          run: (..._args: unknown[]) => {
            recordedSql = sql;
            return {changes: 1};
          },
        };
      },
      transaction: <T>(fn: () => T) => () => fn(),
    } as unknown as ReturnType<typeof import('../../../db/connection').getDb>;

    updateDraftContent(42, '# 新标题\n\n正文...', recDb);

    assert.match(recordedSql, /UPDATE agent_artifacts SET content = /, '应 UPDATE content 列');
    assert.doesNotMatch(recordedSql, /\bstatus\s*=/, '绝不含 status = 子句');
    assert.doesNotMatch(recordedSql, /review_status\s*=/, '绝不含 review_status = 子句');
    assert.match(recordedSql, /updated_at = datetime/, '应刷新 updated_at');
  });

  it('调用后 status / review_status 状态不变（用 makeDb 旁证）', () => {
    // makeDb 会把任何 `status = ?` 子句解析并改写 state.status；
    // 若 updateDraftContent 误含 status，这里 state.status 会变成传入的 content 字符串。
    const db = makeDb({status: 'draft', review_status: 'claim_reviewed', project_id: 7});

    updateDraftContent(42, '新正文', db);

    assert.equal(db.state.status, 'draft', 'status 未被改动');
    assert.equal(db.state.review_status, 'claim_reviewed', 'review_status 未被改动');
  });
});

// ── 副作用 + 边界 ─────────────────────────────────────────────────────────────

describe('transitionArticle — 副作用与边界', () => {
  it('审核类转换写一行 article_reviews', () => {
    const db = makeDb({status: 'draft', review_status: 'pending', project_id: 7});
    transitionArticle(
      1,
      {reviewStatus: 'claim_reviewed'},
      {trigger: 'claim_review', reviewer: 'doubao', passed: true, reviewNote: '事实准确'},
      db,
    );
    assert.equal((db as unknown as {reviews: unknown[]}).reviews.length, 1);
  });

  it('非审核转换（generating→draft）不写 article_reviews', () => {
    const db = makeDb({status: 'generating', review_status: 'pending', project_id: 7});
    transitionArticle(1, {status: 'draft'}, {trigger: 'worker_generation'}, db);
    assert.equal((db as unknown as {reviews: unknown[]}).reviews.length, 0);
  });

  it('target 两列都为空抛错', () => {
    const db = makeDb({status: 'generating', review_status: 'pending', project_id: 1});
    assert.throws(
      () => transitionArticle(1, {}, {trigger: 'noop'}, db),
      /至少指定/,
    );
  });

  it('allowOverride 跳过转换图校验（admin 强制）', () => {
    const db = makeDb({status: 'failed', review_status: 'pending', project_id: 1});
    const result = transitionArticle(
      1,
      {status: 'draft'},
      {trigger: 'admin_override', allowOverride: true},
      db,
    );
    assert.equal(result.status, 'draft');
  });

  it('artifact 不存在抛错', () => {
    const db = {
      prepare: () => ({get: () => undefined, all: () => [], run: () => ({})}),
      transaction: <T>(fn: () => T) => () => fn(),
    } as unknown as ReturnType<typeof import('../../../db/connection').getDb>;
    assert.throws(
      () => transitionArticle(999, {status: 'draft'}, {trigger: 'x'}, db),
      /不存在/,
    );
  });
});

describe('safeTransition', () => {
  it('合法转换正常执行', () => {
    const db = makeDb({status: 'generating', review_status: 'pending', project_id: 1});
    safeTransition(1, {status: 'failed'}, {trigger: 'pipeline_error'}, db);
    assert.equal((db as unknown as {state: {status: string}}).state.status, 'failed');
  });

  it('非法转换吞错不抛（失败分支专用）', () => {
    const db = makeDb({status: 'failed', review_status: 'pending', project_id: 1});
    // 不应抛错——pipeline catch 块依赖此行为不被状态机二次失败掩盖
    assert.doesNotThrow(() =>
      safeTransition(1, {status: 'draft'}, {trigger: 'pipeline_error'}, db),
    );
  });
});
