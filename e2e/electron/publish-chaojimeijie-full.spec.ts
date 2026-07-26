/**
 * publish-chaojimeijie-full.spec.ts — T7 Layer 4: 全链路真调（含付费订单）（#130）。
 *
 * 验证：真实 OSS 上传 + 真实 /media/resource 浏览 + 真实 /media/order 创建订单
 * （付费、不可逆）+ 真实 poller 轮询命中 status=4 转 published。
 *
 * 默认 skip——必须显式触发：
 *   RUN_PAID_E2E=1 npx playwright test --project=electron publish-chaojimeijie-full
 *
 * 成本：真实订单 price（受 AUTO_PUBLISH_MAX_PRICE 上限约束，默认 ≤¥40）。
 * 时长：取决于超级媒介发稿速度（小时级），测试 timeout 设 30 分钟。
 *
 * 前置：.env 全套凭据（CHAOJIMEIJIE_* + ALI_OSS_* + DEEPSEEK_*/ARK_*）。
 * 强烈建议先跑 Layer 2/3 确认签名/浏览都通过，再跑本测试（否则会花冤枉钱）。
 *
 * 注意：本测试会创建真实付费订单，无法自动退款。运行前务必确认。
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
} from './publish-helpers';
import {PROJECT_NAME, SEED_BRAND_CONFIG} from './fixtures';

const BRAND_INPUT = {
  targetBrand: SEED_BRAND_CONFIG.targetBrand,
  industry: SEED_BRAND_CONFIG.industry,
  competitors: SEED_BRAND_CONFIG.competitors,
  coreKeywords: SEED_BRAND_CONFIG.coreKeywords,
  longTailKeywords: SEED_BRAND_CONFIG.longTailKeywords,
  forbiddenWords: SEED_BRAND_CONFIG.forbiddenWords,
  articleTypes: [...SEED_BRAND_CONFIG.articleTypes],
};

// 默认 skip：必须有 RUN_PAID_E2E=1 才跑
const SHOULD_RUN = process.env.RUN_PAID_E2E === '1';

test.describe('T7 publish — 全链路真调（付费，@slow）', () => {
  test.skip(!SHOULD_RUN, '默认 skip；设 RUN_PAID_E2E=1 跑（会创建真实付费订单）');

  test('真实 OSS + 超级媒介 createOrder + 轮询 published', async ({
    page,
    projectId,
    queryDb,
    execDb,
  }) => {
    // 30 分钟：超级媒介发稿可能小时级
    test.setTimeout(30 * 60_000);

    // 守卫：必须确认凭据就位
    if (!process.env.CHAOJIMEIJIE_APPID || !process.env.ALI_OSS_ACCESS_KEY_ID) {
      throw new Error('RUN_PAID_E2E 测试需要 CHAOJIMEIJIE_* + ALI_OSS_* 凭据');
    }
    console.log(
      '[paid-e2e] ⚠ 即将创建真实付费订单，maxPrice=',
      process.env.AUTO_PUBLISH_MAX_PRICE ?? 40,
    );

    await selectProjectViaSidebar(page, PROJECT_NAME);
    await fillBrandConfig(page, BRAND_INPUT);

    const {artifactId, title} = await seedArticleArtifact(execDb, projectId);

    // 触发发布 → publish_plan interrupt
    await triggerChat(page, `把刚生成的文章（${title}）发布到超级媒介`, projectId, queryDb);

    // 批准（HITL）—— 批准后 publish_execute 走真实 publisher
    console.log('[paid-e2e] 等 HITL 批准卡...');
    await approvePublishInterrupt(page, 90_000);

    // 真实 publisher：OSS 上传 + 浏览资源 + LLM 选资源 + createOrder
    // 预期：转 publishing + order_sn 是真实 sn（chaojimeijie-<recordId>-<uuid>）
    console.log('[paid-e2e] 等真实 publisher 完成 OSS+选资源+建订单...');
    const publishingRecord = await waitForPublishRecord(queryDb, artifactId, 'publishing', 120_000);
    expect(publishingRecord.channel_type).toBe('chaojimeijie');
    expect(publishingRecord.order_sn).toMatch(/^chaojimeijie-\d+-[a-f0-9-]+$/);
    expect(publishingRecord.preview_url).toMatch(/^https:\/\/.+\/articles\/\d+-[a-f0-9-]+\.html$/);
    expect(publishingRecord.resource_id).toBeGreaterThan(0);
    console.log('[paid-e2e] ✓ 订单已建 order_sn=', publishingRecord.order_sn);
    console.log('[paid-e2e]   preview_url=', publishingRecord.preview_url);
    console.log('[paid-e2e]   resource_id=', publishingRecord.resource_id);

    // 匿名 GET 验证 preview URL 可读（真实 OSS，非 mock）
    console.log('[paid-e2e] 验证 preview URL 公网可读...');
    const previewResp = await fetch(publishingRecord.preview_url!);
    expect(previewResp.ok, `preview URL 应公网可读，实际 HTTP ${previewResp.status}`).toBe(true);

    // 等真实 poller 命中 status=4 转 published（5 分钟周期，发稿可能小时级）
    console.log('[paid-e2e] 等真实 poller 命中 status=4（可能数小时，timeout=30min）...');
    const publishedRecord = await waitForPublishRecord(queryDb, artifactId, 'published', 30 * 60_000);
    expect(publishedRecord.published_url).toBeTruthy();
    expect(publishedRecord.external_id).toBe(publishingRecord.order_sn);
    console.log('[paid-e2e] ✓✓✓ 发布完成 published_url=', publishedRecord.published_url);

    // 验证 published URL 真实可达
    const publishedResp = await fetch(publishedRecord.published_url!);
    expect(publishedResp.ok, `published URL 应可达，实际 HTTP ${publishedResp.status}`).toBe(true);
    console.log('[paid-e2e] ✓ published URL 验证通过');
  });
});
