import {defineConfig, devices } from '@playwright/test';

/**
 * #119: Minimal Playwright config — the first E2E test infrastructure for this repo.
 *
 * Test seam: the RENDERER in browser mode (Vite dev server at :3000 via
 * `npm run dev:web`), NOT packaged Electron. The dashboard navigation contract
 * under test (`navigateTo`, `viewParams`, `setCurrentProject`) all runs in the
 * renderer via React Context — no main-process involvement — so a browser
 * against http://localhost:3000 is the right, simple seam.
 *
 * Dev:web blockers (verified, see e2e/dashboard-stat-cards.spec.ts and the
 * #119 resolution comment):
 *   - Bug 1: a circular re-export between src/types/domain.ts and
 *     electron/services/facts/factTypes.ts throws a TDZ ReferenceError on
 *     load, so the renderer never mounts in dev:web.
 *   - Bug 2: there is no mock for `window.electron` in dev:web, so every IPC
 *     call in src/lib/electron-api.ts would throw once Bug 1 is fixed.
 * The happy-path tests are consequently marked .skip with a TODO; one live
 * probe test locks the current renderer-in-dev:web behavior so a future fix
 * to either bug will flip the skipped tests green.
 *
 * `reuseExistingServer: true` so `npm run dev:web` started by hand for local
 * dev is reused instead of being restarted on every `npx playwright test`.
 */
export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: 'list',
  timeout: 30_000,
  expect: { timeout: 5_000 },
  use: {
    baseURL: 'http://localhost:3000',
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium',
      use: {...devices['Desktop Chrome']},
    },
  ],
  webServer: {
    command: 'npm run dev:web',
    url: 'http://localhost:3000',
    reuseExistingServer: true,
    timeout: 60_000,
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
