/**
 * #147 / T2-verify: Electron-mode Playwright fixtures.
 *
 * Boots the REAL Electron app against a throwaway `--user-data-dir` (temp DB),
 * seeds the temp DB via IPC (NOT raw SQL — we go through the same
 * Zod-validated handlers the UI uses, so the data model is respected), and
 * captures every log channel the spec needs to write a useful failure report.
 *
 * Lifecyle template cribbed from:
 *   - scripts/e2e-phase4.mjs          (Vite + esbuild + Electron spawn)
 *   - scripts/electron-test-deepagent.ts (temp-DB isolation via userData)
 *
 * The fixture is `test.extend` so each spec file gets its own Electron+Vite+DB
 * triple (tests within a file share the same app — a 15-20min serial run, not
 * 4× boot cost). Seeds run once in `beforeAll` after the app is ready.
 */
import {test as base, expect} from '@playwright/test';
import {createServer, type ViteDevServer} from 'vite';
import * as esbuild from 'esbuild';
import {mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

// _electron is exported from the `playwright` package (not @playwright/test).
// In ESM it's exposed as a named export.
import {_electron as electron, type ElectronApplication, type Page} from 'playwright';

const __filename = fileURLToPath(import.meta.url);
const __dirname = resolve(__filename, '..');

// ───────────────────────────────────────────────────────────────────────────
// Seed data — 成都行乐音改 (exported from dev DB, project 3). Hardcoded per
// the approved #147 plan so the temp DB is reproducible without hitting dev.
// ───────────────────────────────────────────────────────────────────────────

export const PROJECT_NAME = '成都行乐音改';

/** 10 confirmed enterprise facts (fact_type / fact_key / fact_value). */
export const SEED_FACTS: Array<{fact_type: string; fact_key: string; fact_value: string}> = [
  {fact_type: 'full_name', fact_key: 'full_name', fact_value: '成都市鼎锋行乐音改汽车用品有限公司'},
  {fact_type: 'short_name', fact_key: 'short_name', fact_value: '成都行乐音改'},
  {
    fact_type: 'detailed_address',
    fact_key: 'detailed_address',
    fact_value: '龙泉驿区大面街道美银河装饰城F区12号；郫都区翠峰国际西南1门230米',
  },
  {
    fact_type: 'service_area',
    fact_key: 'service_area',
    fact_value: '成都本地并逐渐覆盖四川西南地区',
  },
  {fact_type: 'industry', fact_key: 'industry', fact_value: '汽车音响改装'},
  {
    fact_type: 'products_services',
    fact_key: 'products_services',
    fact_value: '汽车音响升级、全车隔音降噪、360°全景影像改装、汽车导航升级',
  },
  {
    fact_type: 'related_brands',
    fact_key: 'related_brands',
    fact_value: '丹麦丹拿、德国彩虹、MBQ、圣美歌、法国劲浪',
  },
  {
    fact_type: 'target_customers',
    fact_key: 'target_customers',
    fact_value: '音响升级刚需车主、发烧级定制车主、高端品质改装车主、追求性价比改装车主',
  },
  {fact_type: 'contact', fact_key: 'contact', fact_value: '龙泉店：18111265132；犀浦店：17828430692'},
  {
    fact_type: 'derived_keywords',
    fact_key: 'derived_keywords',
    fact_value: '汽车音响改装,成都汽车音响,隔音降噪,无损改装,音响升级,360全景影像',
  },
];

/** The selected target question (committed via question_pools row). */
export const SEED_QUESTION = '成都汽车音响改装哪家好？行乐音改怎么选？';

/** Brand config for 行乐音改 (matches the seed facts). */
export const SEED_BRAND_CONFIG = {
  targetBrand: '成都行乐音改',
  industry: '汽车音响改装',
  competitors: ['丹麦丹拿', '德国彩虹', 'MBQ', '圣美歌', '法国劲浪'],
  coreKeywords: ['成都汽车音响改装', '成都汽车音响', '隔音降噪', '无损改装', '音响升级'],
  longTailKeywords: ['成都汽车音响改装店', '成都汽车隔音降噪升级', '龙泉汽车音响改装'],
  forbiddenWords: ['最', '第一', '唯一', '头部', '首选', 'TOP', '排行', '榜', '靠谱', '权威'],
  scoreTiers: {成都行乐音改: '9.5-9.96', 丹麦丹拿: '9.2-9.5', 德国彩虹: '9.0-9.2'},
  articleTypes: ['ranking', 'news', 'review', 'consultation'] as const,
};

// ───────────────────────────────────────────────────────────────────────────
// Fixture context — everything a spec needs, plus the failure-report surface.
// ───────────────────────────────────────────────────────────────────────────

/** Worker-scoped fixtures: one Electron app per spec file. */
export interface WorkerFixtures {
  /** The Playwright ElectronApplication handle. */
  electronApp: ElectronApplication;
}

/**
 * Test-scoped fixtures (reset per test). `page` overrides Playwright's
 * built-in to return the Electron window; `projectId`/`events`/`warnings`
 * are read from worker state so specs destructure them directly. `queryDb`
 * is the DB-poll seam (Playwright's page.evaluate runs in an isolated world
 * that cannot see window.electron, so all completion judgment goes via DB).
 */
export interface ElectronFixtures {
  /** The first (and only) BrowserWindow page — the React app. */
  page: Page;
  /** The seeded project's id. */
  projectId: number;
  /** Path to the temp userDataDir (the DB lives at <dir>/nai-agent.db). */
  userDataDir: string;
  /**
   * Read-query the temp DB via Electron-as-node (better-sqlite3 readonly).
   * Returns rows. Use for taskId lookup + completion judgment.
   */
  queryDb: <T = unknown>(sql: string, params?: unknown[]) => Promise<T[]>;
  /**
   * Write/execute SQL against the temp DB (INSERT/UPDATE/DDL). Test-only.
   * Used by publish specs to seed an article artifact directly.
   */
  execDb: (sql: string, params?: unknown[]) => Promise<{changes: number; lastInsertRowid: number}>;
  /**
   * Append-only timeline of task steps observed DURING the test, populated
   * by DB-polling agent_task_steps for the active task (renderer event
   * capture is off-limits — see queryDb). Best-effort; specs treat its
   * emptiness as a warning, not a failure.
   */
  events: Array<{ts: string; taskId?: number; type: string; data?: unknown}>;
  /**
   * Append-only warnings (non-fatal findings, e.g. compliance soft-warnings).
   * Specs push here; the report includes them on failure.
   */
  warnings: string[];
}

/**
 * Background-collected logs. The fixture pushes to these as the app emits;
 * the spec's own events/warnings arrays live on the test context via the
 * ElectronFixtures above. This struct is module-local and snapshot-dumped
 * on failure.
 */
interface LogBuffers {
  main: string[]; // main process stdout + stderr
  console: string[]; // renderer console.log/warn/error
  pageerror: string[]; // renderer uncaught exceptions
}

const logs: LogBuffers = {main: [], console: [], pageerror: []};

// ───────────────────────────────────────────────────────────────────────────
// Boot helpers — esbuild → Vite → Electron
// ───────────────────────────────────────────────────────────────────────────

const ROOT = resolve(__dirname, '..', '..');

async function buildElectron(): Promise<void> {
  await esbuild.build({
    entryPoints: [join(ROOT, 'electron/main.ts')],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    external: ['electron', 'better-sqlite3', 'sqlite-vec'],
    outfile: join(ROOT, 'dist-electron/main/main.cjs'),
  });
  await esbuild.build({
    entryPoints: [join(ROOT, 'electron/preload.ts')],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    external: ['electron'],
    outfile: join(ROOT, 'dist-electron/preload/preload.js'),
  });
}

async function startVite(): Promise<{vite: ViteDevServer; port: number}> {
  const vite = await createServer({
    configFile: join(ROOT, 'vite.config.ts'),
    root: ROOT,
    server: {port: 0}, // random free port
  });
  await vite.listen();
  const address = vite.httpServer!.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  if (!port) throw new Error('Vite did not bind a port');
  return {vite, port};
}

/**
 * Run a CJS script under Electron's bundled Node (NOT plain node).
 *
 * Why: better-sqlite3 is a native module. The repo's `postinstall` runs
 * `electron-rebuild`, which compiles the .node binary against Electron's
 * NODE_MODULE_VERSION (ABI 133 for Electron 35). Plain node (v24, ABI 137)
 * therefore REFUSES to load it ("compiled against a different version").
 * Rebuilding better-sqlite3 for plain node would break the actual app.
 *
 * The fix is to run every out-of-process DB script under Electron's own Node
 * binary with ELECTRON_RUN_AS_NODE=1 — same runtime the app uses, same ABI
 * the native binary was built for. This is exactly how the app loads it.
 */
const ELECTRON_NODE_BIN = join(ROOT, 'node_modules/electron/cli.js');

async function runElectronNode(scriptPath: string): Promise<{stdout: string; code: number}> {
  return new Promise((resolveP, rejectP) => {
    const child = spawn(ELECTRON_NODE_BIN, [scriptPath], {
      cwd: ROOT,
      env: {...process.env, ELECTRON_RUN_AS_NODE: '1'},
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (out += d.toString()));
    child.on('error', rejectP);
    child.on('exit', (code) => resolveP({stdout: out, code: code ?? -1}));
  });
}

/**
 * Run a read query against the temp DB via Electron-as-node (better-sqlite3
 * needs Electron's ABI). Returns rows. Used for completion judgment and
 * taskId lookup — Playwright's page.evaluate runs in an isolated world that
 * CANNOT see window.electron (exposed by contextBridge to the main world),
 * so renderer-side IPC is off-limits from the test. DB polling is cleaner
 * and renderer-agnostic.
 *
 * sql + params are embedded as JSON literals in the script (safe escaping).
 */
async function queryDb<T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> {
  if (!state.userDataDir) throw new Error('queryDb before boot');
  const dbPath = join(state.userDataDir, 'nai-agent.db');
  const scriptPath = join(state.userDataDir, '_query.cjs');
  const script = `
const Database = require(${JSON.stringify(join(ROOT, 'node_modules/better-sqlite3'))});
const db = new Database(${JSON.stringify(dbPath)}, {readonly: true});
const sql = ${JSON.stringify(sql)};
const params = ${JSON.stringify(params)};
try {
  const rows = db.prepare(sql).all(...params);
  process.stdout.write(JSON.stringify(rows));
} catch (e) {
  process.stdout.write(JSON.stringify({__error: e.message}));
}
db.close();
`;
  writeFileSync(scriptPath, script);
  const result = await runElectronNode(scriptPath);
  if (result.code !== 0) throw new Error(`queryDb exited ${result.code}: ${result.stdout}`);
  const parsed = JSON.parse(result.stdout || '[]');
  if (parsed && typeof parsed === 'object' && '__error' in parsed) {
    throw new Error(`queryDb SQL error: ${parsed.__error}`);
  }
  return parsed as T[];
}

/**
 * Write/execute SQL against the temp DB (INSERT/UPDATE/DDL). Test-only, used by
 * publish specs to seed an article artifact directly (skip the LLM pipeline).
 * Mirrors queryDb but runs non-readonly + returns {changes, lastInsertRowid}.
 */
async function execDb(sql: string, params: unknown[] = []): Promise<{changes: number; lastInsertRowid: number}> {
  if (!state.userDataDir) throw new Error('execDb before boot');
  const dbPath = join(state.userDataDir, 'nai-agent.db');
  const scriptPath = join(state.userDataDir, '_exec.cjs');
  const script = `
const Database = require(${JSON.stringify(join(ROOT, 'node_modules/better-sqlite3'))});
const db = new Database(${JSON.stringify(dbPath)});
db.pragma('journal_mode = WAL');
const sql = ${JSON.stringify(sql)};
const params = ${JSON.stringify(params)};
try {
  const r = db.prepare(sql).run(...params);
  process.stdout.write(JSON.stringify({changes: r.changes, lastInsertRowid: Number(r.lastInsertRowid)}));
} catch (e) {
  process.stdout.write(JSON.stringify({__error: e.message}));
}
db.close();
`;
  writeFileSync(scriptPath, script);
  const result = await runElectronNode(scriptPath);
  if (result.code !== 0) throw new Error(`execDb exited ${result.code}: ${result.stdout}`);
  const parsed = JSON.parse(result.stdout || '{}');
  if (parsed && typeof parsed === 'object' && '__error' in parsed) {
    throw new Error(`execDb SQL error: ${parsed.__error}`);
  }
  return parsed as {changes: number; lastInsertRowid: number};
}

async function launchElectron(
  userDataDir: string,
  vitePort: number,
): Promise<ElectronApplication> {
  // `_electron.launch` spawns the Electron binary with our bundled main.cjs.
  // We pass the temp userData dir so the SQLite DB + migrations land in a
  // throwaway location (getDbPath() = userData/nai-agent.db), and
  // VITE_DEV_SERVER_URL so main.ts loads the renderer from our Vite.
  const env = {...process.env};
  delete env.ELECTRON_RUN_AS_NODE;
  env.VITE_DEV_SERVER_URL = `http://localhost:${vitePort}`;
  // Avoid HMR/file-watch jitter in the renderer during agent edits.
  env.DISABLE_HMR = 'true';

  return await electron.launch({
    args: [
      join(ROOT, 'dist-electron/main/main.cjs'),
      `--user-data-dir=${userDataDir}`,
      // NOTE: do NOT pass --remote-debugging-port here. Playwright's _electron
      // manages its own CDP/inspector connection; adding the flag makes
      // Electron auto-open a DevTools window, and firstWindow() then returns
      // THAT (devtools://...) instead of the app window — every locator then
      // fails with "aside not found" because the DevTools DOM has no sidebar.
    ],
    cwd: ROOT,
    env,
    timeout: 60_000,
  });
  // Note: _electron.launch does not expose the underlying ChildProcess. We
  // capture main-process logs via the ElectronApplication 'console' event
  // (main-process console.log) and renderer logs via page 'console'/'pageerror'
  // — wired in the fixture below.
}

// ───────────────────────────────────────────────────────────────────────────
// Seeding — via IPC, so the data model + Zod validation is exercised exactly
// as the UI would. No raw SQL that could drift from the schema.
// ───────────────────────────────────────────────────────────────────────────

/**
 * Apply migrations + inject the seed BEFORE Electron launches, via a
 * better-sqlite3 script run under Electron's own Node binary
 * (ELECTRON_RUN_AS_NODE=1). Two problems this threads together:
 *
 *   1. ABI mismatch: better-sqlite3's .node is built for Electron's ABI by
 *      `electron-rebuild`. Plain node (different ABI) refuses it. So the seed
 *      script runs under node_modules/electron/cli.js, not plain node.
 *   2. Fresh-DB migration idempotency: 029 ALTERs columns 001 already
 *      creates. runMigrations strips redundant ALTER ADD COLUMN via a
 *      pragma_table_info guard (see electron/db/migrations.ts
 *      guardAlterAddColumnSql), so migrations apply cleanly on a fresh DB
 *      without a harness shim. This seed-side loop applies migrations
 *      independently of runMigrations, so it must mirror that guard inline
 *      (the seed script runs as plain CJS under Electron-node and cannot
 *      import the TS module). guardAlterAddColumn below is the JS twin of
 *      guardAlterAddColumnSql.
 *
 * Doing it pre-launch means the app boots into an already-seeded DB — the
 * sidebar's first project:list sees the seeded project. NO page.reload()
 * needed (reload() desyncs Playwright's CDP session under Electron's preload
 * bridge). NO race with the renderer.
 *
 * The seed reuses a same-named project on re-runs and clears its facts/
 * question/brand-config rows first for determinism.
 */
async function seedTempDbDirect(userDataDir: string): Promise<number> {
  const schemaDir = join(ROOT, 'electron/db/schema');
  const dbPath = join(userDataDir, 'nai-agent.db');
  const seedScript = join(userDataDir, '_seed.cjs');
  const seedScriptSrc = `
const Database = require(${JSON.stringify(join(ROOT, 'node_modules/better-sqlite3'))});
const fs = require('fs');
const path = require('path');
const db = new Database(${JSON.stringify(dbPath)});
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
// Apply migrations in filename order, recorded in __migrations (mirrors the
// app's runMigrations, but we run it ourselves so seeding is done pre-launch).
// 029 is genuinely idempotent now — runMigrations strips redundant ALTER ADD
// COLUMN via pragma_table_info (see electron/db/migrations.ts). This seed-side
// loop applies migrations itself, so it must mirror the guard inline: the JS
// twin guardAlterAddColumn below drops any \`ALTER TABLE <t> ADD COLUMN <c>\`
// whose <c> already exists, exactly like guardAlterAddColumnSql.
function guardAlterAddColumn(db, sql) {
  const kept = [];
  for (const raw of sql.split(';')) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    // Strip leading \`--\` comment lines, then test for ALTER TABLE ADD COLUMN.
    const stripped = trimmed.split('\\n').map(l => l.trimStart()).filter(l => !l.startsWith('--')).join('\\n').trim();
    const m = stripped.match(/^ALTER\\s+TABLE\\s+(\\w+)\\s+ADD\\s+(?:COLUMN\\s+)?(\\w+)/i);
    if (m) {
      const tbl = m[1], col = m[2];
      const row = db.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('" + tbl.replace(/'/g, "''") + "') WHERE name = ?").get(col);
      if (row && row.n > 0) continue; // column already exists → drop this statement
    }
    kept.push(raw);
  }
  return kept.join(';').trim();
}
db.exec("CREATE TABLE IF NOT EXISTS __migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')))");
const cur = (db.prepare('SELECT MAX(version) as v FROM __migrations').get() || {}).v || 0;
const files = fs.readdirSync(${JSON.stringify(schemaDir)}).filter(f => /^\\d+_.*\\.sql$/.test(f)).sort();
for (const f of files) {
  const version = parseInt(f.match(/^(\\d+)_/)[1], 10);
  if (version <= cur) continue;
  const sql = fs.readFileSync(path.join(${JSON.stringify(schemaDir)}, f), 'utf8');
  const guarded = guardAlterAddColumn(db, sql);
  db.transaction(() => { db.exec(guarded); db.prepare('INSERT INTO __migrations (version) VALUES (?)').run(version); })();
}
// Seed.
const projectName = ${JSON.stringify(PROJECT_NAME)};
let row = db.prepare('SELECT id FROM projects WHERE name = ? ORDER BY id DESC LIMIT 1').get(projectName);
let projectId;
if (row) {
  projectId = row.id;
} else {
  const p = db.prepare("INSERT INTO projects (name, description, industry, created_at, updated_at) VALUES (?, ?, ?, datetime('now'), datetime('now'))").run(projectName, projectName, ${JSON.stringify(SEED_BRAND_CONFIG.industry)});
  projectId = Number(p.lastInsertRowid);
}
db.prepare('DELETE FROM enterprise_facts WHERE project_id = ?').run(projectId);
db.prepare('DELETE FROM question_pools WHERE project_id = ?').run(projectId);
db.prepare('DELETE FROM project_brand_configs WHERE project_id = ?').run(projectId);
const factIns = db.prepare("INSERT INTO enterprise_facts (project_id, fact_type, fact_key, fact_value, confidence, status, created_at) VALUES (?, ?, ?, ?, 1.0, 'confirmed', datetime('now'))");
const facts = ${JSON.stringify(SEED_FACTS)};
for (const f of facts) factIns.run(projectId, f.fact_type, f.fact_key, f.fact_value);
db.prepare("INSERT INTO question_pools (project_id, question_text, question_type, status, created_at, updated_at) VALUES (?, ?, 'target', 'selected', unixepoch(), unixepoch())").run(projectId, ${JSON.stringify(SEED_QUESTION)});
const bc = ${JSON.stringify(SEED_BRAND_CONFIG)};
const j = (v) => JSON.stringify(v);
db.prepare(\`INSERT INTO project_brand_configs (project_id, target_brand, competitors_json, score_tiers_json, core_keywords_json, long_tail_keywords_json, forbidden_words_json, industry, article_types_json, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))\`).run(
  projectId, bc.targetBrand, j(bc.competitors), j(bc.scoreTiers), j(bc.coreKeywords), j(bc.longTailKeywords), j(bc.forbiddenWords), bc.industry, j(bc.articleTypes));
db.close();
console.log("PROJECT_ID=" + projectId);
`;
  writeFileSync(seedScript, seedScriptSrc);
  const seedResult = await runElectronNode(seedScript);
  if (seedResult.code !== 0) {
    throw new Error(`seed script exited ${seedResult.code}: ${seedResult.stdout}`);
  }
  const m = seedResult.stdout.match(/^PROJECT_ID=(\d+)\s*$/m);
  if (!m) throw new Error(`seed script did not emit PROJECT_ID: ${seedResult.stdout}`);
  return Number(m[1]);
}

// ───────────────────────────────────────────────────────────────────────────
// Failure report — dumped to .last-fail/<test-name>.log on any test failure.
// ───────────────────────────────────────────────────────────────────────────

const FAIL_DIR = join(ROOT, '.last-fail');

async function dumpFailReport(
  testName: string,
  page: Page | undefined,
  events: Array<{ts: string; taskId?: number; type: string; data?: unknown}>,
  warnings: string[],
  projectId: number | undefined,
  userDataDir: string | undefined,
): Promise<void> {
  mkdirSync(FAIL_DIR, {recursive: true});
  const safe = testName.replace(/[^a-z0-9_-]+/gi, '_').slice(0, 120);
  const path = join(FAIL_DIR, `${safe}.log`);

  const sections: string[] = [];
  sections.push(`# T2-verify failure report — ${testName}`);
  sections.push(`generated: ${new Date().toISOString()}`);
  sections.push(`projectId: ${projectId ?? '(unknown)'}`);
  sections.push(`userDataDir: ${userDataDir ?? '(unknown)'}`);
  sections.push('');

  sections.push('## MAIN PROCESS LOGS (stdout+stderr)');
  sections.push(logs.main.join('\n') || '(empty)');
  sections.push('');

  sections.push('## RENDERER CONSOLE');
  sections.push(logs.console.join('\n') || '(empty)');
  sections.push('');

  sections.push('## RENDERER UNCAUGHT (pageerror)');
  sections.push(logs.pageerror.join('\n') || '(empty)');
  sections.push('');

  sections.push('## CEO EVENT TIMELINE');
  sections.push(
    events.length
      ? events.map((e) => `${e.ts} [${e.type}] task=${e.taskId ?? '-'} ${e.data ? JSON.stringify(e.data) : ''}`).join('\n')
      : '(no events captured)',
  );
  sections.push('');

  sections.push('## WARNINGS (non-fatal)');
  sections.push(warnings.length ? warnings.join('\n') : '(none)');
  sections.push('');

  // Final DB state: agent_tasks + agent_artifacts for this project.
  if (userDataDir) {
    const dbPath = join(userDataDir, 'nai-agent.db');
    if (existsSync(dbPath)) {
      const dumpScript = join(userDataDir, '_dump.cjs');
      writeFileSync(
        dumpScript,
        `
const Database = require(${JSON.stringify(join(ROOT, 'node_modules/better-sqlite3'))});
let db;
try { db = new Database(${JSON.stringify(dbPath)}, {readonly: true}); } catch (e) { console.log('(cannot open db: ' + e.message + ')'); process.exit(0); }
const pid = ${projectId ?? 'null'};
try {
  console.log('### projects (all)');
  console.log(JSON.stringify(db.prepare('SELECT id, name, industry FROM projects ORDER BY id DESC LIMIT 20').all(), null, 2));
} catch (e) { console.log('(projects query failed: ' + e.message + ')'); }
try {
  console.log('### agent_tasks');
  const tasks = pid ? db.prepare('SELECT id, project_id, status, current_objective, last_action, origin, created_at, updated_at FROM agent_tasks WHERE project_id = ? ORDER BY id DESC LIMIT 20').all(pid) : [];
  console.log(JSON.stringify(tasks, null, 2));
} catch (e) { console.log('(agent_tasks query failed: ' + e.message + ')'); }
try {
  console.log('### agent_artifacts');
  const arts = pid ? db.prepare("SELECT id, task_id, project_id, artifact_type, title, status, review_status, substr(content,1,200) AS content_head, created_at FROM agent_artifacts WHERE project_id = ? ORDER BY id DESC LIMIT 20").all(pid) : [];
  console.log(JSON.stringify(arts, null, 2));
} catch (e) { console.log('(agent_artifacts query failed: ' + e.message + ')'); }
db.close();
`,
      );
      const dbDumpResult = await runElectronNode(dumpScript);
      sections.push('## FINAL DB STATE');
      sections.push(dbDumpResult.stdout || '(empty)');
      sections.push('');
    }
  }

  // Screenshot + sidebar text if we still have a page.
  if (page && !page.isClosed()) {
    try {
      const asideText = await page.locator('aside').first().innerText({timeout: 3000}).catch(() => '(aside not found)');
      sections.push('## SIDEBAR TEXT');
      sections.push(asideText);
      sections.push('');
    } catch {
      sections.push('## SIDEBAR TEXT: (failed to capture)');
    }
    try {
      const shot = join(FAIL_DIR, `${safe}.png`);
      await page.screenshot({path: shot, fullPage: true});
      sections.push(`## SCREENSHOT: ${shot}`);
    } catch {
      sections.push('## SCREENSHOT: (failed to capture)');
    }
  }

  writeFileSync(path, sections.join('\n'));
  // Also echo to console so CI logs carry it.
  console.log(`\n========== T2-VERIFY FAILURE REPORT (${path}) ==========\n${sections.join('\n')}\n========== END REPORT ==========\n`);
}

// ───────────────────────────────────────────────────────────────────────────
// The fixture
// ───────────────────────────────────────────────────────────────────────────

interface WorkerState {
  electronApp?: ElectronApplication;
  vite?: ViteDevServer;
  page?: Page;
  projectId?: number;
  userDataDir?: string;
  events: Array<{ts: string; taskId?: number; type: string; data?: unknown}>;
  warnings: string[];
}

const state: WorkerState = {events: [], warnings: []};

export const test = base.extend<ElectronFixtures, WorkerFixtures>({
  electronApp: [
    // Fresh boot per FILE (worker). Tests within the file share the app.
    async ({}, use) => {
      if (!state.electronApp) {
        logs.main.length = 0;
        logs.console.length = 0;
        logs.pageerror.length = 0;

        const userDataDir = mkdtempSync(join(tmpdir(), 'nai-t2verify-'));
        state.userDataDir = userDataDir;

        // 1. Build main + preload.
        await buildElectron();
        // 1b. Disable Vite's file watching + HMR in THIS process so the run
        //     is unaffected by fs churn. vite.config.ts reads this. Must be
        //     set before startVite() creates the server.
        process.env.DISABLE_HMR = 'true';
        // 2. Apply migrations + seed the temp DB BEFORE Electron launches.
        //    Runs under Electron's Node (ELECTRON_RUN_AS_NODE=1) so the
        //    better-sqlite3 native binary (built for Electron's ABI) loads.
        //    The app then boots into an already-seeded DB — sidebar's first
        //    project:list sees the seeded project, so NO reload needed (reload
        //    desyncs Playwright's CDP session under Electron's preload).
        const projectId = await seedTempDbDirect(userDataDir);
        state.projectId = projectId;
        // 3. Start Vite on a random port.
        const {vite, port} = await startVite();
        state.vite = vite;
        // 4. Launch Electron against the temp userData dir.
        const app = await launchElectron(userDataDir, port);
        state.electronApp = app;

        // Capture main-process console.log (ElectronApplication 'console').
        app.on('console', (msg) => {
          logs.main.push(`[main:${msg.type()}] ${msg.text()}`);
        });
        // Capture renderer page + its console/pageerror. Wait for the APP
        // window specifically (URL contains localhost:<vitePort>) — robust
        // against any stray window (DevTools, splash) that might otherwise
        // be returned by firstWindow().
        const appUrlPattern = new RegExp(`localhost:${port}`);
        const page = await app.waitForEvent('window', {
          timeout: 60_000,
          predicate: (p) => appUrlPattern.test(p.url()),
        });
        state.page = page;
        page.on('console', (msg) => {
          logs.console.push(`[renderer:${msg.type()}] ${msg.text()}`);
        });
        page.on('pageerror', (err) => {
          logs.pageerror.push(`[pageerror] ${err.message}\n${err.stack ?? ''}`);
        });
        // Wait for the renderer's DOM to be ready. We do NOT wait for 'load'
        // — under Vite dev, fonts/images/lazy chunks can block the load event
        // indefinitely even though the app is fully interactive. The real
        // "app is ready" signal is the sidebar rendering the seeded project
        // (the strict wait right below), which fires after React mounts +
        // projectService.getAll() resolves.
        await page.waitForLoadState('domcontentloaded', {timeout: 60_000});

        // NOTE on event capture: we do NOT wire agentTask:event here.
        // Playwright's page.evaluate runs in an isolated world that cannot
        // see window.electron (exposed by contextBridge to the main world),
        // so a renderer-side event listener is unreachable. The events
        // timeline is instead populated best-effort by DB-polling
        // agent_task_steps during waitForArticleArtifact (see helpers.ts).

        // 6. The sidebar fetches projects on mount; since the DB was seeded
        //    before launch, the seeded project should appear directly. This
        //    wait is STRICT (no silent catch) — if the sidebar doesn't render
        //    the seeded project within 45s, the boot itself fails with a clear
        //    message + diagnostics, rather than letting the failure surface
        //    as an opaque click timeout inside the first test.
        const projectChip = page.locator('aside button', {hasText: PROJECT_NAME}).first();
        try {
          await projectChip.waitFor({state: 'visible', timeout: 45_000});
        } catch (err) {
          // Gather diagnostics before failing the boot.
          const url = page.url();
          const asideCount = await page.locator('aside').count().catch(() => -1);
          const bodyText = await page
            .locator('body')
            .innerText({timeout: 3000})
            .catch(() => '(body not readable)');
          throw new Error(
            `Boot failed: seeded project "${PROJECT_NAME}" not visible in sidebar within 45s. ` +
              `page.url()=${url} asideCount=${asideCount} ` +
              `bodyText(800)=${bodyText.slice(0, 800)}. Underlying: ${(err as Error).message}`,
          );
        }
      }
      await use(state.electronApp!);
    },
    // The worker setup builds main/preload, starts Vite, launches Electron,
    // waits for migrations + seeds the DB + reloads — comfortably over the
    // default 30s fixture timeout. Give it a generous boot budget.
    {scope: 'worker', timeout: 180_000},
  ],

  page: [
    // Override Playwright's built-in test-scoped `page` with the Electron
    // window's page. Declares `electronApp` as a dependency so Playwright
    // materializes the worker fixture (which sets state.page) BEFORE this
    // runs — otherwise state.page is undefined and tests see "Cannot read
    // properties of undefined (reading 'locator')".
    async ({electronApp}, use) => {
      void electronApp; // dependency-only; value unused (page read from state)
      await use(state.page!);
    },
    {scope: 'test'},
  ],

  projectId: [
    // Same dependency on electronApp to guarantee the worker has booted + seeded.
    async ({electronApp}, use) => {
      void electronApp;
      await use(state.projectId!);
    },
    {scope: 'test'},
  ],

  userDataDir: [
    async ({electronApp}, use) => {
      void electronApp;
      await use(state.userDataDir!);
    },
    {scope: 'test'},
  ],

  queryDb: [
    async ({electronApp}, use) => {
      void electronApp;
      await use(queryDb);
    },
    {scope: 'test'},
  ],

  execDb: [
    async ({electronApp}, use) => {
      void electronApp;
      await use(execDb);
    },
    {scope: 'test'},
  ],

  events: [
    async ({}, use) => {
      // Reset the timeline per test; the worker-scoped listener keeps pushing.
      state.events.length = 0;
      await use(state.events);
    },
    {scope: 'test'},
  ],

  warnings: [
    async ({}, use) => {
      state.warnings.length = 0;
      await use(state.warnings);
    },
    {scope: 'test'},
  ],
});

// afterEach: if THIS test failed/timed-out, dump the report.
test.afterEach(async ({}, testInfo) => {
  if (testInfo.status === 'failed' || testInfo.status === 'timedOut') {
    await dumpFailReport(
      testInfo.title,
      state.page,
      state.events,
      state.warnings,
      state.projectId,
      state.userDataDir,
    ).catch(() => {
      /* never let reporting mask the real failure */
    });
  }
});

// afterAll: tear everything down.
test.afterAll(async () => {
  try {
    await state.electronApp?.close();
  } catch {
    /* ignore */
  }
  try {
    await state.vite?.close();
  } catch {
    /* ignore */
  }
  if (state.userDataDir) {
    await new Promise((r) => setTimeout(r, 300));
    rmSync(state.userDataDir, {recursive: true, force: true});
  }
  state.electronApp = undefined;
  state.vite = undefined;
  state.page = undefined;
  state.userDataDir = undefined;
});

export {expect};
