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
 *   E2E_MOCK_PUBLISHER=1 npx playwright test --project=electron publish-mock-integration
 *
 * 前置：.env 有 DEEPSEEK_*/ARK_* LLM key（CEO 路由要用）。无超级媒介/OSS 凭据也行
 * （mock 不触外部）。若无 LLM key，CEO 无法路由 publish-agent，测试会超时。
 */
import {test, expect} from './fixtures';
import {
  selectProjectViaSidebar,
  fillBrandConfig,
  triggerChat,
} from './helpers';
import {
  seedArticleArtifact,
  approvePublishInterrupt,
  waitForPublishRecord,
  waitForPublishRecordExists,
} from './publish-helpers';
import {PROJECT_NAME, SEED_BRAND_CONFIG} from './fixtures';

// 守卫：必须有 E2E_MOCK_PUBLISHER=1，否则会触发真实付费订单
test.beforeAll(() => {
  if (process.env.E2E_MOCK_PUBLISHER !== '1') {
    console.warn(
      '[publish-mock] 警告：未设置 E2E_MOCK_PUBLISHER=1，app 将走真实 publisher ' +
        '（可能触发付费订单）。若要跑真实全链路，改用 publish-chaojimeijie-full.spec.ts',
    );
  }
});

const BRAND_INPUT = {
  targetBrand: SEED_BRAND_CONFIG.targetBrand,
  industry: SEED_BRAND_CONFIG.industry,
  competitors: SEED_BRAND_CONFIG.competitors,
  coreKeywords: SEED_BRAND_CONFIG.coreKeywords,
  longTailKeywords: SEED_BRAND_CONFIG.longTailKeywords,
  forbiddenWords: SEED_BRAND_CONFIG.forbiddenWords,
  articleTypes: [...SEED_BRAND_CONFIG.articleTypes],
};

test.describe('T7 publish — mock 全链路（#130）', () => {
  test('聊天框驱动 publish-agent + HITL 批准 → mock publisher → published', async ({
    page,
    projectId,
    queryDb,
    execDb,
  }) => {
    test.setTimeout(180_000); // CEO 路由 + LLM 判断 + mock poller 5s 周期
    // 0. 选项目 + 填品牌配置（CEO 路由 publish-agent 需要 brandConfig 上下文）
    await selectProjectViaSidebar(page, PROJECT_NAME);
    await fillBrandConfig(page, BRAND_INPUT);

    // 1. seed 一个已完成的文章 artifact（避免跑完整 LLM 文章 pipeline）
    const {artifactId, title} = await seedArticleArtifact(execDb, projectId);

    // 2. 聊天框触发发布意图 → CEO 路由 publish-agent → publish_plan interrupt
    //    用 artifactId 指代具体文章（CEO 理解"刚生成的那篇文章"）
    await triggerChat(page, `把刚生成的文章（${title}）发布到超级媒介`, projectId, queryDb);

    // 3. 等 InterruptApprovalCard 出现 → 点"批准"
    //    publish_plan 有 interruptOn:{publish_plan:true}（HITL），批准后执行
    //    publish_execute → executePublish → mock publisher.publish()
    await approvePublishInterrupt(page, 90_000);

    // 4. 等 publish_record 出现 + 转 publishing（mock publisher 立即推进）
    //    批准后 publish_plan 创建 pending record → publish_execute 调 publisher
    //    → publisher transitionPublish(publishing) + 写 order_sn/preview_url
    const publishingRecord = await waitForPublishRecord(queryDb, artifactId, 'publishing', 90_000);
    expect(publishingRecord.channel_type).toBe('chaojimeijie');
    expect(publishingRecord.order_sn).toBeTruthy();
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
    await fillBrandConfig(page, BRAND_INPUT);

    const {artifactId, title} = await seedArticleArtifact(execDb, projectId, '成都汽车音响改装店排行榜（legacy 测试稿）');

    // 触发一个非 chaojimeijie 渠道的发布（如 website）。CEO 应路由 publish-agent
    // 但 channelType=website 不命中 publisherRegistry → 走 legacy 路径。
    // 注意：legacy 路径需要 caller 供 publishedUrl；这里 CEO + publish_execute
    // 工具的 publishedUrl 必填（schema 已改可选，但 legacy 实际需要）。
    // 此测试验证 legacy 路径不被 mock publisher 误捕获。
    await triggerChat(page, `把文章（${title}）发布到网站（website 渠道，URL=http://example.com）`, projectId, queryDb);

    // legacy 渠道无 HITL（publish_plan 仍 interrupt，但 executePublish 走 published 直推）
    await approvePublishInterrupt(page, 90_000);

    // 等 published（legacy 一步到位，不经 publishing/poller）
    const record = await waitForPublishRecordExists(queryDb, artifactId, 90_000);
    // channel_type 应不是 chaojimeijie（website 或 null）
    expect(record.channel_type).not.toBe('chaojimeijie');
    if (record.status === 'published') {
      expect(record.published_url).toBeTruthy();
    }
  });
});
