/**
 * chaojimeijiePublisher.ts — 超级媒介 publisher 编排（T7 / #130）。
 *
 * 实现 IPublisher 接口，编排 chaojimeijie 发布链路：
 *   1. 读 agent_artifacts.content（markdown）
 *   2. OSS 上传得 previewUrl（超级媒介 content 字段必需）
 *   3. client.listResources → selectResource 选资源
 *   4. client.createOrder 得 partnerSn
 *   5. transitionPublish(publishing) 写 order_sn / resource_id / preview_url
 *
 * 状态语义：创建订单后保持 publishing（订单异步，需轮询命中 status=4 才转 published，
 * 归 T7-step8 的 poller）。任一步失败 → markPublishFailed。
 *
 * 所有依赖（client/host/selector/db/randomUUID）注入 seam，单测无网无 LLM。
 * publish() 永不静默吞错——失败必抛 + 标 failed，让调用方/用户感知。
 *
 * 设计权威：T5 resolution「真实外部推送留 seam 归 T7」；超级媒介api通用说明.md §/media/order。
 */

import {getDb} from '../../../db/connection.ts';
import {transitionPublish, markPublishFailed} from '../publishWorkflowService.ts';
import {createChaojimeijieClient, type MediaResource} from './client.ts';
import {selectResource} from './resourceSelector.ts';
import {createOssArticleHost} from '../ossArticleHost.ts';

/** publish() 入参（channel-agnostic，所有 publisher 共用）。 */
export interface PublishInput {
  publishRecordId: number;
  artifactId: number;
  projectId: number;
  title: string;
}

/** publish() 成功结果。 */
export interface PublishResult {
  /** 超级媒介订单号（26 位）。 */
  partnerSn: string;
  /** 代理商订单号（轮询用）。 */
  orderSn: string;
  /** OSS 预览 URL（content 字段）。 */
  previewUrl: string;
  /** 选中的资源 id。 */
  resourceId: number;
}

/**
 * Publisher 通用接口（T7 定义，T+ 复用）。
 *
 * 每个 channel_type 对应一个 IPublisher 实现。executePublish 按 channel_type 分流调它。
 */
export interface IPublisher {
  /** 渠道类型标识（如 'chaojimeijie'）。 */
  readonly channelType: string;
  /** 执行发布编排。失败必抛错（调用方负责兜底或已由 publisher 自己 markPublishFailed）。 */
  publish(input: PublishInput): Promise<PublishResult>;
}

/** 注入的依赖（测试 mock / 生产默认值）。 */
export interface ChaojimeijiePublisherDeps {
  db?: ReturnType<typeof getDb>;
  /** HTTP 客户端（默认 createChaojimeijieClient）。 */
  client?: {
    listResources(opts?: {page?: number; size?: number}): Promise<{total: number; items: MediaResource[]}>;
    createOrder(input: {sn: string; resourceId: number; title: string; content: string}): Promise<{partnerSn: string}>;
  };
  /** OSS 文章托管（默认 createOssArticleHost）。 */
  host?: {
    uploadArticle(input: {artifactId: number; title: string; contentMarkdown: string}): Promise<{url: string; key: string}>;
  };
  /** 资源选择器（默认 selectResource）。 */
  selectResource?: (
    resources: MediaResource[],
    ctx: {title: string; industry?: string; maxPrice: number; channelTypes?: number[]},
  ) => Promise<MediaResource | null>;
  /** 测试注入固定 uuid。 */
  randomUUID?: () => string;
  /** 从 project 读 industry（默认查 project_brand_configs.industry）。 */
  getIndustry?: (projectId: number) => string | undefined;
}

/**
 * 生成代理商订单号 sn。
 *
 * 格式：chaojimeijie-<recordId>-<uuid>，保证唯一（recordId + uuid）且 ≤64 字符。
 * 超级媒介 doc：sn 必须唯一且 ≤64。
 */
export function makeOrderSn(recordId: number, uuid: string): string {
  const sn = `chaojimeijie-${recordId}-${uuid}`;
  if (sn.length > 64) {
    // 极端情况（recordId 极大 + 长 uuid）截断 uuid 部分。36 字符 uuid + 前缀足够。
    return sn.slice(0, 64);
  }
  return sn;
}

/** 读 agent_artifacts.content（markdown）。 */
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

/** 读 project_brand_configs.industry（软约束，资源选择参考）。 */
function readIndustry(projectId: number, db: ReturnType<typeof getDb>): string | undefined {
  const row = db
    .prepare('SELECT industry FROM project_brand_configs WHERE project_id = ?')
    .get(projectId) as {industry: string | null} | undefined;
  return row?.industry ?? undefined;
}

/**
 * 创建超级媒介 publisher。
 *
 * 生产用法：`createChaojimeijiePublisher()`（用 .env 配置的真实 deps）。
 * 测试用法：`createChaojimeijiePublisher({db, client, host, selectResource, randomUUID})`。
 */
export function createChaojimeijiePublisher(deps: ChaojimeijiePublisherDeps = {}): IPublisher {
  const db = deps.db ?? getDb();
  const client = deps.client ?? createChaojimeijieClient();
  const host = deps.host ?? createOssArticleHost();
  const selectRes = deps.selectResource ?? selectResource;
  const randomUUID = deps.randomUUID ?? (() => globalThis.crypto.randomUUID());
  const getIndustryFn = deps.getIndustry ?? ((pid: number) => readIndustry(pid, db));

  return {
    channelType: 'chaojimeijie',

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

        // 3. 浏览资源 + 选资源
        const industry = getIndustryFn(projectId);
        const {items} = await client.listResources({page: 1, size: 200});
        const selected = await selectRes(items, {title, industry, maxPrice});
        if (!selected) {
          throw new Error(`无可用资源（硬筛后空集，maxPrice=${maxPrice}）`);
        }

        // 4. 先转状态 pending → publishing + 写 order_sn/resource_id/preview_url，
        //    再调 createOrder。顺序保证：若 createOrder 失败，record 已在 publishing，
        //    catch 走 markPublishFailed（publishing → failed 合法），不会有"外部订单已建
        //    但本地仍 pending"的孤儿订单（createOrder 是付费的不可逆操作，必须后置）。
        //    若状态转换失败（并发改 record），直接抛错，不建订单。
        //    orderSn 在建订单前生成（sn 是 caller 侧唯一 id），写入 DB 后再传给 createOrder。
        const orderSn = makeOrderSn(publishRecordId, randomUUID());
        transitionPublish(
          publishRecordId,
          'publishing',
          {trigger: 'chaojimeijie_order_creating'},
          db,
        );
        // 裸 UPDATE 写 chaojimeijie 三列（合法的非状态机写入，对齐 planPublish 先例——
        // 状态写点走状态机，附加列写点走裸 SQL）。
        db.prepare(
          `UPDATE publish_records
             SET order_sn = ?, resource_id = ?, preview_url = ?
           WHERE id = ?`,
        ).run(orderSn, selected.id, previewUrl, publishRecordId);

        // 5. 创建订单（付费，不可逆）——状态已落 publishing + order_sn 已落库
        const {partnerSn} = await client.createOrder({
          sn: orderSn,
          resourceId: selected.id,
          title,
          content: previewUrl,
        });

        return {partnerSn, orderSn, previewUrl, resourceId: selected.id};
      } catch (err) {
        // 任一步失败 → markPublishFailed（pending/publishing → failed 合法）
        const reason = err instanceof Error ? err.message : String(err);
        markPublishFailed(publishRecordId, reason, 'chaojimeijie_publish_error', db);
        throw err;
      }
    },
  };
}
