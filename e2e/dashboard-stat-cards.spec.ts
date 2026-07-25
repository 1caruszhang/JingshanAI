import {test, expect} from '@playwright/test';

/**
 * #119: Dashboard stat-card → StatListSheet happy-path E2E tests.
 *
 * Test seam: the RENDERER in browser mode (http://localhost:3000 via
 * `npm run dev:web`). Navigation is renderer-only (React Context), so a plain
 * browser is the right seam — no Electron packaging needed.
 *
 * The three tests below are .skip()'d because of two PRE-EXISTING app bugs
 * that prevent dev:web from rendering the React tree today (reported in the
 * #119 resolution; this ticket does NOT fix app source):
 *   - Bug 1: a circular import TDZ in src/types/domain ↔ electron/services/
 *     facts/factTypes.ts throws before React mounts.
 *   - Bug 2: no `window.electron` mock in dev:web, so IPC calls would throw.
 * Once both are fixed + seeded mocks exist, remove the .skip and these
 * external-behavior-only assertions (card click → sheet opens → navigation
 * lands correctly / CTA present) become runnable. No React-state assertions.
 */

test.describe('Dashboard stat-card → StatListSheet (#114-118 regression)', () => {
  // ---------------------------------------------------------------------------
  // Happy-path skeletons — SKIP until dev:web renders the renderer (Bug 1 + 2).
  // Each test exercises the EXTERNAL contract only (card click → sheet opens
  // → navigation lands correctly / CTA present). No React-state assertions.
  // ---------------------------------------------------------------------------

  test.skip('TODO(dev:web-blockers): 项目数 card → projects sheet opens; Escape closes it', async ({page}) => {
    // Blockers: Bug 1 (TDZ crash) + Bug 2 (no window.electron mock). With both
    // fixed + a seeded Project[] mock, useDashboardData emits 4 clickable cards
    // and the 项目数 sheet shows per-project rows.
    await page.goto('/', {waitUntil: 'domcontentloaded'});
    await expect(page.getByText(/随时掌控 GEO/)).toBeVisible({timeout: 15_000});

    const card = page.getByRole('button', {name: /项目数/});
    await card.click();

    const sheet = page.getByRole('dialog');
    await expect(sheet).toBeVisible();
    await expect(sheet.getByText(/项目列表/)).toBeVisible();

    // Escape closes (radix Sheet native behavior — no extra wiring).
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
  });

  test.skip('TODO(dev:web-blockers): 企业事实 card → facts sheet → click project → lands on kbIngest facts tab', async ({page}) => {
    // Blockers: Bug 1 + Bug 2, plus a seeded project so the facts sheet has
    // at least one clickable row.
    await page.goto('/', {waitUntil: 'domcontentloaded'});
    // Navigate to the content dashboard (second main-menu entry).
    await page.getByRole('button', {name: /内容资产看板|内容看板|Content/}).first().click();

    const card = page.getByRole('button', {name: /企业事实/});
    await card.click();

    const sheet = page.getByRole('dialog');
    await expect(sheet).toBeVisible();
    await expect(sheet.getByText(/企业事实/)).toBeVisible();

    // Click the first project row — contract: setCurrentProject + deep-link
    // to kbIngest with initialTab='facts' and initialFactStatus='confirmed'.
    await sheet.getByRole('button').first().click();

    // External signal that navigation landed on kbIngest facts tab. We do not
    // read viewParams (internal state); the visible facts-tab label suffices.
    await expect(page.getByText(/事实/).first()).toBeVisible();
  });

  test.skip('TODO(dev:web-blockers): 生成任务 card (no current project) → sheet shows 选择项目 CTA', async ({page}) => {
    // Blockers: Bug 1 + Bug 2. This is the read-only empty-state path added
    // in #118 — currentProject=null routes to the 选择项目 CTA which re-opens
    // the projects sheet.
    await page.goto('/', {waitUntil: 'domcontentloaded'});
    await expect(page.getByText(/随时掌控 GEO/)).toBeVisible({timeout: 15_000});

    const card = page.getByRole('button', {name: /生成任务/});
    await card.click();

    const sheet = page.getByRole('dialog');
    await expect(sheet).toBeVisible();
    // #118 empty-state contract: 请先选择项目 message + 选择项目 CTA button.
    await expect(sheet.getByText(/请先选择项目/)).toBeVisible();
    await expect(sheet.getByRole('button', {name: /选择项目/})).toBeVisible();
  });
});
