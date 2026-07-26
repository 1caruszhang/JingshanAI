import {defineConfig, devices } from '@playwright/test';

/**
 * #119 / #147: Two E2E seams coexist in this config.
 *
 *   - **chromium** (the original #119 seam): the RENDERER in browser mode (Vite
 *     dev server at :3000 via `npm run dev:web`), NOT packaged Electron. The
 *     dashboard navigation contract under test (`navigateTo`, `viewParams`,
 *     `setCurrentProject`) all runs in the renderer via React Context — no
 *     main-process involvement — so a browser against http://localhost:3000 is
 *     the right, simple seam. Needs the global `webServer` to boot dev:web.
 *
 *   - **electron** (#147/T2-verify): launches the real Electron app against a
 *     throwaway `--user-data-dir` (temp DB) and drives the full UI→IPC→main
 *     path, including real LLM calls. The fixture (`e2e/electron/fixtures.ts`)
 *     owns its own Vite (random port) + Electron lifecycle and never touches
 *     :3000, so the chromium `webServer` is pure waste here.
 *
 * To avoid booting a second dev:web for nothing, the global `webServer` is
 * skipped automatically when ONLY the electron project is selected. We detect
 * that at config-load time via `process.argv` — Playwright passes `--project`
 * through, so `npx playwright test --project=electron` Just Works with no env
 * var. Running both projects (or chromium alone) boots dev:web as before.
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

// Detect "only electron selected" so we can skip the chromium-only webServer.
// Playwright forwards its CLI args into process.argv at config-load time.
const argv = process.argv.slice(2);
const projectArgs = argv.filter((a) => a.startsWith('--project='));
const onlyElectron =
  projectArgs.length > 0 && projectArgs.every((a) => a === '--project=electron');

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  // LLM-backed electron tests need long per-test budgets; the spec files set
  // their own per-test timeouts (ranking 300s, others 180s). Keep the global
  // default low so the chromium seam fails fast as before.
  workers: 1,
  reporter: 'list',
  timeout: 30_000,
  expect: { timeout: 5_000 },
  use: {
    // Default baseURL for the chromium seam. The electron project overrides
    // this to '' so neither Playwright nor the spec ever navigates Electron
    // to :3000 — the fixture hands the spec a page already at the
    // Electron-loaded Vite URL.
    baseURL: 'http://localhost:3000',
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium',
      // Top-level specs only — excludes the e2e/electron/ subdirectory so the
      // two seams never cross-fire.
      testMatch: /e2e\/[^/]+\.spec\.ts/,
      use: {...devices['Desktop Chrome']},
    },
    {
      // #147/T2-verify: real Electron app, temp DB, real LLM. See
      // e2e/electron/README.md. Select with `npx playwright test --project=electron`.
      name: 'electron',
      testMatch: /e2e\/electron\/.*\.spec\.ts/,
      use: {
        // Neutralize the chromium seam's baseURL. Electron specs never call
        // page.goto() — the fixture returns a page already on the Electron
        // Vite URL. An empty baseURL prevents any accidental navigation to
        // :3000 (which would be the wrong process entirely).
        baseURL: '',
      },
    },
  ],
  webServer: onlyElectron
    ? undefined
    : {
        command: 'npm run dev:web',
        url: 'http://localhost:3000',
        reuseExistingServer: true,
        timeout: 60_000,
        stdout: 'ignore',
        stderr: 'pipe',
      },
});
