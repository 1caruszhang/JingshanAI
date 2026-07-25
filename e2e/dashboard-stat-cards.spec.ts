import {test, expect} from '@playwright/test';

/**
 * #136 / #119 / #137: Dashboard stat-card → StatListSheet E2E (empty-state edition).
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
 * than mock `window.electron`. That left the dashboard hooks with a secondary
 * production usability bug: the top-level `projectService.getAll()` call in
 * useDashboardData.load() / useContentDashboardData.load() was NOT wrapped in
 * its own try/catch, so on reject the whole load() threw, setStats never ran,
 * stats stayed [], and StatCards rendered its non-clickable EmptyState
 * placeholder ("暂无统计数据") — all four cards vanished. That violated spec
 * #113's "value=0 仍可点不置灰" intent (cards should ALWAYS render; empty state
 * belongs inside the sheet).
 *
 * #137 FIXED that: each top-level IPC now has its own try/catch so a single
 * reject degrades that branch to empty/0 while setStats still runs. Under the
 * dev:web reject path BOTH dashboards now render four value=0 CLICKABLE cards
 * instead of the "暂无统计数据" placeholder.
 *
 * Consequence (this file): the empty-state copy test is flipped to assert the
 * four value=0 cards (not the placeholder), and the three card→sheet tests
 * that were .skip'd since #119 are now LIVE — cards are clickable again, so
 * the empty-state sheet contracts (暂无项目 + 新建项目 CTA, 请先选择项目 +
 * 选择项目 CTA, plain dialog open + Escape) are fully exercisable in dev:web
 * with zero mock infra.
 *
 * All assertions are EXTERNAL BEHAVIOR ONLY (spec #113): visible text, dialog
 * presence, navigation outcomes. No React state, className, or internal
 * function assertions.
 */

test.describe('Dashboard stat-card → sheet regression (#136 + #137 — dev:web empty state)', () => {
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

  test('both dashboards render four value=0 clickable cards under the IPC reject path (#137)', async ({page}) => {
    // dev:web rejects every IPC (#127 part 2). Pre-#137 that aborted load()
    // before setStats ran, so StatCards rendered its "暂无统计数据" EmptyState
    // placeholder (a plain div, no buttons). #137 gave the top-level
    // projectService.getAll() its own try/catch in both hooks so it degrades
    // to [] and setStats still emits four value=0 cards — clickable via
    // DashboardView/ContentDashboardView's statsWithClick wiring. This locks
    // that spec #113 contract ("value=0 仍可点不置灰") against regression.
    await page.goto('/', {waitUntil: 'domcontentloaded'});
    await expect(page.getByText('随时掌控 GEO 优化与发布运行趋势。')).toBeVisible({timeout: 15_000});

    // NOT the empty-state placeholder — the four cards render as buttons.
    await expect(page.getByText('暂无统计数据')).toBeHidden();
    const projectCard = page.getByRole('button', {name: /项目数/});
    await expect(projectCard).toBeVisible();

    // The card value renders as '0' under the reject path (projectCount=0).
    // value=0 cards stay clickable per spec #113.
    await expect(projectCard).toContainText('0', {useInnerText: true});

    // Same contract on the content dashboard.
    await page.getByRole('button', {name: '内容资产'}).click();
    await expect(page.getByRole('heading', {level: 1, name: '内容资产看板'})).toBeVisible();
    await expect(page.getByText('暂无统计数据')).toBeHidden();
    const factsCard = page.getByRole('button', {name: /企业事实/});
    await expect(factsCard).toBeVisible();
    await expect(factsCard).toContainText('0', {useInnerText: true});
  });

  // ---------------------------------------------------------------------------
  // LIVE (flipped from .skip by #137): the three card→sheet contracts.
  // #137 made the cards render (value=0, clickable) under the dev:web reject
  // path, so these are now exerciable with no mock infra. Each covers the
  // empty-state contract the sheet shows when the backing data is absent.
  // ---------------------------------------------------------------------------

  test('项目数 card → projects sheet opens; empty-state CTA present; Escape closes', async ({page}) => {
    // Pre-#137 this was .skip'd because no 项目数 button rendered in dev:web
    // (load() aborted before setStats). #137 catches projectService.getAll(),
    // so the card renders as value=0 and is clickable. Contract: click →
    // dialog appears → empty shows 「暂无项目」 + 「新建项目」 CTA → Escape
    // closes. Source-verified selectors:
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

  test('生成任务 card (no current project) → sheet shows 选择项目 CTA', async ({page}) => {
    // Pre-#137 this was .skip'd (no 生成任务 button in dev:web). #137 makes
    // the card render as value=0 and clickable. Contract (#118): currentProject
    // = null routes the sheet to a 「请先选择项目」 message + 「选择项目」 CTA.
    // Source-verified selectors:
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

  test('企业事实 card → facts sheet opens; Escape closes', async ({page}) => {
    // Pre-#137 this was .skip'd (no 企业事实 button in dev:web). #137 makes
    // the card render as value=0 and clickable on the content dashboard.
    // Contract: click → dialog appears → Escape closes (radix native).
    // Source-verified selectors:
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
