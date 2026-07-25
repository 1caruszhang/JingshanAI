import {test, expect} from '@playwright/test';

/**
 * #119: Dashboard stat-card → StatListSheet happy-path E2E tests.
 *
 * === READ THIS BEFORE TOUCHING THE .skip()'d TESTS ===
 *
 * Test seam: the RENDERER in browser mode (http://localhost:3000 via
 * `npm run dev:web`). Navigation is renderer-only (React Context), so a plain
 * browser is the right seam — no Electron packaging needed.
 *
 * Two PRE-EXISTING bugs in the app source prevent the happy-path contract from
 * being exercised under dev:web today. Both are reported in the #119
 * resolution comment; this ticket does NOT fix them (modifying app source to
 * make tests pass is the red flag the ticket explicitly forbids).
 *
 * BUG 1 — Circular import TDZ crashes the renderer on load (HARD BLOCKER):
 *   - src/types/domain.ts (lines 979-980) re-exports from
 *     electron/services/facts/factTypes.ts, and factTypes.ts line 1 imports
 *     `INFER_BLOCKED_FACT_TYPES as SHARED_INFER_BLOCKED` back from
 *     @/types/domain.
 *   - Under dev:web's strict browser ESM this is a temporal-dead-zone
 *     ReferenceError ("Cannot access 'SHARED_INFER_BLOCKED' before
 *     initialization") thrown the moment anything imports @/types/domain —
 *     i.e. before React mounts. The renderer is BLANK: no h1, no sidebar.
 *   - Verified empirically against commit 343a238 (genuine HEAD of the
 *     chain): `npm run dev:web` → page.goto('/') settles with an empty
 *     <body> and exactly one pageerror carrying that TDZ message.
 *
 * BUG 2 — No `window.electron` mock in dev:web (would block once Bug 1 fixed):
 *   - src/lib/electron-api.ts calls `window.electron.invoke(...)` with NO guard.
 *   - vite.config.ts / scripts/dev.mjs / index.html leave `window.electron`
 *     undefined, so every IPC call would throw `Cannot read properties of
 *     undefined (reading 'invoke')`.
 *   - In useDashboardData / useContentDashboardData the throw would escape the
 *     try/finally (no catch): `stats` stays `[]` and StatCards would render
 *     its EmptyState branch ("暂无统计数据") instead of clickable <button>
 *     cards. (Observed only when Bug 1 is patched locally — not committed.)
 *
 * Decision (per ticket): DO NOT modify app source to make tests pass. Instead:
 *   1. The first test below is LIVE and locks the CURRENT verified renderer-
 *      in-dev:web behavior (renderer does NOT mount; TDZ pageerror fires;
 *      body empty). When a future ticket fixes Bug 1, this assertion will
 *      fail loudly — that is the signal to flip the .skip()'d happy-path
 *      tests back on (and to then contend with Bug 2's empty-state path).
 *   2. The happy-path tests (项目数 card, 企业事实 card, 生成任务 read-only
 *      card) are committed as .skip skeletons so the contract is documented
 *      and ready to activate. Each carries a TODO pointing at the blockers.
 *
 * External-behavior-only (per spec #113): these tests assert what the user
 * sees — sheet appears/disappears, navigation lands on the right view, CTA
 * button is present. They do NOT poke at React state, classNames beyond what
 * the user sees, or internal function calls.
 */

test.describe('Dashboard stat-card → StatListSheet (#114-118 regression)', () => {
  test('LIVE PROBE: dev:web renderer does NOT mount — circular-import TDZ in @/types/domain throws before React loads', async ({page}) => {
    // This test documents the CURRENT verified behavior under dev:web at the
    // tip of the #114-118 chain (commit 343a238). It will START FAILING the
    // moment Bug 1 (the circular re-export in src/types/domain.ts ↔
    // electron/services/facts/factTypes.ts) is fixed — at which point remove
    // .skip from the happy-path tests below and rewrite this probe to assert
    // the Bug-2 empty-state path (StatCards renders "暂无统计数据").
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(String(err)));

    // domcontentloaded (not networkidle) — Vite's HMR websocket keeps the
    // page in "network active" state forever, so networkidle never settles.
    await page.goto('/', {waitUntil: 'domcontentloaded'});
    // Give the module graph a moment to evaluate and throw.
    await page.waitForTimeout(1500);

    // Bug 1: the TDZ ReferenceError fires on the @/types/domain ↔ factTypes
    // circular import, before React mounts.
    expect(
      errors.some((e) => e.includes('SHARED_INFER_BLOCKED')),
      `expected the TDZ pageerror, got: ${JSON.stringify(errors)}`,
    ).toBeTruthy();

    // Consequence: the renderer never mounts — body stays empty and no
    // heading / clickable stat card renders. Locking this so the fix is
    // detectable (these assertions flip green → red once Bug 1 is resolved).
    const h1Count = await page.locator('h1').count();
    expect(h1Count, 'renderer should mount no h1 until Bug 1 is fixed').toBe(0);
    await expect(page.getByRole('button', {name: /项目数/})).toHaveCount(0);
    await expect(page.getByRole('button', {name: /企业事实/})).toHaveCount(0);
  });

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
