/**
 * chaojimeijieWeMediaPublisher.ts — 超级媒介自媒体 publisher 编排。
 *
 * 实现 IPublisher 接口（与 chaojimeijiePublisher 平行），编排 /we-media/order 链路：
 *   1. 读 agent_artifacts.content（markdown）
 *   2. OSS 上传得 previewUrl（自媒体 content 字段同样需要 URL 格式）
 *   3. client.listWeMediaResources → selectWeMediaResource 选资源（确定性硬筛 + price ASC）
 *   4. client.createWeMediaOrder 得 partnerSn（3 个独有订单参数用默认值）
 *   5. transitionPublish(publishing) 写 order_sn / resource_id / preview_url
 *
 * 与新闻媒体 publisher 的差异：
 *   - 调 /we-media/resource + /we-media/order（而非 /media/*）
 *   - 订单有 3 个独有必填参数 publishForm/publishType/accountRule（doc L324-326），
 *     本轮用默认值（publishForm=1 图文发布，publishType=1 图文，accountRule=3 不允许换号），
 *     不开放给前端 UI；后续如需可扩 PublishInput 透传。
 *   - 资源硬筛无 recordSituation（自媒体不包收录），只看 status=2 + price<=maxPrice。
 *   - 排序键：price ASC + publishedRate DESC（自媒体无 pcWeight）。
 *
 * 状态语义同新闻媒体：创建订单后保持 publishing（订单异步，需 poller 命中 status=4 才转 published）。
 * 任一步失败 → markPublishFailed。所有依赖注入 seam，单测无网无 LLM。
 *
 * 设计权威：超级媒介api通用说明.md §/we-media/order；与 chaojimeijiePublisher.ts 平行。
 */

import {getDb} from '../../../db/connection.ts';
import {transitionPublish, markPublishFailed} from '../publishWorkflowService.ts';
import {createChaojimeijieClient, type WeMediaResource} from './client.ts';
import {createOssArticleHost} from '../ossArticleHost.ts';
import {RESOURCE_STATUS} from './enums.ts';
import type {IPublisher, PublishInput, PublishResult} from './chaojimeijiePublisher.ts';

// ── 自媒体订单参数默认值（doc L324-326） ──────────────────────────────────────
// 本轮不开放给前端 UI，用最保守安全的默认值。后续如需可扩 PublishInput 透传。
/** 发布形式：1=图文发布。 */
export const DEFAULT_WE_MEDIA_PUBLISH_FORM = 1;
/** 发布类型：1=图文（与 OSS 预览页内容形态一致）。 */
export const DEFAULT_WE_MEDIA_PUBLISH_TYPE = 1;
/** 发布规则：3=不允许换号发布（最严格，避免账号质量不可控）。 */
export const DEFAULT_WE_MEDIA_ACCOUNT_RULE = 3;

/** 自媒体选择上下文（文章侧信息）。 */
export interface WeMediaSelectionContext {
  /** 文章标题。 */
  title: string;
  /** 项目行业（自媒体有 industryCategory 字段，可作软匹配；本轮先用 price 硬筛）。 */
  industry?: string;
  /** 单订单预算上限。 */
  maxPrice: number;
}

/**
 * 自媒体硬筛：status=2（已通过）+ price<=maxPrice。
 *
 * 自媒体无 record_situation（不包收录），硬筛维度比新闻媒体少一项。
 * status 用 RESOURCE_STATUS.APPROVED 常量对齐新闻媒体。
 */
export function hardFilterWeMedia(
  resources: WeMediaResource[],
  ctx: WeMediaSelectionContext,
): WeMediaResource[] {
  return resources.filter((r) => {
    if (r.status !== RESOURCE_STATUS.APPROVED) return false;
    if (r.price > ctx.maxPrice) return false;
    return true;
  });
}

/** 预排序：price ASC, publishedRate DESC（null 视为 0；自媒体无 pcWeight）。 */
function preSortWeMedia(resources: WeMediaResource[]): WeMediaResource[] {
  return [...resources].sort((a, b) => {
    if (a.price !== b.price) return a.price - b.price;
    const ra = a.publishedRate ?? 0;
    const rb = b.publishedRate ?? 0;
    return rb - ra;
  });
}

/**
 * 自媒体确定性选择：硬筛 + 预排，取第一名。
 *
 * 不走 LLM（与新闻媒体 selectResource 不同）—— MVP 阶段自媒体分发场景少，
 * 硬筛 + price ASC 已足够；后续若需精排可仿 resourceSelector 加 LLM 层。
 *
 * @returns 选中的资源，或 null（硬筛后空集）。
 */
export function selectWeMediaResource(
  resources: WeMediaResource[],
  ctx: WeMediaSelectionContext,
): WeMediaResource | null {
  const filtered = hardFilterWeMedia(resources, ctx);
  if (filtered.length === 0) return null;
  return preSortWeMedia(filtered)[0];
}

/** 注入的依赖（测试 mock / 生产默认值）。 */
export interface ChaojimeijieWeMediaPublisherDeps {
  db?: ReturnType<typeof getDb>;
  /** HTTP 客户端（默认 createChaojimeijieClient）。 */
  client?: {
    listWeMediaResources(opts?: {page?: number; size?: number}): Promise<{total: number; items: WeMediaResource[]}>;
    createWeMediaOrder(input: {
      sn: string;
      resourceId: number;
      title: string;
      content: string;
      publishForm: number;
      publishType: number;
      accountRule: number;
    }): Promise<{partnerSn: string}>;
  };
  /** OSS 文章托管（默认 createOssArticleHost）。 */
  host?: {
    uploadArticle(input: {artifactId: number; title: string; contentMarkdown: string}): Promise<{url: string; key: string}>;
  };
  /** 资源选择器（默认 selectWeMediaResource）。 */
  selectResource?: (
    resources: WeMediaResource[],
    ctx: WeMediaSelectionContext,
  ) => WeMediaResource | null;
  /** 测试注入固定 uuid。 */
  randomUUID?: () => string;
}

/** 读 agent_artifacts.content（markdown）。复用新闻媒体 publisher 的同款实现。 */
function readArtifactContent(
  artifactId: number,
  db: ReturnType<typeof getDb>,
): string {
  const row = db
    .prepare('SELECT content FROM agent_artifacts WHERE id = ?')
    .get(artifactId) as {content: string | null} | undefined;
  if (!row || row.content === null || row.content.trim().length === 0) {
    throw new Error(`artifact ${artifactId} 无 content（markdown 正文缺失）`);
  }
  return row.content;
}

/**
 * 生成自媒体代理商订单号 sn（与新闻媒体区分前缀，便于日志/排查）。
 *
 * 格式：chaojimeijie-we-media-<recordId>-<uuid>，保证唯一且 ≤64。
 */
export function makeWeMediaOrderSn(recordId: number, uuid: string): string {
  const sn = `chaojimeijie-we-media-${recordId}-${uuid}`;
  return sn.length > 64 ? sn.slice(0, 64) : sn;
}

/**
 * 创建自媒体 publisher。
 *
 * 生产用法：`createChaojimeijieWeMediaPublisher()`。
 * 测试用法：`createChaojimeijieWeMediaPublisher({db, client, host, selectResource, randomUUID})`。
 */
export function createChaojimeijieWeMediaPublisher(
  deps: ChaojimeijieWeMediaPublisherDeps = {},
): IPublisher {
  const db = deps.db ?? getDb();
  const client = deps.client ?? createChaojimeijieClient();
  const host = deps.host ?? createOssArticleHost();
  const selectRes = deps.selectResource ?? selectWeMediaResource;
  const randomUUID = deps.randomUUID ?? (() => globalThis.crypto.randomUUID());

  return {
    channelType: 'chaojimeijie-we-media',

    async publish(input: PublishInput): Promise<PublishResult> {
      const {publishRecordId, artifactId, projectId, title} = input;
      const maxPrice = Number(process.env.AUTO_PUBLISH_MAX_PRICE ?? '40');

      try {
        // 1. 读 article content
        const contentMarkdown = readArtifactContent(artifactId, db);

        // 2. OSS 上传得 previewUrl
        const {url: previewUrl} = await host.uploadArticle({
          artifactId,
          title,
          contentMarkdown,
        });

        // 3. 浏览资源 + 选资源（确定性，无 LLM）
        void projectId; // 自媒体硬筛暂不用 industry（selectWeMediaResource 只看 status+price）
        const {items} = await client.listWeMediaResources({page: 1, size: 200});
        const selected = selectRes(items, {title, maxPrice});
        if (!selected) {
          throw new Error(`自媒体无可用资源（硬筛后空集，maxPrice=${maxPrice}）`);
        }

        // 4. 先转状态 pending → publishing + 写 order_sn/resource_id/preview_url
        //    （顺序保证同新闻媒体 publisher：createOrder 失败时 record 已 publishing，
        //     catch 走 markPublishFailed；createOrder 是付费不可逆操作，必须后置）
        const orderSn = makeWeMediaOrderSn(publishRecordId, randomUUID());
        transitionPublish(
          publishRecordId,
          'publishing',
          {trigger: 'chaojimeijie_we_media_order_creating'},
          db,
        );
        db.prepare(
          `UPDATE publish_records
             SET order_sn = ?, resource_id = ?, preview_url = ?
           WHERE id = ?`,
        ).run(orderSn, selected.id, previewUrl, publishRecordId);

        // 5. 创建自媒体订单（3 个独有参数用默认值）
        const {partnerSn} = await client.createWeMediaOrder({
          sn: orderSn,
          resourceId: selected.id,
          title,
          content: previewUrl,
          publishForm: DEFAULT_WE_MEDIA_PUBLISH_FORM,
          publishType: DEFAULT_WE_MEDIA_PUBLISH_TYPE,
          accountRule: DEFAULT_WE_MEDIA_ACCOUNT_RULE,
        });

        return {partnerSn, orderSn, previewUrl, resourceId: selected.id};
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        markPublishFailed(publishRecordId, reason, 'chaojimeijie_we_media_publish_error', db);
        throw err;
      }
    },
  };
}
