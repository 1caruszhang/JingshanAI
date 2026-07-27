/**
 * publish-mock-integration.spec.ts — T7 Layer 1: mock 全链路集成测试（#130）。
 *
 * 验证 UI → CEO agent → publish_plan interrupt → HITL 批准 → executePublish
 * → mock publisher → DB 落库 → mock poller → published 全链路接线。
 *
 * 关键：不触网、不花钱。通过 E2E_MOCK_PUBLISHER=1 环境变量在 app 启动时注入
 * mock publisher（main.ts 的 e2e 守卫块）。mock publisher 走 pending→publishing
 * 写假 order_sn；mock poller 5s 一次扫 publishing → 立即转 published。
 *
 * 运行：
 *   npm run test:e2e:publish-mock
 *   # 或：E2E_MOCK_PUBLISHER=1 NODE_ENV=e2e npx playwright test --project=electron publish-mock-integration
 *
 * 前置：.env 有 DEEPSEEK / ARK LLM key（CEO 路由要用）。无超级媒介 / OSS 凭据也行
 * （mock 不触外部）。若无 LLM key，CEO 无法路由 publish-agent，测试会超时。
 *
 * 注意：本 spec 故意不调 helpers.ts 的 fillBrandConfig / triggerChat —— 那些依赖
 * 旧版侧栏文案（'内容资产' / '智能Agent'），而当前 IA 重构把它们改成了
 * '内容生产' / '小鲸助手'，helpers 还没跟齐。发布路径不需要 brandConfig
 * （publisher 从 DB 读 project.industry，seed 已注入），所以这里自包含驱动。
 */
import {test, expect} from './fixtures';
import {selectProjectViaSidebar} from './helpers';
import {
  seedArticleArtifact,
  approvePublishInterrupt,
  waitForPublishRecord,
  waitForPublishRecordExists,
} from './publish-helpers';
import {PROJECT_NAME} from './fixtures';

// 守卫：必须有 E2E_MOCK_PUBLISHER=1，否则会触发真实付费订单
test.beforeAll(() => {
  if (process.env.E2E_MOCK_PUBLISHER !== '1') {
    console.warn(
      '[publish-mock] 警告：未设置 E2E_MOCK_PUBLISHER=1，app 将走真实 publisher ' +
        '（可能触发付费订单）。若要跑真实全链路，改用 publish-chaojimeijie-full.spec.ts',
    );
  }
});

/**
 * 打开聊天视图（小鲸助手）并填入消息、点 Submit，返回新 agent_task 的 id。
 *
 * 当前侧栏文案是「小鲸助手」（i18n.ts: aiAgent: '小鲸助手'）。如果未来又改回
 * 「智能Agent」，这里走兼容回退。
 */
async function openChatAndSend(
  page: import('@playwright/test').Page,
  message: string,
  projectId: number,
  queryDb: <T = unknown>(sql: string, params?: unknown[]) => Promise<T[]>,
): Promise<number> {
  // 点侧栏聊天入口（容错两种文案）
  for (const label of ['小鲸助手', '智能Agent']) {
    const btn = page.locator('aside button, aside nav button', {hasText: label}).first();
    if (await btn.isVisible().catch(() => false)) {
      await btn.evaluate((el: Element) =>
        el.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true})),
      );
      break;
    }
  }
  // 等聊天输入框出现
  const textarea = page.locator('textarea').first();
  await textarea.waitFor({state: 'visible', timeout: 15_000});
  await textarea.fill(message);
  // Submit 按钮：aria-label="Submit"（ChatInput.tsx:327 PromptInputSubmit）
  const submitBtn = page.locator('button[aria-label="Submit"]').first();
  await submitBtn.waitFor({state: 'visible', timeout: 5_000});
  await submitBtn.click();

  // 读 taskId：轮询 agent_tasks 找 user_goal 含 message 的最新行
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const rows = await queryDb<{id: number; user_goal: string}>(
      'SELECT id, user_goal FROM agent_tasks WHERE project_id = ? ORDER BY id DESC LIMIT 5',
      [projectId],
    );
    const hit = rows.find((r) => r.user_goal && r.user_goal.includes(message));
    if (hit) return hit.id;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`agent_task for "${message}" 未在 30s 内出现`);
}

test.describe('T7 publish — mock 全链路（#130）', () => {
  test('聊天框驱动 publish-agent + HITL 批准 → mock publisher → published', async ({
    page,
    projectId,
    queryDb,
    execDb,
  }) => {
    test.setTimeout(180_000); // CEO 路由 + LLM 判断 + mock poller 5s 周期

    // 0. 选项目（seed 已注入 brandConfig.industry，publisher 从 DB 读，无需 UI 填）
    await selectProjectViaSidebar(page, PROJECT_NAME);

    // 1. seed 一个已完成的文章 artifact（避免跑完整 LLM 文章 pipeline）
    const {artifactId, title} = await seedArticleArtifact(execDb, projectId);

    // 2. 聊天框触发发布意图 → CEO 自主路由 publish-agent → publish_plan interrupt
    //    #165/T4：原 intent_router 关键词路由已删除，CEO 通过 deepagents 原生
    //    task 工具 + 子 agent description 自主调度。「准备发布」自然语言 +
    //    显式 artifactId + channelType=chaojimeijie，让 CEO 透传给 publish-agent
    //    的 publish_plan 工具调用（publish_plan schema 要 artifactId + channels）。
    await openChatAndSend(
      page,
      `准备发布：把文章 artifact_id=${artifactId}（${title}）发布到超级媒介渠道（channelType=chaojimeijie, platform=chaojimeijie）`,
      projectId,
      queryDb,
    );

    // 3. 等 InterruptApprovalCard 出现 → 点"批准"
    //    publish_plan 有 interruptOn:{publish_plan:true}（HITL），批准后执行
    //    publish_execute → executePublish → mock publisher.publish()
    await approvePublishInterrupt(page, 90_000);

    // 4. 等 publish_record 出现 + 转 publishing（mock publisher 立即推进）
    const publishingRecord = await waitForPublishRecord(queryDb, artifactId, 'publishing', 90_000);
    expect(publishingRecord.channel_type).toBe('chaojimeijie');
    expect(publishingRecord.order_sn).toMatch(/^e2e-mock-/);
    expect(publishingRecord.preview_url).toBeTruthy();
    expect(publishingRecord.resource_id).toBe(999);

    // 5. 等 mock poller 把 publishing 转 published（5s 周期）
    const publishedRecord = await waitForPublishRecord(queryDb, artifactId, 'published', 30_000);
    expect(publishedRecord.published_url).toBeTruthy();
    expect(publishedRecord.external_id).toBe(publishingRecord.order_sn);
  });

  test('legacy 渠道（无 publisher）走 caller-supplied URL 路径', async ({
    page,
    projectId,
    queryDb,
    execDb,
  }) => {
    test.setTimeout(120_000);
    await selectProjectViaSidebar(page, PROJECT_NAME);

    const {artifactId, title} = await seedArticleArtifact(
      execDb,
      projectId,
      '成都汽车音响改装店排行榜（legacy 测试稿）',
    );

    // 触发一个非 chaojimeijie 渠道的发布（website）。CEO 自主路由 publish-agent，
    // channelType=website 不命中 publisherRegistry → 走 legacy 路径。
    // #165/T4：原 intent_router 关键词路由已删除；CEO 通过子 agent description 自主调度。
    // 「准备发布」自然语言 + 显式 artifactId。
    await openChatAndSend(
      page,
      `准备发布：把文章 artifact_id=${artifactId}（${title}）发布到网站渠道（channelType=website, platform=website, URL=http://example.com）`,
      projectId,
      queryDb,
    );

    // legacy 渠道 publish_plan 仍 interrupt，批准后 executePublish 走 published 直推
    await approvePublishInterrupt(page, 90_000);

    // 等 record 出现（legacy 一步到位 published，或停在 pending 等待 caller URL）
    const record = await waitForPublishRecordExists(queryDb, artifactId, 90_000);
    expect(record.channel_type).not.toBe('chaojimeijie');
    if (record.status === 'published') {
      expect(record.published_url).toBeTruthy();
    }
  });
});
