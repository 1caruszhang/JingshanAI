/**
 * chaojimeijieWeMediaPublisher.test.ts — 超级媒介自媒体 publisher 编排测试。
 *
 * 测试策略对齐 chaojimeijiePublisher.test.ts：注入 mock deps（client / host / selector /
 * db / randomUUID），不触网/不触 OSS/不触 LLM。验证：
 *   1. 读 agent_artifacts 拿 content
 *   2. OSS 上传得 previewUrl
 *   3. client.listWeMediaResources → selectWeMediaResource（mock selector 简化）
 *   4. client.createWeMediaOrder 拿 partnerSn（3 个独有参数用默认值）
 *   5. transitionPublish(publishing) 写 order_sn / resource_id / preview_url
 *   6. 任一步失败 → markPublishFailed
 *
 * 与新闻媒体 publisher 测试的差异：
 *   - client 方法名不同（listWeMediaResources / createWeMediaOrder）
 *   - selector 同步签名（自媒体 selectWeMediaResource 不走 LLM）
 *   - 订单 sn 前缀 'chaojimeijie-we-media-'
 */

import {describe, it, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {
  createChaojimeijieWeMediaPublisher,
  selectWeMediaResource,
  hardFilterWeMedia,
  DEFAULT_WE_MEDIA_PUBLISH_FORM,
  DEFAULT_WE_MEDIA_PUBLISH_TYPE,
  DEFAULT_WE_MEDIA_ACCOUNT_RULE,
} from '../chaojimeijieWeMediaPublisher.ts';
import {RESOURCE_STATUS} from '../enums.ts';
import type {WeMediaResource} from '../client.ts';

// ── mock db ──────────────────────────────────────────────────────────────────

interface MockState {
  publishStatus: string;
  artifactContent: string | null;
  orderSn: string | null;
  resourceId: number | null;
  previewUrl: string | null;
}

function makeDb(state: MockState) {
  return {
    state,
    prepare(sql: string) {
      return {
        get: (..._args: unknown[]) => {
          if (/SELECT content FROM agent_artifacts/.test(sql)) {
            return state.artifactContent === null ? undefined : {content: state.artifactContent};
          }
          if (/SELECT status FROM publish_records/.test(sql)) {
            return {status: state.publishStatus};
          }
          return undefined;
        },
        all: () => [] as unknown[],
        run: (...args: unknown[]) => {
          if (/UPDATE publish_records/.test(sql)) {
            const setClause = sql.split('WHERE')[0];
            const cols: string[] = [];
            const re = /(\w+)\s*=\s*\?/g;
            let m: RegExpExecArray | null;
            while ((m = re.exec(setClause)) !== null) cols.push(m[1]);
            let idx = 0;
            for (const col of cols) {
              const v = args[idx++];
              if (col === 'status') state.publishStatus = v as string;
              else if (col === 'order_sn') state.orderSn = v as string;
              else if (col === 'resource_id') state.resourceId = v as number;
              else if (col === 'preview_url') state.previewUrl = v as string;
            }
            return {changes: 1};
          }
          return {changes: 0};
        },
      };
    },
    transaction<T>(fn: () => T): () => T {
      return () => fn();
    },
  } as unknown as ReturnType<typeof import('../../../../db/connection').getDb>;
}

// ── mock deps ────────────────────────────────────────────────────────────────

function makeMocks(state: MockState) {
  const db = makeDb(state);
  const calls: string[] = [];

  const client = {
    listWeMediaResources: async () => {
      calls.push('listWeMediaResources');
      return {
        total: 1,
        items: [{id: 777, name: '腾讯号-科技', price: 25, status: 2, platform: 1, fansNumber: 4}],
      };
    },
    createWeMediaOrder: async (input: {
      sn: string;
      resourceId: number;
      title: string;
      content: string;
      publishForm: number;
      publishType: number;
      accountRule: number;
    }) => {
      calls.push(
        `createWeMediaOrder(sn=${input.sn}, resourceId=${input.resourceId}, form=${input.publishForm}, type=${input.publishType}, rule=${input.accountRule})`,
      );
      return {partnerSn: 'WM-' + input.sn};
    },
  };

  const host = {
    uploadArticle: async (input: {artifactId: number; title: string; contentMarkdown: string}) => {
      calls.push(`uploadArticle(artifactId=${input.artifactId})`);
      return {url: 'https://oss.jingshanai.com/articles/42-abc.html', key: 'articles/42-abc.html'};
    },
  };

  const selector = (resources: WeMediaResource[]) => {
    calls.push('selectWeMediaResource');
    return resources[0] ?? null;
  };

  return {db, client, host, selector, calls};
}

const ENV = {
  AUTO_PUBLISH_MAX_PRICE: '40',
};

beforeEach(() => {
  process.env.AUTO_PUBLISH_MAX_PRICE = ENV.AUTO_PUBLISH_MAX_PRICE;
});

// ── publish 编排 ─────────────────────────────────────────────────────────────

describe('we-media publish — 成功路径', () => {
  it('读 artifact → OSS 上传 → 选资源 → 建订单（默认参数）→ 转 publishing 写 3 列', async () => {
    const state: MockState = {
      publishStatus: 'pending',
      artifactContent: '# 测试\n\n正文',
      orderSn: null,
      resourceId: null,
      previewUrl: null,
    };
    const {db, client, host, selector, calls} = makeMocks(state);
    const publisher = createChaojimeijieWeMediaPublisher({
      db,
      client,
      host,
      selectResource: selector,
      randomUUID: () => 'wm-order-001',
    });

    const result = await publisher.publish({publishRecordId: 1, artifactId: 42, projectId: 7, title: '测试标题'});

    // 编排顺序（与新闻媒体一致，仅方法名不同）
    assert.deepEqual(calls, [
      'uploadArticle(artifactId=42)',
      'listWeMediaResources',
      'selectWeMediaResource',
      `createWeMediaOrder(sn=chaojimeijie-we-media-1-wm-order-001, resourceId=777, form=${DEFAULT_WE_MEDIA_PUBLISH_FORM}, type=${DEFAULT_WE_MEDIA_PUBLISH_TYPE}, rule=${DEFAULT_WE_MEDIA_ACCOUNT_RULE})`,
    ]);

    // DB 写点
    assert.equal(state.publishStatus, 'publishing');
    assert.equal(state.orderSn, 'chaojimeijie-we-media-1-wm-order-001');
    assert.equal(state.resourceId, 777);
    assert.equal(state.previewUrl, 'https://oss.jingshanai.com/articles/42-abc.html');

    // 返回
    assert.equal(result.partnerSn, 'WM-chaojimeijie-we-media-1-wm-order-001');
    assert.equal(result.resourceId, 777);
  });
});

describe('we-media publish — 失败路径', () => {
  it('artifact content 缺失 → markPublishFailed', async () => {
    const state: MockState = {
      publishStatus: 'pending',
      artifactContent: null,
      orderSn: null,
      resourceId: null,
      previewUrl: null,
    };
    const {db, client, host, selector} = makeMocks(state);
    const publisher = createChaojimeijieWeMediaPublisher({
      db,
      client,
      host,
      selectResource: selector,
      randomUUID: () => 'x',
    });

    await assert.rejects(() =>
      publisher.publish({publishRecordId: 1, artifactId: 42, projectId: 7, title: 'T'}),
    );
    assert.equal(state.publishStatus, 'failed');
  });

  it('硬筛后无可用资源 → markPublishFailed', async () => {
    const state: MockState = {
      publishStatus: 'pending',
      artifactContent: '# 正文',
      orderSn: null,
      resourceId: null,
      previewUrl: null,
    };
    const db = makeDb(state);
    const client = {
      listWeMediaResources: async () => ({total: 0, items: []}),
      createWeMediaOrder: async () => ({partnerSn: 'should-not-reach'}),
    };
    const host = {
      uploadArticle: async () => ({url: 'https://oss/x', key: 'x'}),
    };
    // 用真实 selectWeMediaResource（硬筛空集 → null）
    const publisher = createChaojimeijieWeMediaPublisher({
      db,
      client,
      host,
      randomUUID: () => 'y',
    });

    await assert.rejects(() =>
      publisher.publish({publishRecordId: 1, artifactId: 42, projectId: 7, title: 'T'}),
    );
    assert.equal(state.publishStatus, 'failed');
  });
});

// ── selectWeMediaResource 纯函数 ─────────────────────────────────────────────

describe('selectWeMediaResource / hardFilterWeMedia', () => {
  const make = (over: Partial<WeMediaResource>): WeMediaResource => ({
    id: 1,
    name: 'x',
    price: 10,
    status: RESOURCE_STATUS.APPROVED,
    ...over,
  });

  it('hardFilter：status≠2 过滤掉', () => {
    const rs = [make({status: 1}), make({status: 3})];
    assert.equal(hardFilterWeMedia(rs, {title: 't', maxPrice: 40}).length, 0);
  });

  it('hardFilter：price>maxPrice 过滤掉', () => {
    const rs = [make({price: 50})];
    assert.equal(hardFilterWeMedia(rs, {title: 't', maxPrice: 40}).length, 0);
  });

  it('hardFilter：status=2 + price≤maxPrice 保留', () => {
    const rs = [make({price: 30})];
    assert.equal(hardFilterWeMedia(rs, {title: 't', maxPrice: 40}).length, 1);
  });

  it('selectWeMediaResource：硬筛空集 → null', () => {
    const rs = [make({status: 1})];
    assert.equal(selectWeMediaResource(rs, {title: 't', maxPrice: 40}), null);
  });

  it('selectWeMediaResource：price ASC + publishedRate DESC 取第一名', () => {
    // 同价时 publishedRate 高的优先；不同价时 price 低的优先
    const rs = [
      make({id: 1, price: 30, publishedRate: 80}),
      make({id: 2, price: 20, publishedRate: 50}),
      make({id: 3, price: 20, publishedRate: 90}),
    ];
    const picked = selectWeMediaResource(rs, {title: 't', maxPrice: 40});
    assert.equal(picked?.id, 3, 'price 20 优先于 30；同价时 publishedRate 90 优先');
  });
});
