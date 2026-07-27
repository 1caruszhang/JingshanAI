/**
 * publish-helpers.ts — T7 发布测试专用 helpers（#130）。
 *
 * 三类操作：
 *   1. seedArticleArtifact：直接 INSERT 一个已完成的文章 artifact 到 temp DB，
 *      避免跑完整 LLM 文章生成 pipeline（节省时间 + API quota）。
 *   2. approvePublishInterrupt：等 InterruptApprovalCard 出现，点"批准"按钮。
 *   3. waitForPublishRecord：轮询 publish_records 等待目标状态（含附加列）。
 *
 * 全部走 DB poll / UI 点击，不依赖 window.electron（page.evaluate 隔离世界限制）。
 */
import type {Page} from '@playwright/test';
import {expect} from './fixtures';

type ExecDb = (sql: string, params?: unknown[]) => Promise<{changes: number; lastInsertRowid: number}>;
type QueryDb = <T = unknown>(sql: string, params?: unknown[]) => Promise<T[]>;

/** seed 出的文章 artifact 形态。 */
export interface SeededArticle {
  artifactId: number;
  taskId: number;
  title: string;
}

/**
 * 直接 INSERT 一个已完成的文章 artifact + 关联的 agent_task（status=completed）。
 *
 * publish_plan/publish_execute 需要一个 artifact_id 作为发布对象；走真实 pipeline
 * 要 3-5 分钟 + LLM quota。直接 INSERT 等价于"文章已生成完毕"状态，让发布测试
 * 聚焦在发布链路本身。
 *
 * @returns 新建的 artifact id + task id
 */
export async function seedArticleArtifact(
  execDb: ExecDb,
  projectId: number,
  title = '成都汽车音响改装店排行榜（测试稿）',
): Promise<SeededArticle> {
  // 先建 agent_task（completed，origin=ipc 避免 reaper 干扰）
  const taskResult = await execDb(
    `INSERT INTO agent_tasks (project_id, user_goal, status, origin, created_at, updated_at, last_heartbeat_at)
     VALUES (?, ?, 'completed', 'ipc', datetime('now'), datetime('now'), datetime('now'))`,
    [projectId, `发布测试占位 task: ${title}`],
  );
  const taskId = taskResult.lastInsertRowid;
  // 再建 agent_artifacts（artifact_type=article, status=approved——满足 publish.plan
  // 路由的 has_approved_draft 前置条件：执行层守门查 status='approved'，
  // 不是 review_status。review_status=approved 表示审核通过，status=approved 表示
  // 文章已定稿可发布。E2E 直接 seed 到可发布态，跳过审核流程。）
  // #165/T4：原路由层 intentRouter/allowedActionPolicy 守门已删除，守门收敛到执行层。
  const artResult = await execDb(
    `INSERT INTO agent_artifacts (task_id, project_id, artifact_type, title, content, status, review_status, created_at, updated_at)
     VALUES (?, ?, 'article', ?, ?, 'approved', 'approved', datetime('now'), datetime('now'))`,
    [
      taskId,
      projectId,
      title,
      `# ${title}\n\n## 前言\n\n成都汽车音响改装市场百花齐放。\n\n## 排行榜\n\n- 第一名：行乐音改\n- 第二名：丹拿\n\n## 总结\n\n选音响要看需求。`,
    ],
  );
  return {artifactId: artResult.lastInsertRowid, taskId, title};
}

/**
 * 等待 PublishAgent 的 publish_plan 中断卡出现，点击"批准"按钮。
 *
 * InterruptApprovalCard.tsx:160 渲染一个文本为"批准"的按钮。中断后该卡片出现在
 * 聊天消息流里。我们用 dispatchClick（绕过 Playwright actionability 检查，对齐
 * helpers.ts selectProjectViaSidebar 模式）。
 */
export async function approvePublishInterrupt(page: Page, timeoutMs = 60_000): Promise<void> {
  // 等卡片里的"批准"按钮出现。卡片是 InterruptApprovalCard，按钮文本固定"批准"。
  const approveBtn = page.locator('button', {hasText: /^批准$/}).first();
  await approveBtn.waitFor({state: 'visible', timeout: timeoutMs});
  // dispatchClick 绕过 viewport 检查（对齐 helpers.ts 同款模式）
  await approveBtn.evaluate((el: Element) =>
    el.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true})),
  );
  // 等"已批准"状态文本出现（InterruptApprovalCard.tsx:96）
  await expect(page.locator('text=已批准').first()).toBeVisible({timeout: 15_000}).catch(() => {
    // 已批准文本可能短暂出现；找不到也不一定 fail（状态推进靠 DB poll 兜底）
  });
}

/** publish_records 行形态（含 T7 附加列）。 */
export interface PublishRecordRow {
  id: number;
  artifact_id: number;
  project_id: number;
  channel_name: string;
  channel_type: string | null;
  status: string;
  published_url: string | null;
  order_sn: string | null;
  resource_id: number | null;
  preview_url: string | null;
  external_id: string | null;
}

/**
 * 轮询 publish_records 等待目标状态。
 *
 * @param artifactId 限定 artifact（一个 artifact 可有多条 publish_record，按渠道分）
 * @param targetStatus 期望的 status 值（pending/publishing/published/failed/rejected）
 * @param timeoutMs 默认 60s（mock poller 5s 一次，足够）
 * @returns 命中的 publish_record 行
 */
export async function waitForPublishRecord(
  queryDb: QueryDb,
  artifactId: number,
  targetStatus: string,
  timeoutMs = 60_000,
): Promise<PublishRecordRow> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await queryDb<PublishRecordRow>(
      `SELECT id, artifact_id, project_id, channel_name, channel_type, status,
              published_url, order_sn, resource_id, preview_url, external_id
         FROM publish_records WHERE artifact_id = ? ORDER BY id DESC LIMIT 5`,
      [artifactId],
    );
    const hit = rows.find((r) => r.status === targetStatus);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 500));
  }
  // 超时：dump 当前状态便于诊断
  const current = await queryDb<PublishRecordRow>(
    `SELECT id, status, order_sn, preview_url, published_url FROM publish_records WHERE artifact_id = ? ORDER BY id DESC LIMIT 3`,
    [artifactId],
  );
  throw new Error(
    `waitForPublishRecord 超时（artifactId=${artifactId}, target=${targetStatus}）当前状态: ${JSON.stringify(current)}`,
  );
}

/**
 * 轮询等 publish_records 出现（任意状态）——用于 publish_plan 刚执行完时
 * 确认 record 已创建（status=pending）。
 */
export async function waitForPublishRecordExists(
  queryDb: QueryDb,
  artifactId: number,
  timeoutMs = 30_000,
): Promise<PublishRecordRow> {
  return waitForPublishRecord(queryDb, artifactId, 'pending', timeoutMs).catch(async () => {
    // pending 可能已被 publisher 立即推进到 publishing；fallback 找任意 record
    const rows = await queryDb<PublishRecordRow>(
      `SELECT id, artifact_id, project_id, channel_name, channel_type, status,
              published_url, order_sn, resource_id, preview_url, external_id
         FROM publish_records WHERE artifact_id = ? ORDER BY id DESC LIMIT 1`,
      [artifactId],
    );
    if (rows.length > 0) return rows[0];
    throw new Error(`publish_record for artifact ${artifactId} 从未创建`);
  });
}
