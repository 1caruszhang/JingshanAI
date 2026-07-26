/**
 * chaojimeijiePublisher.test.ts — 超级媒介 publisher 编排（T7 / #130）。
 *
 * 测试策略：注入 mock deps（client / host / selector / db / randomUUID），
 * 不触网/不触 OSS/不触 LLM。验证编排顺序与 DB 写点：
 *   1. 读 publish_record + agent_artifacts 拿 content
 *   2. OSS 上传得 previewUrl
 *   3. client.listResources → selectResource（mock selector 简化）
 *   4. client.createOrder 拿 partnerSn
 *   5. transitionPublish(publishing) 写 order_sn / resource_id / preview_url
 *   6. 任一步失败 → markPublishFailed
 *
 * Seams：
 *   - `createChaojimeijiePublisher(deps)` → {publish(input): Promise<PublishResult>}
 *   - `publish(input)`：input = {publishRecordId, dbOverride?}
 */

import {describe, it, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {createChaojimeijiePublisher} from '../chaojimeijiePublisher.ts';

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
          if (/SELECT artifact_id, project_id, channel_type FROM publish_records/.test(sql)) {
            return {artifact_id: 42, project_id: 7, channel_type: 'chaojimeijie'};
          }
          if (/SELECT content FROM agent_artifacts/.test(sql)) {
            return state.artifactContent === null ? undefined : {content: state.artifactContent};
          }
          if (/SELECT status FROM publish_records/.test(sql)) {
            return {status: state.publishStatus};
          }
          if (/SELECT order_sn, resource_id FROM publish_records/.test(sql)) {
            return {order_sn: state.orderSn, resource_id: state.resourceId};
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
    listResources: async () => {
      calls.push('listResources');
      return {
        total: 1,
        items: [{id: 555, name: '新浪网', price: 30, status: 2, recordSituation: 2, channelType: 12}],
      };
    },
    createOrder: async (input: {sn: string; resourceId: number; title: string; content: string}) => {
      calls.push(`createOrder(sn=${input.sn}, resourceId=${input.resourceId})`);
      return {partnerSn: 'CJM-' + input.sn};
    },
    queryOrders: async () => [],
  };

  const host = {
    uploadArticle: async (input: {artifactId: number; title: string; contentMarkdown: string}) => {
      calls.push(`uploadArticle(artifactId=${input.artifactId})`);
      return {url: 'https://oss.jingshanai.com/articles/42-abc.html', key: 'articles/42-abc.html'};
    },
  };

  const selector = async () => {
    calls.push('selectResource');
    return {id: 555, name: '新浪网', price: 30, status: 2} as never;
  };

  return {db, client, host, selector, calls};
}

const ENV = {
  AUTO_PUBLISH_MAX_PRICE: '40',
};

beforeEach(() => {
  process.env.AUTO_PUBLISH_MAX_PRICE = ENV.AUTO_PUBLISH_MAX_PRICE;
});

describe('publish — 成功路径', () => {
  it('读 artifact → OSS 上传 → 选资源 → 建订单 → 转 publishing 写 3 列', async () => {
    const state: MockState = {
      publishStatus: 'pending', // executePublish 入口态（chaojimeijie 不走单独 approve）
      artifactContent: '# 测试\n\n正文',
      orderSn: null,
      resourceId: null,
      previewUrl: null,
    };
    const {db, client, host, selector, calls} = makeMocks(state);
    const publisher = createChaojimeijiePublisher({
      db,
      client,
      host,
      selectResource: selector,
      randomUUID: () => 'order-uuid-001',
    });

    const result = await publisher.publish({publishRecordId: 1, artifactId: 42, projectId: 7, title: '测试标题'});

    // 编排顺序
    assert.deepEqual(calls, [
      'uploadArticle(artifactId=42)',
      'listResources',
      'selectResource',
      'createOrder(sn=chaojimeijie-1-order-uuid-001, resourceId=555)',
    ]);

    // DB 写点
    assert.equal(state.publishStatus, 'publishing', 'pending → publishing（订单创建后等轮询转 published）');
    assert.equal(state.orderSn, 'chaojimeijie-1-order-uuid-001');
    assert.equal(state.resourceId, 555);
    assert.equal(state.previewUrl, 'https://oss.jingshanai.com/articles/42-abc.html');

    // 返回
    assert.equal(result.partnerSn, 'CJM-chaojimeijie-1-order-uuid-001');
    assert.equal(result.previewUrl, 'https://oss.jingshanai.com/articles/42-abc.html');
  });
});

describe('publish — 失败路径', () => {
  it('artifact content 缺失 → markPublishFailed', async () => {
    const state: MockState = {
      publishStatus: 'pending',
      artifactContent: null, // 缺失
      orderSn: null,
      resourceId: null,
      previewUrl: null,
    };
    const {db, client, host, selector} = makeMocks(state);
    const publisher = createChaojimeijiePublisher({db, client, host, selectResource: selector, randomUUID: () => 'x'});

    await assert.rejects(() => publisher.publish({publishRecordId: 1, artifactId: 42, projectId: 7, title: 'T'}));
    assert.equal(state.publishStatus, 'failed');
  });

  it('OSS 上传抛错 → markPublishFailed', async () => {
    const state: MockState = {
      publishStatus: 'pending',
      artifactContent: '# T',
      orderSn: null,
      resourceId: null,
      previewUrl: null,
    };
    const db = makeDb(state);
    const client = {listResources: async () => ({total: 0, items: []}), createOrder: async () => ({partnerSn: ''}), queryOrders: async () => []};
    const host = {uploadArticle: async () => { throw new Error('OSS 403'); }};
    const publisher = createChaojimeijiePublisher({db, client, host, selectResource: async () => null, randomUUID: () => 'x'});

    await assert.rejects(() => publisher.publish({publishRecordId: 1, artifactId: 42, projectId: 7, title: 'T'}), /OSS 403/);
    assert.equal(state.publishStatus, 'failed');
  });

  it('selectResource 返回 null（无可用资源）→ markPublishFailed', async () => {
    const state: MockState = {
      publishStatus: 'pending',
      artifactContent: '# T',
      orderSn: null,
      resourceId: null,
      previewUrl: null,
    };
    const {db, client, host} = makeMocks(state);
    const publisher = createChaojimeijiePublisher({
      db,
      client,
      host,
      selectResource: async () => null, // 无可用资源
      randomUUID: () => 'x',
    });

    await assert.rejects(
      () => publisher.publish({publishRecordId: 1, artifactId: 42, projectId: 7, title: 'T'}),
      /无可用资源/,
    );
    assert.equal(state.publishStatus, 'failed');
  });

  it('createOrder 抛错 → markPublishFailed', async () => {
    const state: MockState = {
      publishStatus: 'pending',
      artifactContent: '# T',
      orderSn: null,
      resourceId: null,
      previewUrl: null,
    };
    const db = makeDb(state);
    const client = {
      listResources: async () => ({total: 1, items: [{id: 555, name: 'x', price: 30, status: 2, recordSituation: 2}]}),
      createOrder: async () => { throw new Error('余额不足'); },
      queryOrders: async () => [],
    };
    const host = {uploadArticle: async () => ({url: 'http://x', key: 'k'})};
    const publisher = createChaojimeijiePublisher({db, client, host, selectResource: async () => ({id: 555} as never), randomUUID: () => 'x'});

    await assert.rejects(
      () => publisher.publish({publishRecordId: 1, artifactId: 42, projectId: 7, title: 'T'}),
      /余额不足/,
    );
    assert.equal(state.publishStatus, 'failed');
  });
});

describe('publish — sn 生成', () => {
  it('sn 格式：chaojimeijie-<recordId>-<uuid>，≤64 字符', async () => {
    const state: MockState = {
      publishStatus: 'pending',
      artifactContent: '# T',
      orderSn: null,
      resourceId: null,
      previewUrl: null,
    };
    const {db, client, host, selector} = makeMocks(state);
    let capturedSn = '';
    const clientWithCapture = {
      ...client,
      createOrder: async (input: {sn: string}) => {
        capturedSn = input.sn;
        return {partnerSn: 'p'};
      },
    };
    const publisher = createChaojimeijiePublisher({
      db,
      client: clientWithCapture,
      host,
      selectResource: selector,
      randomUUID: () => '550e8400-e29b-41d4-a716-446655440000',
    });
    await publisher.publish({publishRecordId: 123, artifactId: 42, projectId: 7, title: 'T'});
    assert.match(capturedSn, /^chaojimeijie-123-550e8400-e29b-41d4-a716-446655440000$/);
    assert.ok(capturedSn.length <= 64, `sn 长度 ${capturedSn.length} 应 ≤64`);
  });
});
