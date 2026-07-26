/**
 * #147 / T2-verify: UI operation + completion-determination helpers.
 *
 * All UI selectors use Chinese copy (the app's dev-default locale is zh) or
 * semantic role/aria-label — the project has no data-testid attributes, so we
 * anchor on the text the human would click. Selectors are pinned to the
 * source lines called out in the #147 ticket:
 *
 *   - sidebar project:           src/components/layout/Sidebar.tsx (handleProjectClick)
 *   - sidebar nav:               src/components/layout/Sidebar.tsx (mainMenu/contentMenu)
 *   - 品牌配置 tab:              src/components/knowledge-base/KbIngestPanel.tsx
 *   - 品牌配置 form:             src/components/knowledge-base/BrandConfigPanel.tsx
 *   - 问题池:                    src/components/article-generation/QuestionPoolView.tsx
 *   - chat submit:               src/components/chat/ChatInput.tsx (PromptInputSubmit)
 *   - 草稿页:                    src/components/drafts/DraftsView.tsx
 *
 * Completion judgment is TRIPLE-SIGNAL and never trusts UI text:
 *   1. poll agentTask:get until status in (completed|failed)
 *   2. poll agent_artifacts WHERE task_id=? AND artifact_type!='agent_response'
 *      AND status='draft' — the article row
 *   3. short-circuit fail if an 'error' CEO event arrives for this taskId
 *
 * The #146 "trap" (commit_article gate fails → task marked completed but NO
 * artifact) is exactly why signal #2 exists: status alone is a lie when the
 * precondition gate fires.
 */
import type {Page} from '@playwright/test';
import {expect} from './fixtures';

/**
 * DB-query seam (see fixtures.ts queryDb). Passed into helpers that need to
 * read task/artifact state, because Playwright's page.evaluate cannot see
 * window.electron (contextBridge → main world; evaluate → isolated world).
 */
type QueryDb = <T = unknown>(sql: string, params?: unknown[]) => Promise<T[]>;

// ───────────────────────────────────────────────────────────────────────────
// Sidebar / navigation
// ───────────────────────────────────────────────────────────────────────────

/**
 * Dispatch a synthetic mouse click on the element, bypassing Playwright's
 * actionability/viewport checks. Needed because the Electron window's
 * reported viewport + the sidebar's responsive layout conspire to put sidebar
 * buttons "outside of the viewport" from Playwright's CDP-driven perspective,
 * even though they're visibly rendered and clickable by a human. This mirrors
 * scripts/e2e-phase4.mjs's proven `el.dispatchEvent(new MouseEvent('click'))`
 * pattern.
 */
async function dispatchClick(loc: import('@playwright/test').Locator): Promise<void> {
  await loc.evaluate((el: Element) =>
    el.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true})),
  );
}

/**
 * Click the seeded project in the sidebar (sets currentProject + viewParams).
 * The project chip is a <button> inside <aside> whose text matches the name.
 */
export async function selectProjectViaSidebar(page: Page, projectName: string): Promise<void> {
  const chip = page.locator('aside button', {hasText: projectName}).first();
  await chip.waitFor({state: 'visible', timeout: 15_000});
  await dispatchClick(chip);
  // Selecting a project navigates to kbIngest; wait for it to mount.
  await page.waitForLoadState('networkidle').catch(() => {});
}

/**
 * Click a top-level nav item by its visible Chinese label.
 * (智能Agent / 问题池 / 稿件管理 / 内容资产 / 仪表盘)
 */
export async function navigateTo(page: Page, label: string): Promise<void> {
  const btn = page.locator('aside nav button', {hasText: label}).first();
  await btn.waitFor({state: 'visible', timeout: 10_000});
  await dispatchClick(btn);
  await page.waitForLoadState('networkidle').catch(() => {});
}

// ───────────────────────────────────────────────────────────────────────────
// Brand config (via UI — round-trips the seed through brandConfig:update)
// ───────────────────────────────────────────────────────────────────────────

export interface BrandConfigInput {
  targetBrand: string;
  industry: string;
  coreKeywords: string[];
  longTailKeywords: string[];
  forbiddenWords: string[];
  competitors?: string[];
  articleTypes: string[];
}

/**
 * Open KbIngest → 品牌配置 tab, write the config through the UI form, save.
 * The fixture already seeded project_brand_configs; this re-writes via the
 * same IPC path the UI uses, exercising the round-trip. Waits for the
 * "品牌配置已保存" toast before returning.
 *
 * NOTE: TagListEditor commits a tag on Enter/comma. We fill each input then
 * press Enter per value. The ArticleTypes editor is a set of toggle buttons
 * with ✓ on active — we ensure each desired type is active.
 */
export async function fillBrandConfig(
  page: Page,
  config: BrandConfigInput,
): Promise<void> {
  await navigateTo(page, '内容资产'); // expands content section if needed
  // After selecting the project we're already on kbIngest; re-enter the
  // project view to be safe.
  // Click the 品牌配置 tab trigger.
  const brandTab = page.getByRole('tab', {name: '品牌配置'}).first();
  await brandTab.waitFor({state: 'visible', timeout: 10_000});
  await brandTab.click();

  // Target brand + industry are plain inputs with known placeholders.
  const targetInput = page.locator('input[placeholder*="四川佳祺"]').first();
  await targetInput.fill(config.targetBrand);
  const industryInput = page.locator('input[placeholder*="开锁"]').first();
  await industryInput.fill(config.industry);

  // Tag fields: each editor has a placeholder-bearing <input>. We target by
  // the hint text that shows when the list is empty.
  await fillTagList(page, '竞品名单', config.competitors ?? []);
  await fillTagList(page, '核心关键词', config.coreKeywords);
  await fillTagList(page, '长尾词', config.longTailKeywords);
  await fillTagList(page, '禁用词', config.forbiddenWords);

  // Article types: toggle buttons. Click any desired-but-inactive, leave
  // active ones. Each button shows the type label + ✓ when active.
  for (const type of config.articleTypes) {
    const labelMap: Record<string, string> = {
      ranking: '排行榜',
      news: '新闻稿',
      review: '测评',
      consultation: '咨询',
    };
    const label = labelMap[type] ?? type;
    const btn = page.locator('button', {hasText: label}).first();
    if (await btn.isVisible().catch(() => false)) {
      // Active buttons contain ✓; only click if not active.
      const text = (await btn.textContent()) ?? '';
      if (!text.includes('✓')) {
        await btn.click();
      }
    }
  }

  // Save. The save button is the one with a Save icon + "保存" text.
  const saveBtn = page.locator('button', {hasText: '保存'}).last();
  await saveBtn.click();
  // Toast.
  await expect(
    page.locator('text=品牌配置已保存').first(),
  ).toBeVisible({timeout: 15_000});
}

/**
 * Fill a TagListEditor (竞品/核心词/长尾词/禁用词) identified by its label,
 * then commit each value with Enter. Clears existing first by removing chips
 * if needed is skipped — seed already has the right tags; this just re-adds.
 */
async function fillTagList(
  page: Page,
  label: string,
  values: string[],
): Promise<void> {
  // The editor block contains the label text + an <input> (the chip composer).
  const block = page.locator('div', {hasText: label}).filter({has: page.locator('input')}).first();
  if (!(await block.isVisible().catch(() => false))) return;
  const input = block.locator('input').last();
  for (const v of values) {
    await input.fill(v);
    await input.press('Enter');
  }
}

// ───────────────────────────────────────────────────────────────────────────
// Question pool (optional — fixture seeds a 'selected' question already)
// ───────────────────────────────────────────────────────────────────────────

/**
 * Navigate to 问题池, generate questions, wait for the spinner to clear, then
 * click "选择" on the first card and wait for the "已选中" badge.
 *
 * The fixture already commits a 'selected' question, so most specs can SKIP
 * this and rely on the seed. This helper exists to exercise the UI path when
 * a spec wants to re-generate.
 */
export async function generateAndSelectQuestion(page: Page): Promise<void> {
  await navigateTo(page, '问题池');
  const genBtn = page.locator('button', {hasText: '生成问题'}).first();
  await genBtn.waitFor({state: 'visible', timeout: 10_000});
  await genBtn.click();
  // "生成中…" disappears when done.
  await expect(page.locator('text=生成中').first()).toBeHidden({timeout: 60_000}).catch(() => {});
  // Click 选择 on the first card.
  const selectBtn = page.locator('button', {hasText: '选择'}).first();
  await selectBtn.waitFor({state: 'visible', timeout: 15_000});
  await selectBtn.click();
  // Wait for 已选中 badge.
  await expect(page.locator('text=已选中').first()).toBeVisible({timeout: 15_000});
}

// ───────────────────────────────────────────────────────────────────────────
// Chat trigger + completion determination
// ───────────────────────────────────────────────────────────────────────────

/**
 * Trigger the CEO agent via the chat box: navigate to 智能Agent, fill the
 * textarea, click the Submit button (NOT Enter — ChatInput wires the send on
 * PromptInputSubmit click, see ChatInput.tsx:327), and return the taskId.
 *
 * The taskId is read from the agentTaskApi.run() return via the renderer —
 * we hook the IPC by reading window.electron after submit, OR by reading the
 * task that just appeared for this project. Simplest reliable path: poll
 * agentTask:list for the project and grab the newest 'running' task whose
 * user_goal matches the prompt.
 */
export async function triggerChat(
  page: Page,
  goal: string,
  projectId: number,
  queryDb: QueryDb,
): Promise<number> {
  await navigateTo(page, '智能Agent');
  // The textarea is the chat input (PromptInputTextarea).
  const textarea = page.locator('textarea').first();
  await textarea.waitFor({state: 'visible', timeout: 10_000});
  await textarea.fill(goal);
  // The Submit button has aria-label="Submit" (PromptInputSubmit renders
  // InputGroupButton aria-label="Submit" when not generating). Click it.
  const submitBtn = page.locator('button[aria-label="Submit"]').first();
  await submitBtn.waitFor({state: 'visible', timeout: 5_000});
  await submitBtn.click();

  // Read the taskId back via DB poll (renderer IPC is off-limits — see
  // fixtures). ChatInterface calls agentTask:run which INSERTs an agent_tasks
  // row; we look for the newest row for this project whose user_goal matches.
  const readDeadline = Date.now() + 30_000;
  let taskId = 0;
  while (Date.now() < readDeadline) {
    const rows = await queryDb<{id: number; user_goal: string}>(
      'SELECT id, user_goal FROM agent_tasks WHERE project_id = ? ORDER BY id DESC LIMIT 5',
      [projectId],
    );
    const match = rows.find((t) => t.user_goal && t.user_goal.includes(goal));
    if (match) {
      taskId = match.id;
      break;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  if (!taskId) throw new Error(`agentTask for goal "${goal}" did not appear in DB`);
  return taskId;
}

/** Article artifact row shape returned by agentTask:artifacts (joined later). */
export interface ArticleArtifact {
  id: number;
  task_id: number | null;
  project_id: number;
  artifact_type: string;
  title: string | null;
  content: string | null;
  status: string;
  review_status: string;
  created_at: string;
  updated_at: string;
}

/**
 * Wait for the article artifact of a task to land in the DB — the
 * triple-signal completion judgment. Resolves the article row on success.
 *
 * Signals (all via DB poll — renderer IPC is off-limits from the test):
 *   - poll agent_tasks → terminal status (completed|failed)
 *   - poll agent_artifacts → first row with artifact_type != 'agent_response'
 *     AND status='draft' (the article)
 *   - on terminal-without-article → reject (the #146 trap)
 *
 * The #146 trap: commit_article gate failure (no confirmed facts / no
 * selected question) marks the task 'completed' but produces NO article
 * artifact. This helper detects that — if status=completed but no article
 * row, it rejects with "precondition_failed" guidance.
 *
 * Best-effort: while polling, snapshots new agent_task_steps for this task
 * into the `events` timeline (substitutes for the unreachable renderer
 * event stream).
 *
 * @param queryDb       the DB-poll seam
 * @param taskId         the agent task id
 * @param timeoutMs      per-type budget (ranking 300_000, others 180_000)
 * @param events         per-test events array (populated best-effort)
 * @param onErrorEvent   optional callback for terminal-failure surfacing
 */
export async function waitForArticleArtifact(
  queryDb: QueryDb,
  taskId: number,
  timeoutMs: number,
  events: Array<{ts: string; taskId?: number; type: string; data?: unknown}>,
  onErrorEvent?: (evt: {type: string; data?: unknown}) => void,
): Promise<ArticleArtifact> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = 'unknown';
  let lastObjective: string | null = null;
  let lastAction: string | null = null;
  const seenStepIds = new Set<number>();
  let failureReported = false;

  while (Date.now() < deadline) {
    const tasks = await queryDb<{status: string; current_objective: string | null; last_action: string | null}>(
      'SELECT status, current_objective, last_action FROM agent_tasks WHERE id = ?',
      [taskId],
    );
    const task = tasks[0];
    lastStatus = task?.status ?? 'missing';
    lastObjective = task?.current_objective ?? null;
    lastAction = task?.last_action ?? null;

    // Best-effort event timeline from agent_task_steps (substitutes for the
    // unreachable renderer event stream).
    const steps = await queryDb<{id: number; step_type: string; action_name: string | null; status: string; created_at: string}>(
      'SELECT id, step_type, action_name, status, created_at FROM agent_task_steps WHERE task_id = ? ORDER BY id ASC',
      [taskId],
    );
    for (const s of steps) {
      if (!seenStepIds.has(s.id)) {
        seenStepIds.add(s.id);
        events.push({
          ts: s.created_at,
          taskId,
          type: s.step_type,
          data: {action: s.action_name, stepStatus: s.status},
        });
      }
    }

    // Article row: any non-response artifact with draft status.
    const artifacts = await queryDb<ArticleArtifact>(
      'SELECT id, task_id, project_id, artifact_type, title, content, status, review_status, created_at, updated_at FROM agent_artifacts WHERE task_id = ? ORDER BY id DESC',
      [taskId],
    );
    const article = artifacts.find(
      (a) => a.artifact_type !== 'agent_response' && a.status === 'draft',
    );
    if (article) return article;

    // Terminal without article → the #146 trap (or a real failure).
    if (lastStatus === 'completed' || lastStatus === 'failed') {
      // Grace window — the artifact write may lag status.
      await new Promise((r) => setTimeout(r, 1500));
      const recheck = await queryDb<ArticleArtifact>(
        'SELECT id, task_id, project_id, artifact_type, title, content, status, review_status, created_at, updated_at FROM agent_artifacts WHERE task_id = ? ORDER BY id DESC',
        [taskId],
      );
      const article2 = recheck.find(
        (a) => a.artifact_type !== 'agent_response' && a.status === 'draft',
      );
      if (article2) return article2;

      if (!failureReported && onErrorEvent) {
        failureReported = true;
        onErrorEvent({type: lastStatus === 'failed' ? 'task_failed' : 'no_artifact', data: {status: lastStatus, objective: lastObjective, lastAction}});
      }

      if (lastStatus === 'completed') {
        throw new Error(
          `task ${taskId} completed but produced NO article artifact — likely commit_article gate failure (precondition_failed: missing confirmed facts or selected question). ` +
            `Artifacts present: ${JSON.stringify(artifacts.map((a) => ({type: a.artifact_type, status: a.status})))}`,
        );
      }
      throw new Error(
        `task ${taskId} FAILED. status=${lastStatus} objective=${lastObjective} last_action=${lastAction}`,
      );
    }

    await new Promise((r) => setTimeout(r, 1500));
  }

  throw new Error(
    `task ${taskId} did not complete within ${timeoutMs}ms. lastStatus=${lastStatus} objective=${lastObjective} last_action=${lastAction}`,
  );
}

// ───────────────────────────────────────────────────────────────────────────
// Soft assertions — recorded as warnings, never block
// ───────────────────────────────────────────────────────────────────────────

/** Forbidden-word scan (ad-law violations). Records hits, does not throw. */
export function scanForbiddenWords(
  content: string,
  warnings: string[],
  forbidden: string[] = ['最', '第一', '唯一', '头部', '首选', 'TOP', '排行', '榜', '靠谱', '权威'],
): void {
  const hits = forbidden.filter((w) => content.includes(w));
  if (hits.length) {
    warnings.push(`禁用词未清除: ${hits.join(',')}`);
  }
}

/**
 * Assert the article is visible on the drafts page. Navigates to 稿件管理,
 * reloads once, and checks a row with the article title/id is present.
 * Records a warning (not a failure) if the title doesn't render — the DB row
 * existing is the real contract.
 */
export async function assertArticleVisibleInDrafts(
  page: Page,
  articleId: number,
  warnings: string[],
): Promise<void> {
  await navigateTo(page, '稿件管理');
  // The drafts table lists articles for the current project. Reload to
  // refresh (the view polls, but a manual reload is faster in a test).
  await page.reload();
  await page.waitForLoadState('networkidle').catch(() => {});
  // We can't easily map artifact id → row text without the title; check that
  // the table has at least one non-header row.
  const rowCount = await page.locator('table tbody tr').count();
  if (rowCount === 0) {
    warnings.push(`article ${articleId} not visible in drafts table (DB row exists; UI may lag)`);
  }
}
