# T2-verify: Playwright Electron E2E (#147)

End-to-end verification of the **T2 dual-path article pipeline convergence**
(#141–#146). This suite launches the real Electron app against a throwaway
temp DB, seeds it with a real project (成都行乐音改, 10 confirmed facts, a
selected question, a brand config), and drives the **chat-box path** —
聊天框 → CEO → ContentAgent.commit_article → executeArticlePipeline → 落库 —
for all four article types (ranking / news / review / consultation) against
the **real LLM**.

It **only reports**. It does not fix, does not assert content quality, and
records soft findings (compliance, drafts-page visibility, CEO routing) as
warnings rather than failures. Its sole job is to prove the pipeline is wired
end-to-end and to surface any hard breakage (no artifact, task failed) in a
machine-readable failure report.

---

## Run it

```bash
# From the repo root. Real LLM — costs API quota, ~15-20 min wall-clock.
npx playwright test --project=electron
```

This selects the `electron` project and automatically **skips** the chromium
seam's `webServer` (no useless `npm run dev:web` boot). The fixture boots its
own Vite (random port) + Electron (temp `--user-data-dir`).

### Run a single type

```bash
npx playwright test --project=electron -g "ranking"
npx playwright test --project=electron -g "consultation"
```

### Prereqs

- `.env` populated with valid `DEEPSEEK_*` / `ARK_*` keys (same as `npm run dev`).
- `npm install` has run (Playwright + Electron + better-sqlite3 present).
- First run on a fresh checkout: Playwright downloads its browsers on demand;
  Electron itself comes from `node_modules/electron`.

---

## What each test does

`article-generation.spec.ts` runs four serial tests, one per type:

| test    | chat prompt                                       | timeout |
| ------- | ------------------------------------------------- | ------- |
| ranking | 帮我写一篇成都汽车音响改装店排行榜                | 300 s   |
| news    | 帮我写一篇成都行乐音改的新闻稿                    | 180 s   |
| review  | 帮我写一篇行乐音改的测评文章                      | 180 s   |
| consultation | 写一篇成都汽车音响改装怎么选的咨询文章       | 180 s   |

Each test, in order:

1. `selectProjectViaSidebar` — click 成都行乐音改 in the sidebar.
2. `fillBrandConfig` — open 品牌配置 tab, rewrite the seeded config through
   the UI (round-trips `brandConfig:update` IPC), save, wait for the toast.
3. `triggerChat` — open 智能Agent, fill the textarea, **click** the Submit
   button (not Enter — see `ChatInput.tsx:327`), read the new taskId back via
   `agentTask:list`.
4. `waitForArticleArtifact` — **triple-signal** completion judgment (see below).
5. Hard asserts: `artifact_type` matches an article kind, `status === 'draft'`,
   `content` non-empty.
6. Soft (warning, not failure): `subagent_dispatched` event seen for the task
   (articleType passthrough), forbidden-word compliance scan, drafts-page
   visibility.

---

## Completion judgment — why we never trust UI text

`waitForArticleArtifact(taskId, timeoutMs)` resolves when the article row
lands in `agent_artifacts`. It polls three signals:

1. `agentTask:get` → wait for terminal status (`completed` / `failed`).
2. `agentTask:artifacts` → find a row with `artifact_type != 'agent_response'`
   and `status = 'draft'` (the article).
3. Short-circuit reject on task `failed`.

### The #146 trap (the reason signal #2 exists)

`commit_article` gates on two preconditions: at least one **confirmed** fact
and one **selected** question. When the gate fires, the CEO task is still
marked **`completed`** but produces **no article artifact** — checking
`status` alone reports success for a pipeline that did nothing. The helper
detects "terminal status but no article row" and rejects with a precise
`precondition_failed` message so the failure report is unambiguous.

---

## Failure reports

On any test failure or timeout, the fixture dumps a full report to
`.last-fail/<test-name>.log` AND echoes it to stdout. The report contains:

- **MAIN PROCESS LOGS** — everything the Electron main process logged
  (`[geoAgentDeepAgentRuntime]`, `[agentTask:run]`, migration output, errors).
- **RENDERER CONSOLE** — `console.log/warn/error` from the React app.
- **RENDERER UNCAUGHT** — `pageerror` (uncaught exceptions).
- **CEO EVENT TIMELINE** — `plan_created` / `subagent_dispatched` /
  `completed` / `error` events for the task, with timestamps.
- **WARNINGS** — soft findings recorded during the test.
- **FINAL DB STATE** — `agent_tasks` + `agent_artifacts` rows for the project
  (so you can see exactly what landed, including the "completed but no
  artifact" trap, and read the CEO's `current_objective` / `last_action`).
- **SCREENSHOT** — `.last-fail/<test-name>.png` (full page) when the window
  is still alive.

Read `.last-fail/` first; it has everything you need to triage without
re-running.

---

## How the temp DB is seeded

`fixtures.ts` creates a fresh temp dir per spec-file run, applies the
migration SQL files in order (mirroring `electron/db/migrations.ts`), then
seeds directly with `better-sqlite3` **before** Electron launches:

- `projects`: one row (成都行乐音改).
- `enterprise_facts`: 10 rows, all `status='confirmed'` (the gate requires
  confirmed, not candidate).
- `question_pools`: one row, `status='selected'` (the gate requires selected).
- `project_brand_configs`: one row, brand config for 行乐音改.

Seeding is done via direct SQL (not the LLM extract path) so the test is
**deterministic** — the seed does not spend API quota or depend on extraction
quality. The fixture tears the temp dir down in `afterAll`.

### Why not seed through the UI?

UI upload + fact extraction + question generation is the slow, LLM-backed
path the test is trying to *verify* — seeding through it would make the seed
non-deterministic and the test would be exercising the seed, not the
pipeline. The seed's job is to put the app into a realistic ready state; the
direct insert mirrors exactly what those LLM steps would have written.

---

## Project structure

```
e2e/electron/
├── fixtures.ts                  # boot (esbuild→Vite→Electron), seed, log capture, fail report
├── helpers.ts                   # UI ops (select project, brand config, chat) + waitForArticleArtifact
├── article-generation.spec.ts   # 4 tests, one per article type
└── README.md                    # this file
```

`playwright.config.ts` (repo root) defines the `electron` project
(`testMatch: /e2e\/electron\/.*\.spec\.ts/`) alongside the original
`chromium` project. The global `webServer` (dev:web on :3000) is skipped
automatically when only `--project=electron` is selected.
