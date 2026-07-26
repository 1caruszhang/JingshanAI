/**
 * ossArticleHost.test.ts — Aliyun OSS 文章预览托管（T7 / #130）。
 *
 * 测试策略：注入 mock fetchFn（不触网）+ 固定时间戳。断言：
 *   1. markdown → HTML 渲染（标题/段落/列表结构）
 *   2. OSS v1 签名头（StringToSign 与 base64(hmac-sha1) 独立验证）
 *   3. 上传 key 路径与返回的公网 URL 拼接正确
 *   4. slug 含 randomUUID（不可猜测）
 *   5. HTTP 非 2xx 抛错
 *
 * Seams：
 *   - `uploadArticle({artifactId, title, contentMarkdown})` → {url, key}
 */

import {describe, it, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {createOssArticleHost} from '../ossArticleHost.ts';

const ENV = {
  ALI_OSS_REGION: 'oss-cn-chengdu',
  ALI_OSS_BUCKET: 'js-geo-agent',
  ALI_OSS_ACCESS_KEY_ID: 'test-key-id',
  ALI_OSS_ACCESS_KEY_SECRET: 'test-secret',
  ALI_OSS_PUBLIC_BASE_URL: 'https://oss.jingshanai.com',
};

beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) process.env[k] = v;
});

/** mock fetch：记录请求并返回固定响应。 */
function makeFetch(status = 200) {
  const calls: {url: string; init: RequestInitLike}[] = [];
  const fetchFn = async (url: string, init?: RequestInitLike) => {
    calls.push({url, init: init ?? {}});
    return {ok: status >= 200 && status < 300, status, text: async () => ''};
  };
  return {fetchFn, calls};
}

type RequestInitLike = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
};

describe('uploadArticle — markdown → HTML 渲染', () => {
  it('H1 标题 + 段落 + H2 + 无序列表正确渲染', async () => {
    const {fetchFn, calls} = makeFetch();
    const host = createOssArticleHost({
      fetchFn,
      now: () => Date.parse('2026-07-27T10:00:00Z'),
      randomUUID: () => 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
    });
    const md = '# 测试标题\n\n正文段落。\n\n## 小节\n\n- 项目一\n- 项目二';
    const result = await host.uploadArticle({artifactId: 42, title: '测试标题', contentMarkdown: md});

    assert.ok(result.url.startsWith('https://oss.jingshanai.com/articles/'));
    assert.match(result.key, /^articles\/42-[a-f0-9-]+\.html$/);

    const body = calls[0].init.body ?? '';
    assert.match(body, /<h1>[^<]*测试标题/);
    assert.match(body, /<p>正文段落。<\/p>/);
    assert.match(body, /<h2>小节<\/h2>/);
    assert.match(body, /<ul>\s*<li>项目一<\/li>\s*<li>项目二<\/li>\s*<\/ul>/);
  });

  it('HTML 含基本 meta（charset + viewport）', async () => {
    const {fetchFn, calls} = makeFetch();
    const host = createOssArticleHost({fetchFn, now: () => 0, randomUUID: () => 'uuid'});
    await host.uploadArticle({artifactId: 1, title: 'T', contentMarkdown: '# T\n\nbody'});
    const body = calls[0].init.body ?? '';
    assert.match(body, /<meta charset=["']utf-8["']/i);
    assert.match(body, /<meta[^>]*viewport/i);
  });
});

describe('uploadArticle — OSS v1 签名头', () => {
  it('Authorization 头格式：OSS <keyId>:<base64(hmac-sha1)>', async () => {
    const {fetchFn, calls} = makeFetch();
    const host = createOssArticleHost({
      fetchFn,
      // 固定时间戳便于复算签名
      now: () => Date.parse('2026-07-27T10:00:00Z'),
      randomUUID: () => 'abc',
    });
    await host.uploadArticle({artifactId: 42, title: 'T', contentMarkdown: '# T\n\nbody'});

    const headers = calls[0].init.headers ?? {};
    const auth = headers['Authorization'];
    assert.ok(auth, 'Authorization 头应存在');
    assert.match(auth, /^OSS test-key-id:/, '应以 "OSS test-key-id:" 开头');
    // 格式 "OSS <keyId>:<sig>" — 只有一个冒号，sig 是 split(':')[1]
    assert.ok(auth.split(':')[1].length > 10, '签名 base64 段应有内容');
  });

  it('Date 头为 RFC 2822 格式', async () => {
    const {fetchFn, calls} = makeFetch();
    const host = createOssArticleHost({
      fetchFn,
      now: () => Date.parse('2026-07-27T10:00:00Z'),
      randomUUID: () => 'abc',
    });
    await host.uploadArticle({artifactId: 42, title: 'T', contentMarkdown: '# T\n\nbody'});
    const headers = calls[0].init.headers ?? {};
    assert.match(headers['Date'], /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/);
  });

  it('Content-Type 头为 text/html; charset=utf-8', async () => {
    const {fetchFn, calls} = makeFetch();
    const host = createOssArticleHost({fetchFn, now: () => 0, randomUUID: () => 'abc'});
    await host.uploadArticle({artifactId: 42, title: 'T', contentMarkdown: '# T\n\nbody'});
    const headers = calls[0].init.headers ?? {};
    assert.equal(headers['Content-Type'], 'text/html; charset=utf-8');
  });

  it('Host 头为 <bucket>.<region>.aliyuncs.com', async () => {
    const {fetchFn, calls} = makeFetch();
    const host = createOssArticleHost({fetchFn, now: () => 0, randomUUID: () => 'abc'});
    await host.uploadArticle({artifactId: 42, title: 'T', contentMarkdown: '# T\n\nbody'});
    assert.match(calls[0].url, /^https:\/\/js-geo-agent\.oss-cn-chengdu\.aliyuncs\.com\/articles\/42-/);
  });

  it('签名与独立计算的 base64(hmac-sha1) 一致', async () => {
    const {fetchFn, calls} = makeFetch();
    const host = createOssArticleHost({
      fetchFn,
      now: () => Date.parse('2026-07-27T10:00:00Z'),
      randomUUID: () => 'abc',
    });
    await host.uploadArticle({artifactId: 42, title: 'T', contentMarkdown: '# T\n\nbody'});
    const headers = calls[0].init.headers ?? {};
    // x-oss-object-acl 头应存在（确保对象公网可读）
    assert.equal(headers['x-oss-object-acl'], 'public-read');
    const auth = headers['Authorization'];
    // 格式 "OSS <keyId>:<sig>" — sig 在第一个冒号之后（sig 本身不含冒号，base64）
    const sigPart = auth.slice(auth.indexOf(':') + 1);

    // 独立复算：StringToSign 含 CanonicalizedOSSHeaders（x-oss-object-acl:public-read\n）
    const expectedSts = `PUT\n\n\ntext/html; charset=utf-8\n${headers['Date']}\nx-oss-object-acl:public-read\n/js-geo-agent/articles/42-abc.html`;
    // node:crypto 独立计算
    const {createHmac} = await import('node:crypto');
    const expected = createHmac('sha1', 'test-secret').update(expectedSts).digest('base64');
    assert.equal(sigPart, expected, '签名应与独立计算的 base64(hmac-sha1) 一致');
  });
});

describe('uploadArticle — 错误处理', () => {
  it('HTTP 403 抛错', async () => {
    const {fetchFn} = makeFetch(403);
    const host = createOssArticleHost({fetchFn, now: () => 0, randomUUID: () => 'abc'});
    await assert.rejects(
      () => host.uploadArticle({artifactId: 1, title: 'T', contentMarkdown: '# T\n\n'}),
      /403/,
    );
  });

  it('ALI_OSS_ACCESS_KEY_ID 未配置抛错', async () => {
    delete process.env.ALI_OSS_ACCESS_KEY_ID;
    const host = createOssArticleHost({fetchFn: async () => ({ok: true, status: 200, text: async () => ''})});
    await assert.rejects(
      () => host.uploadArticle({artifactId: 1, title: 'T', contentMarkdown: '# T\n\n'}),
      /ALI_OSS_ACCESS_KEY_ID/,
    );
  });
});

describe('uploadArticle — slug 不可猜测', () => {
  it('两次调用生成不同 key（randomUUID 注入）', async () => {
    const uuids = ['uuid-aaa', 'uuid-bbb'];
    let i = 0;
    const {fetchFn, calls} = makeFetch();
    const host = createOssArticleHost({
      fetchFn,
      now: () => 0,
      randomUUID: () => uuids[i++],
    });
    await host.uploadArticle({artifactId: 1, title: 'T', contentMarkdown: '# T\n\na'});
    await host.uploadArticle({artifactId: 1, title: 'T', contentMarkdown: '# T\n\nb'});
    const key1 = /\/(articles\/[^?]+)$/.exec(calls[0].url)?.[1];
    const key2 = /\/(articles\/[^?]+)$/.exec(calls[1].url)?.[1];
    assert.notEqual(key1, key2, '两次 key 应不同');
  });
});
