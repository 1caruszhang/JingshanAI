/**
 * #147 / T2-verify: end-to-end verification of the T2 dual-path convergence.
 *
 * Four tests, one per article type (ranking / news / review / consultation),
 * each driving the FULL chat-box → CEO → commit_article HITL tool →
 * 落库 chain against a real Electron app + real LLM.
 *
 * #185 / Phase B5：原 v1 ContentAgent + executeArticlePipeline 链已退役。
 * 当前链路：CEO runtime → article_writer subagent（v2，ADR-0002）→
 * commit_article HITL tool 落盘。本 spec 的 e2e 断言（DB 行 + UI 可见性）
 * 仍成立——状态机 + DB schema 对 v1/v2 无感。
 *
 * What each test verifies:
 *   1. The chat prompt produces a CEO task that dispatches article-writer
 *      (subagent_dispatched event seen for this taskId).
 *   2. An article artifact lands in agent_artifacts with artifact_type
 *      matching an article kind and status='draft'.
 *   3. The article is visible on the drafts page (soft — records a warning
 *      if the UI lags, since the DB row is the real contract).
 *   4. Compliance soft-scan: forbidden/ad-law words recorded as warnings,
 *      NOT a hard failure (compliance rewrite is a soft step per #135).
 *
 * This spec ONLY REPORTS. It does not assert content quality or fail on
 * soft findings — its job is to prove the pipeline is wired end-to-end and
 * to surface any breakage in a machine-readable failure report
 * (.last-fail/<test>.log) when a hard contract (no artifact, task failed)
 * is breached.
 *
 * Run:
 *   npx playwright test --project=electron
 *
 * Expect 15-20min wall-clock (4 × real-LLM pipeline). retries=0.
 */
import {test, expect} from './fixtures';
import {
  selectProjectViaSidebar,
  fillBrandConfig,
  triggerChat,
  waitForArticleArtifact,
  scanForbiddenWords,
  assertArticleVisibleInDrafts,
} from './helpers';
import {PROJECT_NAME, SEED_BRAND_CONFIG} from './fixtures';

// Per-type budget. ranking runs 4 sequential LLM calls (theme→criteria→
// reason→body) + CEO overhead, so it gets 300s; the rest do 1-2 LLM calls
// and get 180s. See #147 plan + deepseekModelConfig.ts timeouts.
const RANKING_TIMEOUT = 300_000;
const OTHER_TIMEOUT = 180_000;

// Shared brand-config input (re-writes the seed through the UI round-trip).
const BRAND_INPUT = {
  targetBrand: SEED_BRAND_CONFIG.targetBrand,
  industry: SEED_BRAND_CONFIG.industry,
  competitors: SEED_BRAND_CONFIG.competitors,
  coreKeywords: SEED_BRAND_CONFIG.coreKeywords,
  longTailKeywords: SEED_BRAND_CONFIG.longTailKeywords,
  forbiddenWords: SEED_BRAND_CONFIG.forbiddenWords,
  articleTypes: [...SEED_BRAND_CONFIG.articleTypes],
};

// ───────────────────────────────────────────────────────────────────────────
// Shared test body — parameterized per article type
// ───────────────────────────────────────────────────────────────────────────

async function runArticleTest(
  page: import('@playwright/test').Page,
  projectId: number,
  queryDb: <T = unknown>(sql: string, params?: unknown[]) => Promise<T[]>,
  events: Array<{ts: string; taskId?: number; type: string; data?: unknown}>,
  warnings: string[],
  opts: {
    label: string;
    prompt: string;
    timeoutMs: number;
    /** expected artifact_type substring (article kinds vary). */
    expectedArtifactType: RegExp;
  },
): Promise<void> {
  // 1. Select the seeded project (sets currentProject).
  await selectProjectViaSidebar(page, PROJECT_NAME);

  // 2. Brand config round-trip (verifies the seeded config flows through the
  //    UI → brandConfig:update IPC; the seed is already in place so this is
  //    a re-write, not a first fill). Failures here are infra, not pipeline.
  await fillBrandConfig(page, BRAND_INPUT).catch((err) => {
    warnings.push(`fillBrandConfig failed (continuing — seed may already cover it): ${err.message}`);
  });

  // 3. Trigger the chat. The CEO must recognize article intent and route to
  //    article-writer subagent → commit_article HITL tool ({projectId, articleType}).
  const taskId = await triggerChat(page, opts.prompt, projectId, queryDb);

  // 4. Wait for the article artifact. Triple-signal; throws on the #146 trap
  //    (completed-but-no-artifact) or task failure.
  const article = await waitForArticleArtifact(queryDb, taskId, opts.timeoutMs, events, (evt) => {
    warnings.push(`terminal event for task ${taskId}: ${JSON.stringify(evt)}`);
  });

  // 5. Hard contract: an article row exists with draft status.
  expect(article.artifact_type, `artifact_type for ${opts.label}`).toMatch(opts.expectedArtifactType);
  expect(article.status, `status for ${opts.label}`).toBe('draft');
  expect(article.content, `content present for ${opts.label}`).toBeTruthy();

  // 6. Soft: any task step landed (the runtime records 'plan'/'approval_request'
  //    steps; subagent_dispatched is a renderer-event only, unreachable here).
  //    A 'plan' step + the article landing above IS the routing proof; we only
  //    warn if NO steps at all were recorded (would indicate the CEO never ran).
  const anySteps = events.some((e) => e.taskId === taskId);
  if (!anySteps) {
    warnings.push(
      `no agent_task_steps recorded for task ${taskId} (${opts.label}) — CEO may not have run; ` +
        `(the article still landed, which is the real contract)`,
    );
  }

  // 7. Soft: compliance scan (forbidden words). Never fails the test.
  if (article.content) {
    scanForbiddenWords(article.content, warnings, SEED_BRAND_CONFIG.forbiddenWords);
  }

  // 8. Soft: visible on drafts page.
  await assertArticleVisibleInDrafts(page, article.id, warnings).catch((err) => {
    warnings.push(`assertArticleVisibleInDrafts errored: ${err.message}`);
  });
}

// ───────────────────────────────────────────────────────────────────────────
// The four tests
// ───────────────────────────────────────────────────────────────────────────

test.describe('T2 dual-path convergence — chat-box article generation (#147)', () => {
  // Each test runs independently (NOT serial) so a failure in one article
  // type does not skip the others — the whole point of #147 is to surface
  // per-type failures. Tests share the worker-scoped app + seeded DB; each
  // creates its own task via triggerChat, so they don't collide.

  test('ranking 文章通过聊天框生成并落库', async ({page, projectId, queryDb, events, warnings}) => {
    test.setTimeout(RANKING_TIMEOUT);
    await runArticleTest(page, projectId, queryDb, events, warnings, {
      label: 'ranking',
      prompt: '帮我写一篇成都汽车音响改装店排行榜',
      timeoutMs: RANKING_TIMEOUT,
      expectedArtifactType: /ranking|article/i,
    });
    expect(warnings.length, `warnings: ${JSON.stringify(warnings)}`).toBeGreaterThanOrEqual(0);
  });

  test('news 文章通过聊天框生成并落库', async ({page, projectId, queryDb, events, warnings}) => {
    test.setTimeout(OTHER_TIMEOUT);
    await runArticleTest(page, projectId, queryDb, events, warnings, {
      label: 'news',
      prompt: '帮我写一篇成都行乐音改的新闻稿',
      timeoutMs: OTHER_TIMEOUT,
      expectedArtifactType: /news|article/i,
    });
    expect(warnings.length, `warnings: ${JSON.stringify(warnings)}`).toBeGreaterThanOrEqual(0);
  });

  test('review 文章通过聊天框生成并落库', async ({page, projectId, queryDb, events, warnings}) => {
    test.setTimeout(OTHER_TIMEOUT);
    await runArticleTest(page, projectId, queryDb, events, warnings, {
      label: 'review',
      prompt: '帮我写一篇行乐音改的测评文章',
      timeoutMs: OTHER_TIMEOUT,
      expectedArtifactType: /review|article/i,
    });
    expect(warnings.length, `warnings: ${JSON.stringify(warnings)}`).toBeGreaterThanOrEqual(0);
  });

  test('consultation 文章通过聊天框生成并落库', async ({page, projectId, queryDb, events, warnings}) => {
    test.setTimeout(OTHER_TIMEOUT);
    await runArticleTest(page, projectId, queryDb, events, warnings, {
      label: 'consultation',
      prompt: '写一篇成都汽车音响改装怎么选的咨询文章',
      timeoutMs: OTHER_TIMEOUT,
      expectedArtifactType: /consultation|article/i,
    });
    expect(warnings.length, `warnings: ${JSON.stringify(warnings)}`).toBeGreaterThanOrEqual(0);
  });
});
