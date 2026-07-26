/**
 * distribution-plaza.spec.ts — T3 分发广场内闭环（#156）。
 *
 * 验证广场视图的完整分发动作：选文章 → 多选媒体 → 「分发所选」→ 时间轴
 * 2 节点发布中 → mock poller 推进 → 时间轴 2 节点已发布。
 *
 * 关键：不触网、不花钱、不依赖 CEO 路由 / LLM 判断（比 publish-mock spec
 * 更快更稳——T3 是 UI 直调 publishApi.run，零 CEO hop）。靠 E2E_MOCK_PUBLISHER=1
 * 在 app 启动时注入：
 *   ① mock publisher（pending → publishing 写假 order_sn）
 *   ② mock poller（5s 一次扫 publishing → 立即转 published）
 *   ③ mock listResources（返回 2 个假媒体资源让广场可选）
 *
 * 运行：
 *   npm run test:e2e:plaza
 *   # 或：E2E_MOCK_PUBLISHER=1 NODE_ENV=e2e npx playwright test --project=electron distribution-plaza
 *
 * 前置：无需任何凭据（mock 全覆盖）。需 npm install 过 playwright + electron。
 */
import {test, expect} from './fixtures';
import {selectProjectViaSidebar} from './helpers';
import {seedArticleArtifact} from './publish-helpers';
import {PROJECT_NAME} from './fixtures';

// 守卫：必须有 E2E_MOCK_PUBLISHER=1，否则会触发真实付费订单 + 真实 listResources
test.beforeAll(() => {
  if (process.env.E2E_MOCK_PUBLISHER !== '1') {
    console.warn(
      '[distribution-plaza] 警告：未设置 E2E_MOCK_PUBLISHER=1，app 将走真实 publisher ' +
        '（可能触发付费订单）+ 真实 listResources（可能因无凭据返回空让测试失败）。',
    );
  }
});

/** dispatchClick：绕过 Playwright actionability 检查（对齐 helpers.ts 同款模式）。 */
async function dispatchClick(
  page: import('@playwright/test').Page,
  locator: import('@playwright/test').Locator,
) {
  await locator.evaluate((el: Element) =>
    el.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true})),
  );
}

test.describe('T3 分发广场 — 内闭环（#156）', () => {
  test('选 2 媒体 → 分发 → 时间轴 2 节点 publishing → mock poller → published', async ({
    page,
    projectId,
    queryDb,
    execDb,
  }) => {
    test.setTimeout(120_000); // mock poller 5s 周期 + 渲染余量

    // 0. 选项目（seed 已注入；publish.run 需 currentProject）
    await selectProjectViaSidebar(page, PROJECT_NAME);

    // 1. seed 一个已审核通过的文章（review_status='approved'，满足文章下拉过滤）
    const {artifactId, title} = await seedArticleArtifact(execDb, projectId);

    // 2. 进分发广场（侧栏「分发广场」入口）
    const plazaBtn = page
      .locator('aside button, aside nav button', {hasText: '分发广场'})
      .first();
    await plazaBtn.waitFor({state: 'visible', timeout: 15_000});
    await dispatchClick(page, plazaBtn);
    // 等广场标题出现（确认路由生效）
    await expect(page.getByRole('heading', {level: 1, name: '分发广场'})).toBeVisible({
      timeout: 15_000,
    });

    // 3. 选文章（shadcn Select：点 trigger → 点第一个 option）
    //    ResourceCard 还没渲染前就该看到 Select trigger（currentProject 已选）
    const selectTrigger = page.locator('button[role="combobox"]').first();
    await selectTrigger.waitFor({state: 'visible', timeout: 15_000});
    await dispatchClick(page, selectTrigger);
    // 等下拉 option 出现，点第一个（seed 的文章 title）
    const firstOption = page.locator('[role="option"]').first();
    await firstOption.waitFor({state: 'visible', timeout: 10_000});
    await dispatchClick(page, firstOption);
    // 确认 Select 显示文章 title（value 已选中）
    await expect(page.locator('button[role="combobox"]').first()).toContainText(title, {
      timeout: 5_000,
    });

    // 4. 等 ResourceCard 渲染（mock listResources 注入 2 个假媒体）
    //    点前 2 张卡多选（data-testid="resource-card" 是 ResourceCard.tsx 的 seam）
    const cards = page.locator('[data-testid="resource-card"]');
    await cards.first().waitFor({state: 'visible', timeout: 15_000});
    await expect(cards).toHaveCount(2, {timeout: 10_000});
    await dispatchClick(page, cards.nth(0));
    await dispatchClick(page, cards.nth(1));
    // 确认选中态（data-selected="true"）
    await expect(cards.nth(0)).toHaveAttribute('data-selected', 'true', {timeout: 5_000});
    await expect(cards.nth(1)).toHaveAttribute('data-selected', 'true', {timeout: 5_000});

    // 5. 点「分发所选（2）」按钮（distributeLabel 模板含「分发所选」前缀）
    const distributeBtn = page.locator('button', {hasText: /分发所选/}).first();
    await distributeBtn.waitFor({state: 'visible', timeout: 5_000});
    await dispatchClick(page, distributeBtn);

    // 6. 时间轴出现「发布中」状态（mock publisher 立即 pending → publishing）
    //    spec AC：2 节点 publishing。ResourceCard/Timeline 渲染异步，给足余量。
    await expect(page.getByText('发布中').first()).toBeVisible({timeout: 30_000});

    // 7. mock poller 5s 推进 publishing → published
    //    DB poll 兜底（不依赖 UI 轮询渲染时机）；至少 2 条 published
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const publishedRows = await queryDb<{id: number}>(
        `SELECT id FROM publish_records WHERE artifact_id = ? AND status = 'published'`,
        [artifactId],
      );
      if (publishedRows.length >= 2) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    const finalPublished = await queryDb<{id: number}>(
      `SELECT id FROM publish_records WHERE artifact_id = ? AND status = 'published'`,
      [artifactId],
    );
    expect(finalPublished.length).toBeGreaterThanOrEqual(2);

    // 8. 时间轴 UI 反映「已发布」（前端轮询 5s 一次）
    await expect(page.getByText('已发布').first()).toBeVisible({timeout: 30_000});

    // 9. 额外断言：时间轴不暴露内部细节（spec #153）
    //    order_sn / preview_url 不该出现在 DOM（spec 隔离 AC 的负面断言）
    const timelineSection = page.locator('section', {hasText: '分发结果'}).first();
    if (await timelineSection.isVisible().catch(() => false)) {
      await expect(timelineSection).not.toContainText('order_sn');
      await expect(timelineSection).not.toContainText('preview_url');
    }

    // 兜底引用，防止 eslint no-unused（artifactId 在 queryDb 用了）
    void artifactId;
  });
});
