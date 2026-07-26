/**
 * publishWorkflowService.ts
 *
 * #125/T5-impl: publish_records 状态机统一入口（参照 T4 的 taskStateManager.transitionTask）。
 *
 * 现状（T5-impl 落地前）：publish_records 状态写点散在 handlers.ts（裸 UPDATE），
 * 且 publish:approve 语义反（approved ? 'pending' : 'rejected'，rejected 不在枚举），
 * published_url / published_at / external_id / actual_price 永为 NULL（零写入者）。
 * 本模块是状态机的**唯一入口**，校验合法转换图；非 publishWorkflowService 路径的
 * 裸 UPDATE 重构（publish:plan INSERT pending 等历史合法写入）保留。
 *
 * 状态空间（5 态，对齐 PublishStatus 类型）：
 *   pending / publishing / published / failed / rejected
 *
 * 转换图见 {@link PUBLISH_TRANSITIONS}。终态：published / failed / rejected（无出边）。
 *
 * published 边同事务写 4 列（published_url / published_at ISO now / external_id /
 * actual_price）—— 修 grep 全仓零写入者 bug；参照 geoflow normalizeState invariant
 * 「status==='published' ⇒ published_at IS NOT NULL」。
 *
 * 不加 DB CHECK（跟随 032/033 先例，SQLite 无法给现存列加 CHECK 且小表不值得 rebuild），
 * runtime 强制枚举 + TS PublishStatus 收窄在代码层守门。
 *
 * 并发防护靠 SQLite 事务（单进程桌面端，对齐 transitionTask / transitionArticle 风格）。
 *
 * 设计权威：https://github.com/1caruszhang/jingshanAI/issues/125（T5 grilling resolution Q2）
 */

import {getDb} from '../../db/connection.ts';
import type {PublishStatus} from '../../../src/types/domain.ts';

/** 状态机拒绝非法转换时抛出。 */
export class InvalidPublishTransitionError extends Error {
  constructor(
    message: string,
    readonly recordId: number,
    readonly current: PublishStatus,
    readonly target: PublishStatus,
  ) {
    super(message);
    this.name = 'InvalidPublishTransitionError';
  }
}

/**
 * 合法转换图（T5-impl / #125 Q2）。
 *
 * 图的 key = 当前 status，value = 该态允许进入的目标 status 集合。
 *
 * 流转：
 *   pending → publishing（manual_approve）/ rejected（manual_reject）/ failed（异常）
 *   publishing → published（publish_execute 写 4 列）/ failed（异常）
 *
 * 终态：published / failed / rejected（不出现在 key 中作为 source 的有效出边）。
 *
 * 注意：rejected 现已合法化入枚举（修当前 approve 语义反 bug 写非法值）。
 */
const PUBLISH_TRANSITIONS: Record<PublishStatus, PublishStatus[]> = {
  pending: ['publishing', 'rejected', 'failed'],
  publishing: ['published', 'failed'],
  published: [], // 终态
  failed: [], // 终态
  rejected: [], // 终态（out-of-band cancel）
};

/** transitionPublish 的调用选项。 */
export interface PublishTransitionOptions {
  /** 触发源：manual_approve / manual_reject / publish_execute / publish_error / reaper_stuck … */
  trigger: string;
  /** published 边写入：发布后的 URL（来自 executePublish 入参或真实推送回执）。 */
  publishedUrl?: string;
  /** published 边写入：外部平台 ID（如豆包/远端 CMS 的资源 ID）。 */
  externalId?: string;
  /** published 边写入：实际成交价（estimated_price 是预估，actual_price 是真实）。 */
  actualPrice?: number;
}

/** transitionPublish 执行后的快照状态。 */
export interface PublishState {
  status: PublishStatus;
}

/** 判断 (current → target) 是否在合法转换图内。 */
export function isLegalPublishTransition(
  current: PublishStatus,
  target: PublishStatus,
): boolean {
  const allowed = PUBLISH_TRANSITIONS[current];
  return allowed !== undefined && allowed.includes(target);
}

/** 读取 publish_record 当前的 status。 */
export function getCurrentPublishStatus(
  recordId: number,
  db: ReturnType<typeof getDb> = getDb(),
): PublishStatus {
  const row = db
    .prepare('SELECT status FROM publish_records WHERE id = ?')
    .get(recordId) as {status: string} | undefined;
  if (!row) {
    throw new Error(`transitionPublish: publish_record ${recordId} 不存在`);
  }
  return row.status as PublishStatus;
}

/** 内部用别名（保持与 transitionTask getCurrentStatus 同名，便于对照阅读）。 */
function getCurrentStatus(recordId: number, db: ReturnType<typeof getDb>): PublishStatus {
  return getCurrentPublishStatus(recordId, db);
}

/**
 * 执行 publish_records 状态机转换。T5-impl (#125) 的状态机入口。
 *
 * 流程：查当前 status → 校验合法转换 → 事务内 UPDATE（published 边同事务写 4 列）。
 * 非法转换（如 published → publishing、failed → pending）抛 {@link InvalidPublishTransitionError}。
 *
 * 旧 record 的非法 status 值会被当作未知态拒绝转换——这是预期的，强迫历史脏数据先
 * normalize 再流转。
 *
 * @example
 * // approve（用户审批通过）
 * transitionPublish(recordId, 'publishing', {trigger: 'manual_approve'});
 * // reject（用户拒绝）
 * transitionPublish(recordId, 'rejected', {trigger: 'manual_reject'});
 * // execute（占位或真实 URL）
 * transitionPublish(recordId, 'published', {
 *   trigger: 'publish_execute',
 *   publishedUrl: 'https://example.com/a',
 *   externalId: 'ext-001',
 *   actualPrice: 99.5,
 * });
 */
export function transitionPublish(
  recordId: number,
  target: PublishStatus,
  opts: PublishTransitionOptions,
  db: ReturnType<typeof getDb> = getDb(),
): PublishState {
  if (
    target !== 'pending' &&
    target !== 'publishing' &&
    target !== 'published' &&
    target !== 'failed' &&
    target !== 'rejected'
  ) {
    throw new Error(`transitionPublish: 非法 target '${target}'（仅 5 个 PublishStatus 枚举值可用）`);
  }

  const current = getCurrentStatus(recordId, db);

  if (!isLegalPublishTransition(current, target)) {
    throw new InvalidPublishTransitionError(
      `非法 publish 状态转换：${current} → ${target}（trigger=${opts.trigger}）`,
      recordId,
      current,
      target,
    );
  }

  const run = db.transaction(() => {
    const now = new Date().toISOString();
    const sets: string[] = ['status = ?'];
    const params: unknown[] = [target];
    // published 边写 4 列（修零写入者 bug）；published_at 在 published 边恒写（invariant）
    if (target === 'published') {
      sets.push('published_at = ?');
      params.push(now);
      if (opts.publishedUrl !== undefined) {
        sets.push('published_url = ?');
        params.push(opts.publishedUrl);
      }
      if (opts.externalId !== undefined) {
        sets.push('external_id = ?');
        params.push(opts.externalId);
      }
      if (opts.actualPrice !== undefined) {
        sets.push('actual_price = ?');
        params.push(opts.actualPrice);
      }
    }
    params.push(recordId);
    db.prepare(`UPDATE publish_records SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  });

  run();

  return {status: target};
}

/**
 * 安全转换：失败分支专用（对齐 safeTransitionTask / safeTransition 风格）。
 * 任何错误（record 不存在 / 非法转换）都吞掉只 log，保证调用方（handler catch /
 * reaper）的原始错误不被状态机二次失败掩盖。
 */
export function safeTransitionPublish(
  recordId: number,
  target: PublishStatus,
  opts: PublishTransitionOptions,
  db: ReturnType<typeof getDb> = getDb(),
): void {
  try {
    transitionPublish(recordId, target, opts, db);
  } catch (err) {
    console.warn(
      `[safeTransitionPublish] publish_record ${recordId} 转 ${target} 失败：`,
      (err as Error).message,
    );
  }
}

/**
 * 失败终态便捷方法（publish:execute 异常 / reaper 兜底）。
 *
 * 等价于 `safeTransitionPublish(recordId, 'failed', {trigger})`。
 */
export function markPublishFailed(
  recordId: number,
  reason: string,
  trigger: string,
  db: ReturnType<typeof getDb> = getDb(),
): void {
  // reason 仅用于日志（对齐 markTaskFailed 写 current_objective，但 publish_records
  // 无对应文本列，故只 log 不落库）。
  if (reason) {
    console.warn(`[markPublishFailed] record ${recordId} 失败原因：${reason}`);
  }
  safeTransitionPublish(recordId, 'failed', {trigger}, db);
}

// ── 编排方法（#125 Q1/Q3：tool 与 IPC handler 共用的 service 层 seam） ──────────

/** 渠道定义（与 IPC PublishPlanInput.channels 同构）。 */
export interface PublishChannel {
  name: string;
  platform: string;
  channelType?: string;
}

/**
 * 制定发布计划（#125 Q1/Q3 service seam）。
 *
 * INSERT pending publish_records，每渠道 1 条；返回新建 record IDs。
 * PublishAgent publish_plan 工具与 publish:plan IPC handler 都调它，避免逻辑双写。
 *
 * @param artifactId 待发布的文章 artifact ID
 * @param projectId 项目 ID
 * @param channels 渠道列表（1 条 record = 1 渠道）
 * @param db 测试注入 seam
 */
export function planPublish(
  artifactId: number,
  projectId: number,
  channels: PublishChannel[],
  db: ReturnType<typeof getDb> = getDb(),
): number[] {
  const insert = db.prepare(
    `INSERT INTO publish_records (
       artifact_id, project_id, platform, channel_name, channel_type,
       status, created_at
     ) VALUES (?, ?, ?, ?, ?, 'pending', datetime('now'))`,
  );
  const recordIds: number[] = [];
  for (const channel of channels) {
    const result = insert.run(
      artifactId,
      projectId,
      channel.platform,
      channel.name,
      channel.channelType ?? null,
    );
    recordIds.push(Number(result.lastInsertRowid));
  }
  return recordIds;
}

/**
 * 触发可见性检测（#125 Q3 fire-and-forget seam）。
 *
 * 读 publish_record 拿 projectId/artifactId → createPendingCheck（status='checking'）
 * + void executeCheck(...).catch(log)。published 转换与 visibility:check IPC 共用此
 * 路径，避免三处重复（参照 reaper.redispatchIpcTask 模式）。
 *
 * 不阻塞调用方；visibility 失败不回滚 published。
 *
 * @returns 新建的 pending check ID（UI 可立即轮询 status 列）；publish_record 不
 *   存在时返回 null。
 */
export function kickVisibility(
  recordId: number,
  publishedUrl: string,
  query?: string,
  db: ReturnType<typeof getDb> = getDb(),
): number | null {
  const record = db
    .prepare('SELECT project_id, artifact_id FROM publish_records WHERE id = ?')
    .get(recordId) as {project_id: number; artifact_id: number | null} | undefined;
  if (!record) {
    console.warn(`[kickVisibility] publish_record ${recordId} 不存在，跳过 visibility`);
    return null;
  }
  const opts = {
    projectId: record.project_id,
    publishRecordId: recordId,
    artifactId: record.artifact_id ?? undefined,
    publishedUrl,
    query,
  };
  // 动态 import 避免循环依赖（visibilityChecker → modelRouter → ... 不依赖本模块，
  // 但保持动态 import 习惯对齐 reaper.redispatchIpcTask）。
  let checkId: number | null = null;
  void import('../visibilityChecker.ts')
    .then(({createPendingCheck, executeCheck}) => {
      checkId = createPendingCheck(opts, db);
      return executeCheck(checkId, opts, db);
    })
    .catch((err) => {
      console.error(
        `[kickVisibility] fire-and-forget visibility 失败（record=${recordId}）：`,
        err,
      );
    });
  // 注意：checkId 在动态 import resolve 前为 null。调用方需要立即拿到 ID 时
  // 应改用 createPendingCheck + executeCheck 直接调用（visibility:check IPC 这么做）。
  return checkId;
}

/**
 * 执行发布（#125 Q1/Q3 service seam + T7/#130 channel_type 分流）。
 *
 * 两条路径：
 *   1. **有 publisher**（channel_type 命中 publisherRegistry，如 chaojimeijie）：
 *      读 publish_record 拿 artifact_id/project_id/title → 调 publisher.publish()
 *      全权负责产 URL/建订单/转状态（pending → publishing）。可见性检测等轮询命中
 *      status=4 转 published 后才触发（由 poller 调 kickVisibility）。本函数返回
 *      {status: 'publishing'}，订单仍在异步推进。
 *   2. **无 publisher**（legacy：caller-supplied URL，占位或远端 CMS 回执）：
 *      transitionPublish('published') 写 4 列 + kickVisibility fire-and-forget，
 *      返回 {status: 'published'}。T5 旧行为不变。
 *
 * PublishAgent publish_execute 工具与 publish:execute IPC handler 都调它。
 *
 * @returns 转换后的状态（publisher 路径返回 'publishing'，legacy 返回 'published'）
 */
export async function executePublish(
  input: {
    publishRecordId: number;
    /** legacy 路径必填；publisher 路径忽略（publisher 自己产 URL）。 */
    publishedUrl?: string;
    externalId?: string;
    actualPrice?: number;
  },
  db: ReturnType<typeof getDb> = getDb(),
): Promise<PublishState> {
  // 读 publish_record 判断 channel_type 是否有 publisher
  const record = db
    .prepare('SELECT artifact_id, project_id, channel_type, publish_title FROM publish_records WHERE id = ?')
    .get(input.publishRecordId) as
    | {artifact_id: number | null; project_id: number; channel_type: string | null; publish_title: string | null}
    | undefined;

  // 懒 import 避免循环依赖（publisherRegistry → chaojimeijiePublisher → 本模块）
  const {getPublisher} = await import('./publisherRegistry.ts');
  const publisher = await getPublisher(record?.channel_type);

  if (publisher && record && record.artifact_id !== null) {
    // publisher 路径：委托 publisher 全权编排
    await publisher.publish({
      publishRecordId: input.publishRecordId,
      artifactId: record.artifact_id,
      projectId: record.project_id,
      title: record.publish_title ?? `article-${record.artifact_id}`,
    });
    // publisher 内部已 transitionPublish(publishing)；可见性留待 poller 转 published 后触发
    return {status: 'publishing'};
  }

  // legacy 路径：caller-supplied URL（必填）
  if (!input.publishedUrl) {
    throw new Error(
      `executePublish: legacy 路径需 publishedUrl，或为 channel_type=${record?.channel_type} 注册 publisher`,
    );
  }
  transitionPublish(
    input.publishRecordId,
    'published',
    {
      trigger: 'publish_execute',
      publishedUrl: input.publishedUrl,
      externalId: input.externalId,
      actualPrice: input.actualPrice,
    },
    db,
  );
  kickVisibility(input.publishRecordId, input.publishedUrl, undefined, db);
  return {status: 'published'};
}
