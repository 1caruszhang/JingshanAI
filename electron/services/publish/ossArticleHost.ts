/**
 * ossArticleHost.ts — Aliyun OSS 文章预览托管（T7 / #130）。
 *
 * 职责：把文章 markdown 渲染为最小 HTML → PUT 到 OSS → 返回公网 URL。
 * 这个 URL 作为超级媒介 /media/order 的 content 字段（必须是公网可达 URL）。
 *
 * OSS 签名：v1（Authorization: OSS <KeyId>:<base64(hmac-sha1)>）。
 *   StringToSign = HTTP-VERB + "\n" + Content-MD5 + "\n" + Content-Type + "\n" +
 *                  Date + "\n" + CanonicalizedOSSHeaders + CanonicalizedResource
 *   MVP 简化：Content-MD5 留空、无 CanonicalizedOSSHeaders、CanonicalizedResource = /<bucket>/<key>
 *
 * markdown→HTML：极简手写渲染（不引依赖），覆盖 GEO 文章常用结构：
 *   # / ## 标题、段落、无序列表、有序列表、链接、加粗。够用即可，复杂样式由 OSS 侧
 *   预览页 CSS 兜底（content 字段只是给编辑预览，不是最终发布页）。
 *
 * 安全：slug 含 randomUUID，避免 key 可猜测导致内容被遍历。bucket 不开放 list 权限。
 *
 * 配置（.env 已 stage）：
 *   ALI_OSS_REGION / ALI_OSS_BUCKET / ALI_OSS_ACCESS_KEY_ID /
 *   ALI_OSS_ACCESS_KEY_SECRET / ALI_OSS_PUBLIC_BASE_URL
 */

import {createHmac} from 'node:crypto';

/** OSS 配置。 */
export interface OssConfig {
  region: string; // 如 oss-cn-chengdu
  bucket: string;
  accessKeyId: string;
  accessKeySecret: string;
  publicBaseUrl: string; // 如 https://oss.jingshanai.com
}

/** fetch 注入 seam。 */
export type FetchFn = (
  url: string,
  init?: {method?: string; headers?: Record<string, string>; body?: string},
) => Promise<{ok: boolean; status: number; text?: () => Promise<string>; json?: () => Promise<unknown>}>;

/** 创建 host 的注入参数。 */
export interface CreateOssHostOpts {
  config?: Partial<OssConfig>;
  fetchFn?: FetchFn;
  /** 测试注入固定时间戳（毫秒）。 */
  now?: () => number;
  /** 测试注入固定 uuid。 */
  randomUUID?: () => string;
}

/** uploadArticle 入参。 */
export interface UploadArticleInput {
  artifactId: number;
  title: string;
  contentMarkdown: string;
}

/** uploadArticle 结果。 */
export interface UploadArticleResult {
  /** 公网访问 URL（content 字段用这个）。 */
  url: string;
  /** OSS object key（如 articles/42-uuid.html）。 */
  key: string;
}

// ── getConfig ────────────────────────────────────────────────────────────────

function getConfig(overrides?: Partial<OssConfig>): OssConfig {
  const accessKeyId = overrides?.accessKeyId ?? process.env.ALI_OSS_ACCESS_KEY_ID;
  const accessKeySecret = overrides?.accessKeySecret ?? process.env.ALI_OSS_ACCESS_KEY_SECRET;
  const region = overrides?.region ?? process.env.ALI_OSS_REGION ?? 'oss-cn-hangzhou';
  const bucket = overrides?.bucket ?? process.env.ALI_OSS_BUCKET ?? '';
  const publicBaseUrl = (overrides?.publicBaseUrl ?? process.env.ALI_OSS_PUBLIC_BASE_URL ?? '').replace(/\/$/, '');
  if (!accessKeyId) throw new Error('ALI_OSS_ACCESS_KEY_ID not configured');
  if (!accessKeySecret) throw new Error('ALI_OSS_ACCESS_KEY_SECRET not configured');
  if (!bucket) throw new Error('ALI_OSS_BUCKET not configured');
  return {region, bucket, accessKeyId, accessKeySecret, publicBaseUrl};
}

// ── markdown → HTML（极简渲染） ──────────────────────────────────────────────

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function renderInline(s: string): string {
  // 加粗 **text** / 链接 [text](url)。先 escape 再做替换，避免注入。
  let out = escapeHtml(s);
  // 链接 [text](url) — url 仅允许 http/https
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>');
  // 加粗 **text**
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  return out;
}

/**
 * 极简 markdown→HTML。支持：H1/H2/H3、段落、无序/有序列表、分隔线。
 * 不支持代码块/表格/嵌套（GEO 文章用不到）。够用于编辑预览。
 */
export function renderMarkdownToHtml(markdown: string, title: string): string {
  const lines = markdown.split(/\r?\n/);
  const blocks: string[] = [];
  let i = 0;
  let listType: 'ul' | 'ol' | null = null;

  const closeList = () => {
    if (listType) {
      blocks.push(`</${listType}>`);
      listType = null;
    }
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed === '') {
      closeList();
      i++;
      continue;
    }

    // H1/H2/H3
    const heading = /^(#{1,3})\s+(.*)$/.exec(trimmed);
    if (heading) {
      closeList();
      const level = heading[1].length;
      blocks.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      i++;
      continue;
    }

    // 无序列表 - / *
    const ulItem = /^[-*]\s+(.*)$/.exec(trimmed);
    if (ulItem) {
      if (listType !== 'ul') {
        closeList();
        blocks.push('<ul>');
        listType = 'ul';
      }
      blocks.push(`<li>${renderInline(ulItem[1])}</li>`);
      i++;
      continue;
    }

    // 有序列表 1. / 2.
    const olItem = /^\d+\.\s+(.*)$/.exec(trimmed);
    if (olItem) {
      if (listType !== 'ol') {
        closeList();
        blocks.push('<ol>');
        listType = 'ol';
      }
      blocks.push(`<li>${renderInline(olItem[1])}</li>`);
      i++;
      continue;
    }

    // 分隔线 ---
    if (/^---+$/.test(trimmed)) {
      closeList();
      blocks.push('<hr/>');
      i++;
      continue;
    }

    // 段落（默认）
    closeList();
    blocks.push(`<p>${renderInline(trimmed)}</p>`);
    i++;
  }
  closeList();

  const body = blocks.join('\n');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>${escapeHtml(title)}</title>
<style>
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB",sans-serif;max-width:760px;margin:40px auto;padding:0 16px;line-height:1.75;color:#1a1a1a}
h1{font-size:1.8em;border-bottom:1px solid #eee;padding-bottom:.3em}
h2{font-size:1.4em;border-bottom:1px solid #eee;padding-bottom:.3em}
img{max-width:100%}
a{color:#0070F3}
@media(prefers-color-scheme:dark){body{background:#0d1117;color:#c9d1d9}a{color:#58a6ff}}
</style>
</head>
<body>
${body}
</body>
</html>`;
}

// ── OSS v1 签名 ──────────────────────────────────────────────────────────────

/** RFC 2822 日期（OSS Date 头要求格式）。 */
function toRfc2822Date(epochMs: number): string {
  const d = new Date(epochMs);
  return d.toUTCString(); // Node toUTCString 输出 RFC 2822 (GMT)
}

/**
 * OSS v1 签名：返回 Authorization 头值。
 *
 * @param canonicalizedOssHeaders 已按字典序排好的 `x-oss-*:value\n` 串（含尾 \n）；
 *        无 x-oss- 头时传空串。
 */
function signOssV1(
  method: string,
  contentType: string,
  date: string,
  canonicalizedOssHeaders: string,
  canonicalizedResource: string,
  config: OssConfig,
): string {
  // Content-MD5 留空（MVP 简化）。
  // StringToSign = method\n + Content-MD5\n + Content-Type\n + Date\n +
  //                CanonicalizedOSSHeaders + CanonicalizedResource
  // CanonicalizedOSSHeaders 为空时，Date\n 后直接接 CanonicalizedResource。
  const stringToSign = `${method}\n\n\n${contentType}\n${date}\n${canonicalizedOssHeaders}${canonicalizedResource}`;
  const sig = createHmac('sha1', config.accessKeySecret).update(stringToSign).digest('base64');
  return `OSS ${config.accessKeyId}:${sig}`;
}

// ── 主入口 ────────────────────────────────────────────────────────────────────

export function createOssArticleHost(opts: CreateOssHostOpts = {}) {
  const fetchFn: FetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
  const now = opts.now ?? Date.now;
  const randomUUID = opts.randomUUID ?? (() => globalThis.crypto.randomUUID());

  return {
    /**
     * 渲染 markdown → HTML，PUT 到 OSS，返回公网 URL。
     *
     * key 格式：articles/<artifactId>-<uuid>.html
     * URL 格式：<publicBaseUrl>/articles/<artifactId>-<uuid>.html
     */
    async uploadArticle(input: UploadArticleInput): Promise<UploadArticleResult> {
      // 懒解析 config（缺失表现为 async rejection）
      const config = getConfig(opts.config);

      const uuid = randomUUID();
      const key = `articles/${input.artifactId}-${uuid}.html`;
      const html = renderMarkdownToHtml(input.contentMarkdown, input.title);

      const contentType = 'text/html; charset=utf-8';
      const date = toRfc2822Date(now());
      const canonicalizedResource = `/${config.bucket}/${key}`;
      // x-oss-object-acl:public-read——让对象本身公网可读（content 字段供编辑预览）。
      // bucket ACL 可能是私有，但单对象 ACL 覆盖 bucket 默认，确保 URL 可匿名 GET。
      // CanonicalizedOSSHeaders 必须按字典序、`key:value\n` 格式参与签名。
      const canonicalizedOssHeaders = 'x-oss-object-acl:public-read\n';
      const authorization = signOssV1(
        'PUT',
        contentType,
        date,
        canonicalizedOssHeaders,
        canonicalizedResource,
        config,
      );

      const host = `${config.bucket}.${config.region}.aliyuncs.com`;
      const url = `https://${host}/${key}`;

      const response = await fetchFn(url, {
        method: 'PUT',
        headers: {
          Authorization: authorization,
          'Content-Type': contentType,
          Date: date,
          'x-oss-object-acl': 'public-read',
        },
        body: html,
      });

      if (!response.ok) {
        const detail = (await response.text?.().catch(() => '')) ?? '';
        throw new Error(
          `OSS PUT 失败: ${response.status} ${key}${detail ? ` — ${detail.slice(0, 200)}` : ''}`,
        );
      }

      // 公网 URL：优先 publicBaseUrl（自定义域名），否则拼 OSS 默认域名
      const publicUrl = config.publicBaseUrl
        ? `${config.publicBaseUrl}/${key}`
        : url;
      return {url: publicUrl, key};
    },
  };
}
