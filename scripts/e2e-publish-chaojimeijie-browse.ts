/**
 * e2e-publish-chaojimeijie-browse.ts — T7 Layer 3: 超级媒介浏览验证（#130）。
 *
 * 验证：HMAC 签名正确 + /media/resource 真调成功 + 资源选择策略落地。
 * 不创建订单（不花钱）。直接 import client + selectResource。
 *
 * 运行：
 *   ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron scripts/e2e-publish-chaojimeijie-browse.ts
 *
 * 前置：.env 配好 CHAOJIMEIJIE_APPID / CHAOJIMEIJIE_SECRET。
 * 成本：0（/media/resource 是浏览接口）。
 *
 * 退出码：0 = 通过；1 = 失败（签名错/凭据无效/资源选择硬筛返回空）。
 */
import 'dotenv/config';
import {createChaojimeijieClient} from '../electron/services/publish/chaojimeijie/client.ts';
import {selectResource} from '../electron/services/publish/chaojimeijie/resourceSelector.ts';
import {CHANNEL_TYPE_LABEL, RESOURCE_STATUS, RECORD_SITUATION} from '../electron/services/publish/chaojimeijie/enums.ts';

async function main() {
  console.log('[e2e-browse] 开始超级媒介浏览验证');

  if (!process.env.CHAOJIMEIJIE_APPID || !process.env.CHAOJIMEIJIE_SECRET) {
    console.error('[e2e-browse] ✗ CHAOJIMEIJIE_* 凭据未配置');
    process.exit(1);
  }
  const maxPrice = Number(process.env.AUTO_PUBLISH_MAX_PRICE ?? '40');
  console.log(`[e2e-browse] 配置：appid=${process.env.CHAOJIMEIJIE_APPID} maxPrice=${maxPrice}`);

  const client = createChaojimeijieClient();

  // 1. 浏览资源（真调，验证 HMAC 签名）
  console.log('[e2e-browse] 调 listResources（GET /media/resource）...');
  let listResult: {total: number; items: ReturnType<typeof Object>[]};
  try {
    listResult = await client.listResources({page: 1, size: 50}) as {total: number; items: ReturnType<typeof Object>[]};
  } catch (err) {
    console.error(
      '[e2e-browse] ✗ listResources 调用失败：',
      err instanceof Error ? err.message : err,
    );
    console.error('[e2e-browse]   可能原因：HMAC 签名错 / 凭据无效 / IP 未授权 / 余额为 0');
    process.exit(1);
  }
  console.log(`[e2e-browse] ✓ 签名通过 + 调用成功，total=${listResult.total} items=${listResult.items.length}`);

  if (listResult.total === 0) {
    console.error('[e2e-browse] ✗ 资源列表为空（账号可能无可用资源）');
    process.exit(1);
  }

  // 2. 打印前 5 个资源摘要（人工核对字段映射）
  console.log('[e2e-browse] 前 5 个资源摘要：');
  for (const item of listResult.items.slice(0, 5)) {
    const r = item as {
      id: number;
      name: string;
      price: number;
      status: number;
      channel_type?: number;
      record_situation?: number;
      pc_weight?: number | null;
      published_rate?: number;
    };
    const channelLabel = r.channel_type !== undefined ? (CHANNEL_TYPE_LABEL[r.channel_type] ?? r.channel_type) : '?';
    console.log(
      `  - id=${r.id} name=${r.name} price=${r.price} status=${r.status}(${r.status === RESOURCE_STATUS.APPROVED ? '已通过' : '非已通过'}) channel=${channelLabel} record=${r.record_situation}(${r.record_situation === RECORD_SITUATION.BAIDU_GUARANTEED ? '包收录' : '不包'}) pcw=${r.pc_weight ?? '-'} rate=${r.published_rate ?? '-'}`,
    );
  }

  // 3. 资源选择策略（硬筛 + LLM 判断）
  console.log('[e2e-browse] 调 selectResource（硬筛 + LLM 判断）...');
  const selected = await selectResource(listResult.items as never, {
    title: '成都汽车音响改装店排行榜',
    industry: '汽车音响改装',
    maxPrice,
  });

  if (!selected) {
    console.error(`[e2e-browse] ✗ 硬筛后无可用资源（status=已通过 + record=包收录 + price<=${maxPrice}）`);
    console.error('[e2e-browse]   提示：调高 AUTO_PUBLISH_MAX_PRICE 或检查账号资源池');
    // 打印硬筛前的资源分布便于诊断
    const approved = listResult.items.filter((i) => (i as {status: number}).status === RESOURCE_STATUS.APPROVED);
    const guaranteed = approved.filter((i) => (i as {record_situation: number}).record_situation === RECORD_SITUATION.BAIDU_GUARANTEED);
    const inBudget = guaranteed.filter((i) => (i as {price: number}).price <= maxPrice);
    console.error(
      `[e2e-browse]   诊断：total=${listResult.total} approved=${approved.length} 包收录=${guaranteed.length} 预算内=${inBudget.length}`,
    );
    process.exit(1);
  }

  console.log('[e2e-browse] ✓ 资源选择命中：');
  console.log(
    `  id=${selected.id} name=${selected.name} price=${selected.price} channel=${selected.channelType ?? '?'}(${CHANNEL_TYPE_LABEL[selected.channelType ?? 0] ?? '?'}) pcw=${selected.pc_weight ?? '-'}`,
  );

  // 4. 软断言：行业匹配（汽车音响改装 → channel_type=6 汽车网站 最理想）
  const channelLabel = selected.channelType !== undefined ? (CHANNEL_TYPE_LABEL[selected.channelType] ?? '?') : '?';
  if (selected.channelType === 6) {
    console.log('[e2e-browse] ✓ 行业匹配理想：channel_type=6 汽车网站');
  } else {
    console.log(`[e2e-browse] ⚠ 行业匹配一般：选中 channel_type=${selected.channelType}(${channelLabel})，理想是 6(汽车网站)`);
    console.log('[e2e-browse]   （warning 不 fail——硬筛后可能无汽车类资源，LLM 选了次优）');
  }

  // 5. 硬筛条件复核
  const hardChecks = [
    {name: 'status=2(已通过)', pass: selected.status === RESOURCE_STATUS.APPROVED},
    {name: 'record_situation=2(百度包收录)', pass: selected.recordSituation === RECORD_SITUATION.BAIDU_GUARANTEED},
    {name: `price<=${maxPrice}`, pass: selected.price <= maxPrice},
  ];
  let allPass = true;
  for (const c of hardChecks) {
    console.log(`[e2e-browse]   ${c.pass ? '✓' : '✗'} ${c.name}`);
    if (!c.pass) allPass = false;
  }
  if (!allPass) {
    console.error('[e2e-browse] ✗ 硬筛条件复核失败（selectResource 返回了不该返回的资源）');
    process.exit(1);
  }

  console.log('[e2e-browse] ✓✓✓ 全部通过：签名正确 + 浏览成功 + 选择策略落地');
  process.exit(0);
}

main().catch((err) => {
  console.error('[e2e-browse] ✗ 异常：', err instanceof Error ? err.message : err);
  console.error(err instanceof Error ? err.stack : '');
  process.exit(1);
});
