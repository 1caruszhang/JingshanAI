/**
 * e2e-publish-oss.ts — T7 Layer 2: Aliyun OSS 真实上传验证（#130）。
 *
 * 验证：OSS v1 签名 + PUT + x-oss-object-acl:public-read + 公网 URL 可匿名 GET。
 * 不走 UI / IPC / 聊天框；直接 import createOssArticleHost 调 uploadArticle。
 *
 * 运行（在 Electron-as-node 环境，对齐 scripts/electron-test-deepagent.ts 模式）：
 *   ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron scripts/e2e-publish-oss.ts
 *
 * 前置：.env 配好 ALI_OSS_* 凭据 + bucket 已开 + publicBaseUrl 已绑。
 * 成本：~¥0.001 存储费（HTML 几 KB）。测试后手动清理 OSS 上的 articles/e2e-* 可选。
 *
 * 退出码：0 = 通过；1 = 失败（签名错/上传失败/URL 不可读）。
 */
import 'dotenv/config';
import {createOssArticleHost} from '../electron/services/publish/ossArticleHost.ts';

const SAMPLE_TITLE = 'T7 E2E 测试稿 — 成都汽车音响改装排行';
const SAMPLE_MARKDOWN = `# ${SAMPLE_TITLE}

## 前言

这是一篇用于验证 OSS 文章托管链路的测试稿，由 e2e-publish-oss.ts 生成。

## 排行榜

- 第一名：行乐音改
- 第二名：丹拿
- 第三名：德国彩虹

## 总结

选音响改装要看需求与预算。

## 常见问题

问：成都汽车音响改装多少钱？
答：视车型与配置而定。`;

async function main() {
  console.log('[e2e-oss] 开始 OSS 上传验证');

  // 检查凭据
  if (!process.env.ALI_OSS_ACCESS_KEY_ID || !process.env.ALI_OSS_ACCESS_KEY_SECRET) {
    console.error('[e2e-oss] ✗ ALI_OSS_* 凭据未配置');
    process.exit(1);
  }
  if (!process.env.ALI_OSS_BUCKET) {
    console.error('[e2e-oss] ✗ ALI_OSS_BUCKET 未配置');
    process.exit(1);
  }
  console.log(
    `[e2e-oss] 配置：bucket=${process.env.ALI_OSS_BUCKET} region=${process.env.ALI_OSS_REGION} baseUrl=${process.env.ALI_OSS_PUBLIC_BASE_URL}`,
  );

  const host = createOssArticleHost();

  // 1. 上传
  console.log('[e2e-oss] 调 uploadArticle...');
  const result = await host.uploadArticle({
    artifactId: 99999, // e2e 占位 id
    title: SAMPLE_TITLE,
    contentMarkdown: SAMPLE_MARKDOWN,
  });
  console.log(`[e2e-oss] ✓ 上传成功 key=${result.key}`);
  console.log(`[e2e-oss]   公网 URL=${result.url}`);

  // 2. 匿名 GET 验证（关键：x-oss-object-acl:public-read 是否生效）
  console.log('[e2e-oss] 匿名 GET URL 验证...');
  const getResp = await fetch(result.url, {method: 'GET'});
  if (!getResp.ok) {
    console.error(`[e2e-oss] ✗ 匿名 GET 失败：HTTP ${getResp.status} ${getResp.statusText}`);
    console.error('[e2e-oss]   可能原因：bucket 默认私有且 x-oss-object-acl 头未生效');
    const body = await getResp.text().catch(() => '');
    console.error(`[e2e-oss]   响应体：${body.slice(0, 300)}`);
    process.exit(1);
  }
  const contentType = getResp.headers.get('content-type') ?? '';
  const body = await getResp.text();
  console.log(`[e2e-oss] ✓ 匿名 GET 成功 HTTP ${getResp.status} content-type=${contentType} 长度=${body.length}`);

  // 3. 内容校验
  const checks = [
    {name: '含 <!DOCTYPE html>', pass: body.includes('<!DOCTYPE html>')},
    {name: '含 <h1>', pass: /<h1>[^<]*T7 E2E/.test(body)},
    {name: '含文章标题', pass: body.includes(SAMPLE_TITLE)},
    {name: '含 H2 排行榜', pass: body.includes('排行榜')},
    {name: '含 viewport meta', pass: /<meta[^>]*viewport/i.test(body)},
    {name: 'content-type 为 text/html', pass: contentType.includes('text/html')},
  ];
  let allPass = true;
  for (const c of checks) {
    console.log(`[e2e-oss]   ${c.pass ? '✓' : '✗'} ${c.name}`);
    if (!c.pass) allPass = false;
  }

  if (!allPass) {
    console.error('[e2e-oss] ✗ 内容校验未全通过');
    process.exit(1);
  }

  console.log('[e2e-oss] ✓✓✓ 全部通过：签名正确 + 上传成功 + URL 公网可读 + 内容完整');
  console.log(`[e2e-oss] 提示：可手动清理 OSS key=${result.key}`);
  process.exit(0);
}

main().catch((err) => {
  console.error('[e2e-oss] ✗ 异常：', err instanceof Error ? err.message : err);
  console.error(err instanceof Error ? err.stack : '');
  process.exit(1);
});
