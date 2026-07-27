/**
 * chaojimeijiePoller.ts — 超级媒介订单轮询 + 调度（T7 / #130）。
 *
 * 三职责：
 *   1. scanPublishingChaojimeijieRecords：扫 status='publishing' AND channel_type IN
 *      ('chaojimeijie', 'chaojimeijie-we-media') 的 publish_records，返回 {id, orderSn,
 *      channelType} 列表（纯读，对齐 reaper.scanStuckTasks）
 *   2. runChaojimeijiePollPass：按 order_sn 分批查询（≤20/批），据 channelType 路由到
 *      /media/order/query（新闻媒体）或 /we-media/order/query（自媒体），命中终态则转
 *      状态（status=4 → published 写 published_url；status=2 → failed），非终态保持
 *      publishing 等下轮。per-record try/catch（一条失败不影响其他）。
 *   3. startChaojimeijiePollerScheduler：setInterval 工厂（对齐 reaperScheduler），
 *      默认 5 分钟一次，启动即跑一次。返回 idempotent stop 函数。
 *
 * 错误隔离两层（对齐 reaper）：
 *   - scheduler tick 包装 passRunner().catch（pass 抛错不杀 scheduler）
 *   - pass 内 per-record try/catch（一条 record 异常不影响其他）
 *
 * 状态转换用 safeTransitionPublish / markPublishFailed（吞错 + log），避免并发改 record
 * 时抛 InvalidPublishTransitionError 中断 pass。
 *
 * 设计权威：T4 reaperScheduler 模板（#124）；超级媒介api通用说明.md §/media/order/query
 * 与 §/we-media/order/query。
 */

import {getDb} from '../../../db/connection.ts';
import {
  safeTransitionPublish,
  markPublishFailed,
  kickVisibility,
} from '../publishWorkflowService.ts';
import {mapOrderStatus, isTerminalOrderStatus} from './statusMapper.ts';
import {createChaojimeijieClient, type OrderResult} from './client.ts';

/** 新闻媒体 channel_type 标识（与 publisherRegistry 对齐）。 */
const CHANNEL_TYPE_NEWS = 'chaojimeijie';
/** 自媒体 channel_type 标识（与 publisherRegistry 对齐）。 */
const CHANNEL_TYPE_WE_MEDIA = 'chaojimeijie-we-media';

/** 扫描结果行。 */
export interface ChaojimeijiePublishRow {
  id: number;
  orderSn: string;
  /** channel_type，决定查询路由（news 走 /media/order/query，we-media 走 /we-media/order/query）。 */
  channelType: string;
}

/** 扫描选项（注入 seam）。 */
export interface ScanOptions {
  db?: ReturnType<typeof getDb>;
}

/** 批量查询上限（doc：两个 /order/query 的 sn 列表均 ≤20）。 */
const QUERY_BATCH_SIZE = 20;

/**
 * 扫 status='publishing' AND channel_type IN ('chaojimeijie', 'chaojimeijie-we-media')
 * 的 publish_records。
 *
 * 纯读，对齐 reaper.scanStuckTasks 的稳定测试锚点语义。
 * 同时扫两类 channel_type，channelType 字段让 pass 知道路由到哪个查询端点。
 */
export function scanPublishingChaojimeijieRecords(opts: ScanOptions = {}): ChaojimeijiePublishRow[] {
  const db = opts.db ?? getDb();
  const rows = db
    .prepare(
      `SELECT id, order_sn, channel_type FROM publish_records
        WHERE status = 'publishing'
          AND channel_type IN ('${CHANNEL_TYPE_NEWS}', '${CHANNEL_TYPE_WE_MEDIA}')`,
    )
    .all() as {id: number; order_sn: string | null; channel_type: string | null}[];
  return rows
    .filter((r) => r.order_sn && r.order_sn.length > 0 && r.channel_type)
    .map((r) => ({id: r.id, orderSn: r.order_sn as string, channelType: r.channel_type as string}));
}

/** 轮询 pass 的注入参数。 */
export interface PollPassOptions {
  db?: ReturnType<typeof getDb>;
  /** HTTP 客户端（默认 createChaojimeijieClient；同时支持两类订单查询）。 */
  client?: {
    queryOrders(sn: string[]): Promise<OrderResult[]>;
    queryWeMediaOrders(sn: string[]): Promise<OrderResult[]>;
  };
}

/** 轮询 pass 结果摘要。 */
export interface PollPassResult {
  /** 扫到的记录数。 */
  scanned: number;
  /** 成功查询并处理的记录数（命中终态 + 非终态都算）。 */
  processed: number;
  /** 转为 published 的记录数。 */
  published: number;
  /** 转为 failed/rejected 的记录数。 */
  failed: number;
  /** queryOrders 抛错或转换失败的记录数（不改状态，等下轮）。 */
  errors: number;
}

/**
 * 跑一轮轮询：扫 → 按 channelType 分组 → 各自批量查 → 转状态。
 *
 * 单条记录异常不影响其他（per-record try/catch）。queryOrders/queryWeMediaOrders 整批
 * 抛错时，该批所有记录计入 errors 但不改状态（等下轮重试）。
 */
export async function runChaojimeijiePollPass(opts: PollPassOptions = {}): Promise<PollPassResult> {
  const db = opts.db ?? getDb();
  const client = opts.client ?? createChaojimeijieClient();

  const rows = scanPublishingChaojimeijieRecords({db});
  const result: PollPassResult = {scanned: rows.length, processed: 0, published: 0, failed: 0, errors: 0};

  // 按 channelType 分组（两类查询端点不同，分别处理）
  const newsRows = rows.filter((r) => r.channelType === CHANNEL_TYPE_NEWS);
  const weMediaRows = rows.filter((r) => r.channelType === CHANNEL_TYPE_WE_MEDIA);

  // 处理一组（同类 channel_type）：按 QUERY_BATCH_SIZE 分批查询 + 转状态
  const processGroup = async (
    groupRows: ChaojimeijiePublishRow[],
    queryFn: (sn: string[]) => Promise<OrderResult[]>,
  ) => {
    for (let i = 0; i < groupRows.length; i += QUERY_BATCH_SIZE) {
      const batch = groupRows.slice(i, i + QUERY_BATCH_SIZE);
      const sns = batch.map((r) => r.orderSn);

      let orderResults: OrderResult[];
      try {
        orderResults = await queryFn(sns);
      } catch (err) {
        console.error(
          `[chaojimeijiePoller] 批量查询失败（sn=${sns.join(',')}），整批计入 errors 等下轮：`,
          err instanceof Error ? err.message : err,
        );
        result.errors += batch.length;
        continue;
      }

      // 按 sn 建立索引便于查找
      const bySn = new Map(orderResults.map((o) => [o.sn, o]));

      for (const row of batch) {
        try {
          const order = bySn.get(row.orderSn);
          if (!order) {
            result.errors += 1;
            continue;
          }

          if (!isTerminalOrderStatus(order.status)) {
            result.processed += 1;
            continue;
          }

          const mapped = mapOrderStatus(order.status);
          if (mapped === 'published') {
            safeTransitionPublish(
              row.id,
              'published',
              {
                trigger: 'chaojimeijie_order_published',
                publishedUrl: order.url ?? '',
                externalId: row.orderSn,
              },
              db,
            );
            result.published += 1;
            result.processed += 1;
            if (order.url) {
              kickVisibility(row.id, order.url, undefined, db);
            }
          } else if (mapped === 'rejected') {
            markPublishFailed(
              row.id,
              order.feedback?.reason ?? `超级媒介拒稿（status=${order.status}）`,
              'chaojimeijie_order_rejected',
              db,
            );
            result.failed += 1;
            result.processed += 1;
          } else {
            // mapped === 'failed'（status=5/7/9 等）
            markPublishFailed(
              row.id,
              order.feedback?.reason ?? `超级媒介订单异常（status=${order.status}）`,
              'chaojimeijie_order_failed',
              db,
            );
            result.failed += 1;
            result.processed += 1;
          }
        } catch (err) {
          console.error(
            `[chaojimeijiePoller] 处理 record ${row.id} 异常（跳过等下轮）：`,
            err instanceof Error ? err.message : err,
          );
          result.errors += 1;
        }
      }
    }
  };

  await processGroup(newsRows, (sn) => client.queryOrders(sn));
  await processGroup(weMediaRows, (sn) => client.queryWeMediaOrders(sn));

  return result;
}

// ── scheduler 工厂（对齐 reaperScheduler） ──────────────────────────────────

/** 轮询间隔（ms）。超级媒介订单小时级，5 分钟足够。 */
export const DEFAULT_CHAOJIMEIJIE_POLL_INTERVAL_MS = 5 * 60 * 1000;

export interface ChaojimeijiePollerSchedulerOptions {
  intervalMs?: number;
  /** 是否启动时立刻跑一次。默认 true。 */
  runImmediately?: boolean;
  /** 可注入 passRunner（测试用）。 */
  passRunner?: typeof runChaojimeijiePollPass;
}

/**
 * 启动 chaojimeijie 订单轮询 scheduler，返回 stop 函数。
 *
 * @example
 * const stop = startChaojimeijiePollerScheduler();
 * app.on('before-quit', () => stop());
 */
export function startChaojimeijiePollerScheduler(
  opts: ChaojimeijiePollerSchedulerOptions = {},
): () => void {
  const intervalMs = opts.intervalMs ?? DEFAULT_CHAOJIMEIJIE_POLL_INTERVAL_MS;
  const runImmediately = opts.runImmediately ?? true;
  const passRunner = opts.passRunner ?? runChaojimeijiePollPass;

  let stopped = false;
  let handle: ReturnType<typeof setInterval> | null = null;

  const tick = () => {
    if (stopped) return;
    passRunner().catch((err) => {
      console.error('[chaojimeijiePoller] runChaojimeijiePollPass 抛错（继续调度）：', err);
    });
  };

  if (runImmediately) tick();
  handle = setInterval(tick, intervalMs);

  return () => {
    if (stopped) return;
    stopped = true;
    if (handle !== null) {
      clearInterval(handle);
      handle = null;
    }
  };
}
