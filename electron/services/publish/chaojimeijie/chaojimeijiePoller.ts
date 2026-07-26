/**
 * chaojimeijiePoller.ts — 超级媒介订单轮询 + 调度（T7 / #130）。
 *
 * 三职责：
 *   1. scanPublishingChaojimeijieRecords：扫 status='publishing' AND channel_type='chaojimeijie'
 *      的 publish_records，返回 {id, orderSn} 列表（纯读，对齐 reaper.scanStuckTasks）
 *   2. runChaojimeijiePollPass：按 order_sn 批量查 /media/order/query（≤20/批），
 *      命中终态则转状态（status=4 → published 写 published_url；status=2 → failed），
 *      非终态保持 publishing 等下轮。per-record try/catch（一条失败不影响其他）。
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
 * 设计权威：T4 reaperScheduler 模板（#124）；超级媒介api通用说明.md §/media/order/query。
 */

import {getDb} from '../../../db/connection.ts';
import {
  safeTransitionPublish,
  markPublishFailed,
  kickVisibility,
} from '../publishWorkflowService.ts';
import {mapOrderStatus, isTerminalOrderStatus} from './statusMapper.ts';
import {createChaojimeijieClient, type OrderResult} from './client.ts';

/** 扫描结果行。 */
export interface ChaojimeijiePublishRow {
  id: number;
  orderSn: string;
}

/** 扫描选项（注入 seam）。 */
export interface ScanOptions {
  db?: ReturnType<typeof getDb>;
}

/** 批量查询上限（doc：/media/order/query 的 sn 列表 ≤20）。 */
const QUERY_BATCH_SIZE = 20;

/**
 * 扫 status='publishing' AND channel_type='chaojimeijie' 的 publish_records。
 *
 * 纯读，对齐 reaper.scanStuckTasks 的稳定测试锚点语义。
 */
export function scanPublishingChaojimeijieRecords(opts: ScanOptions = {}): ChaojimeijiePublishRow[] {
  const db = opts.db ?? getDb();
  const rows = db
    .prepare(
      `SELECT id, order_sn FROM publish_records
        WHERE status = 'publishing' AND channel_type = 'chaojimeijie'`,
    )
    .all() as {id: number; order_sn: string | null}[];
  return rows
    .filter((r) => r.order_sn && r.order_sn.length > 0)
    .map((r) => ({id: r.id, orderSn: r.order_sn as string}));
}

/** 轮询 pass 的注入参数。 */
export interface PollPassOptions {
  db?: ReturnType<typeof getDb>;
  /** HTTP 客户端（默认 createChaojimeijieClient）。 */
  client?: {
    queryOrders(sn: string[]): Promise<OrderResult[]>;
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
 * 跑一轮轮询：扫 → 批量查 → 转状态。
 *
 * 单条记录异常不影响其他（per-record try/catch）。queryOrders 整批抛错时，
 * 该批所有记录计入 errors 但不改状态（等下轮重试）。
 */
export async function runChaojimeijiePollPass(opts: PollPassOptions = {}): Promise<PollPassResult> {
  const db = opts.db ?? getDb();
  const client = opts.client ?? createChaojimeijieClient();

  const rows = scanPublishingChaojimeijieRecords({db});
  const result: PollPassResult = {scanned: rows.length, processed: 0, published: 0, failed: 0, errors: 0};

  // 按 QUERY_BATCH_SIZE 分批查询
  for (let i = 0; i < rows.length; i += QUERY_BATCH_SIZE) {
    const batch = rows.slice(i, i + QUERY_BATCH_SIZE);
    const sns = batch.map((r) => r.orderSn);

    let orderResults: OrderResult[];
    try {
      orderResults = await client.queryOrders(sns);
    } catch (err) {
      console.error(
        `[chaojimeijiePoller] queryOrders 批量查询失败（sn=${sns.join(',')}），整批计入 errors 等下轮：`,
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
          // 查询返回里没该 sn（少见，可能是供应商数据问题）→ 跳过等下轮
          result.errors += 1;
          continue;
        }

        if (!isTerminalOrderStatus(order.status)) {
          // 非终态（pending/publishing/退款中/补发中）→ 不改状态，等下轮
          result.processed += 1;
          continue;
        }

        const mapped = mapOrderStatus(order.status);
        if (mapped === 'published') {
          // published 边写 published_url/external_id；actualPrice 暂不写（订单查询不返回价格）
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
          // published 后触发可见性检测（fire-and-forget）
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
        // per-record 异常不影响其他记录（safeTransitionPublish/markPublishFailed 已吞错，
        // 这里再兜一层防 kickVisibility 或其他意外抛错）
        console.error(
          `[chaojimeijiePoller] 处理 record ${row.id} 异常（跳过等下轮）：`,
          err instanceof Error ? err.message : err,
        );
        result.errors += 1;
      }
    }
  }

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
