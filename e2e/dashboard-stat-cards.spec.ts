import {test, expect} from '@playwright/test';

/**
 * #136 / #119: Dashboard stat-card → StatListSheet E2E (empty-state edition).
 *
 * Test seam: the RENDERER in browser mode (http://localhost:3000 via
 * `npm run dev:web`). Navigation is renderer-only (React Context), so a plain
 * browser is the right seam — no Electron packaging needed.
 *
 * ---------------------------------------------------------------------------*
 * HISTORY (why this file looks the way it does)
 * ---------------------------------------------------------------------------*
 * #119 originally wrote 3 happy-path tests (card click → sheet opens → CTA /
 * row → navigation) and marked them test.skip because two dev:web blocker bugs
 * prevented the renderer from mounting:
 *   - Bug 1: a circular import TDZ between src/types/domain.ts and
 *     electron/services/facts/factTypes.ts.
 *   - Bug 2: no `window.electron` guard in dev:web, so IPC calls threw.
 * BOTH bugs are FIXED on main now (#127): Bug 1 by breaking the re-export,
 * Bug 2 by guarding the bridge.
 *
 * #127 part 2, however, chose to REJECT IPC in dev:web (clear Error) rather
 * than mock `window.electron`. That has a consequence the original #119 note
 * did not anticipate and that this ticket discovered:
 *
 *   In dev:web, projectService.getAll() rejects. Inside useDashboardData.load()
 *   (src/components/dashboard/useDashboardData.ts) that call is NOT wrapped in
 *   its own try/catch — so the whole async load() throws, control jumps to the
 *   finally, loading flips to false, BUT the `stats` state is never populated
 *   (it stays []). StatCards then renders its EmptyState placeholder
 *   ("暂无统计数据") — a plain <div>, NOT four clickable buttons. The same is
 *   true for useContentDashboardData on the content dashboard.
 *
 * In other words: the spec #113 design intent ("value=0 cards stay clickable,
 * empty state handled inside the sheet") only holds when the projects IPC
 * resolves. Under the dev:web reject path there are NO clickable stat cards at
 * all, so the three card→sheet contracts literally cannot be exercised without
 * either (a) mocking the IPC, or (b) changing app source. This ticket is
 * explicitly forbidden from doing either.
 *
 * Resolution (per the ticket's escape clause "adjust the test to the minimal
 * verifiable contract, or keep it .skip with a clear documented reason"):
 *   - The 3 card→sheet tests below are KEPT .skip with the corrected, current
 *     blocker reason. The OLD skip note (TDZ + missing window.electron mock)
 *     was stale post-#127 and is replaced with the accurate reject-path
 *     finding above. They will flip green once a mock-infra ticket lands a
 *     seeded Project[] (or once the hook catches the projects fetch and the
 *     app degrades to four value=0 cards — whichever comes first).
 *   - Three LIVE empty-state regression tests are added that verify the
 *     contracts which DO hold in dev:web today: the renderer mounts (locks the
 *     #127 fix against regressions), sidebar navigation works, and both
 *     dashboards degrade to their empty-state copy under the reject path.
 *
 * All assertions are EXTERNAL BEHAVIOR ONLY (spec #113): visible text, dialog
 * presence, navigation outcomes. No React state, className, or internal
 * function assertions.
 */

test.describe('Dashboard empty-state regression (#136 — dev:web post-#127)', () => {
  // ---------------------------------------------------------------------------
  // LIVE: contracts that hold under dev:web's reject-not-mock empty state.
  // ---------------------------------------------------------------------------

  test('renderer mounts in dev:web (locks #127 TDZ + window.electron fix)', async ({page}) => {
    // Pre-#127 this threw a TDZ ReferenceError before React mounted. If the
    // DashboardView renders, #127 is still fixed. Anchored on the dashboard
    // subtitle (i18n zh.dashboardSubtitle) because it is unique on the page;
    // the h1 greeting text is NOT unique (the AI chat panel renders the same
    // greeting in a role=log), so it would trip Playwright strict mode.
    await page.goto('/', {waitUntil: 'domcontentloaded'});
    await expect(page.getByText('随时掌控 GEO 优化与发布运行趋势。')).toBeVisible({timeout: 15_000});
  });

  test('sidebar navigates dashboard → content dashboard', async ({page}) => {
    // Navigation is renderer-only (React Context, no main process), so it is
    // fully exercisable in dev:web. Verifies the contentDashboard view mounts
    // and shows its own heading/subtitle — no data needed.
    await page.goto('/', {waitUntil: 'domcontentloaded'});
    await expect(page.getByText('随时掌控 GEO 优化与发布运行趋势。')).toBeVisible({timeout: 15_000});

    // Sidebar entry for the content dashboard. Label verified against
    // src/lib/i18n.ts (zh.contentDashboard === '内容资产') and consumed in
    // src/components/layout/Sidebar.tsx mainMenu.
    await page.getByRole('button', {name: '内容资产'}).click();

    // ContentDashboardView h1 === i18n zh.contentDashboardTitle '内容资产看板'
    // — unique on the page (verified: 0 matches before nav, 1 after).
    await expect(page.getByRole('heading', {level: 1, name: '内容资产看板'})).toBeVisible();
    await expect(page.getByText('跨项目聚合知识库与内容生产资产，掌握全局健康度。')).toBeVisible();
  });

  test('both dashboards degrade to empty-state copy under the IPC reject path', async ({page}) => {
    // dev:web rejects every IPC (#127 part 2). useDashboardData /
    // useContentDashboardData both throw inside load() before populating
    // stats, so StatCards renders its EmptyState placeholder. This locks that
    // degradation as the documented current behavior — a future change that
    // makes the hook catch the projects fetch (and thus emit four value=0
    // clickable cards) will flip this test and the .skip'd card→sheet tests
    // should be revisited together.
    await page.goto('/', {waitUntil: 'domcontentloaded'});
    await expect(page.getByText('随时掌控 GEO 优化与发布运行趋势。')).toBeVisible({timeout: 15_000});
    await expect(page.getByText('暂无统计数据')).toBeVisible();

    await page.getByRole('button', {name: '内容资产'}).click();
    await expect(page.getByRole('heading', {level: 1, name: '内容资产看板'})).toBeVisible();
    await expect(page.getByText('暂无统计数据')).toBeVisible();
  });

  // ---------------------------------------------------------------------------
  // SKIPPED: the three card→sheet contracts. NOT verifiable in dev:web today.
  // See file header for the full reason. Kept (not deleted) so the moment a
  // mock-infra ticket — or a hook change that catches the projects fetch —
  // lands, these flip live and cover the seed-data / empty-card paths.
  // ---------------------------------------------------------------------------

  test.skip('项目数 card → projects sheet opens; empty-state CTA present; Escape closes', async ({page}) => {
    // BLOCKER (current, post-#127): in dev:web projectService.getAll() rejects
    // and useDashboardData.load() does not catch it, so stats stays [] and
    // StatCards renders the non-clickable EmptyState placeholder — there is no
    // 项目数 button to click. The contract (click → dialog appears → empty
    // shows 「暂无项目」 + 「新建项目」 CTA → Escape closes) becomes runnable
    // once either a seeded Project[] mock exists OR the hook degrades to four
    // value=0 cards. Source-verified selectors for when that lands:
    //   - card label: hardcoded '项目数' (useDashboardData.ts, not i18n)
    //   - sheet title: i18n statSheetProjectsTitle === '项目列表'
    //   - empty message: statSheetNoProjects === '暂无项目'
    //   - empty CTA: statSheetCreateProject === '新建项目'
    await page.goto('/', {waitUntil: 'domcontentloaded'});
    await expect(page.getByText(/随时掌控 GEO/)).toBeVisible({timeout: 15_000});

    const card = page.getByRole('button', {name: /项目数/});
    await card.click();

    const sheet = page.getByRole('dialog');
    await expect(sheet).toBeVisible();
    await expect(sheet.getByText(/项目列表/)).toBeVisible();
    await expect(sheet.getByText(/暂无项目/)).toBeVisible();
    await expect(sheet.getByRole('button', {name: /新建项目/})).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
  });

  test.skip('生成任务 card (no current project) → sheet shows 选择项目 CTA', async ({page}) => {
    // BLOCKER: same as above — no 生成任务 button renders in dev:web empty
    // state. Contract (#118): currentProject=null routes the sheet to a
    // 「请先选择项目」 message + 「选择项目」 CTA. Source-verified selectors:
    //   - card label: hardcoded '生成任务' (useDashboardData.ts)
    //   - sheet title: statSheetTasksTitle === '生成任务'
    //   - empty message: statSheetSelectProjectFirst === '请先选择项目'
    //   - empty CTA: statSheetSelectProject === '选择项目'
    await page.goto('/', {waitUntil: 'domcontentloaded'});
    await expect(page.getByText(/随时掌控 GEO/)).toBeVisible({timeout: 15_000});

    const card = page.getByRole('button', {name: /生成任务/});
    await card.click();

    const sheet = page.getByRole('dialog');
    await expect(sheet).toBeVisible();
    await expect(sheet.getByText(/请先选择项目/)).toBeVisible();
    await expect(sheet.getByRole('button', {name: /选择项目/})).toBeVisible();
  });

  test.skip('企业事实 card → facts sheet opens; Escape closes', async ({page}) => {
    // BLOCKER: same reject-path issue on the content dashboard — no 企业事实
    // button renders in dev:web empty state. Contract: click → dialog appears
    // → Escape closes (radix native). Source-verified selectors:
    //   - sidebar nav (dashboard → content dashboard): '内容资产'
    //     (i18n zh.contentDashboard; Sidebar.tsx mainMenu)
    //   - card label: hardcoded '企业事实' (useContentDashboardData.ts)
    //   - sheet title: statSheetFactsTitle === '企业事实'
    await page.goto('/', {waitUntil: 'domcontentloaded'});
    await page.getByRole('button', {name: '内容资产'}).click();
    await expect(page.getByRole('heading', {level: 1, name: '内容资产看板'})).toBeVisible();

    const card = page.getByRole('button', {name: /企业事实/});
    await card.click();

    const sheet = page.getByRole('dialog');
    await expect(sheet).toBeVisible();
    await expect(sheet.getByText(/企业事实/)).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
  });
});
