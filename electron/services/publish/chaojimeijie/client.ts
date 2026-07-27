/**
 * client.ts — 超级媒介 HTTP 客户端（T7 / #130）。
 *
 * 三端点（MVP 范围）：
 *   - GET  /media/resource      获取新闻媒体资源（分页）
 *   - POST /media/order         创建新闻媒体订单
 *   - GET  /media/order/query   查询订单状态（按 sn 批量，≤20/批）
 *
 * 认证：每个请求注入 4 个公共参数（appid/timestamp/algorithm/signature），签名走
 * `signer.sign()`。GET → query string；POST → JSON body。timestamp 为当前秒。
 *
 * 设计对齐 DeepSeek/Doubao 既定模式：native fetch + getConfig() 读 env + toError()。
 * fetchFn 注入 seam 供单测 mock（无网）。
 *
 * 设计权威：参考/GEOFlow/api/超级媒介api通用说明.md §获取新闻媒体资源/创建新闻媒体订单/...
 */

import {sign, type SignParams} from './signer.ts';

/** 客户端配置（从 env 读）。 */
export interface ChaojimeijieConfig {
  appid: string;
  secret: string;
  baseUrl: string;
}

/** 依赖注入 seam：fetch 函数（默认 globalThis.fetch；测试注入 mock）。 */
export type FetchFn = (
  url: string,
  init?: {method?: string; headers?: Record<string, string>; body?: string},
) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
}>;

/** 创建客户端的注入参数。 */
export interface CreateClientOpts {
  config?: Partial<ChaojimeijieConfig>;
  /** 测试注入 mock；默认 globalThis.fetch。 */
  fetchFn?: FetchFn;
  /** 测试注入固定时间戳；默认 Date.now()/1000|0。 */
  now?: () => number;
}

// ── 类型：API 响应 ────────────────────────────────────────────────────────────

/** 公共响应 envelope。 */
interface Envelope<T> {
  code: number;
  message: string;
  data: T;
}

/** /media/resource 资源项（关键字段，全量字段见 enums + doc）。 */
export interface MediaResource {
  id: number;
  name: string;
  price: number;
  publishedAvg?: number;
  publishedRate?: number;
  area?: number;
  linkType?: number;
  newsSource?: number;
  channelType?: number;
  publishSpeed?: number;
  entranceLevel?: number;
  specialIndustry?: number;
  recordSituation?: number;
  comprehensivePortal?: number | null;
  pcWeight?: number | null;
  mobileWeight?: number | null;
  canWeekend?: boolean;
  status: number;
  entranceLink?: string | null;
  caseLink?: string;
  remark?: string | null;
}

/** /we-media/resource 资源项（自媒体，字段集与新闻媒体 MediaResource 完全不同）。
 *  字段定义见 超级媒介api通用说明.md L267-291。 */
export interface WeMediaResource {
  id: number;
  name: string;
  entranceLink?: string | null;
  caseLink?: string;
  remark?: string | null;
  price: number;
  videoPrice?: number;
  trendPrice?: number;
  publishedAvg?: number;
  publishedRate?: number;
  platform?: number;
  area?: number;
  industryCategory?: number;
  fansNumber?: number;
  readNumber?: number;
  likeNumber?: number;
  publishDaily?: number;
  isAuthenticated?: boolean;
  isOfficial?: boolean;
  canVideo?: boolean;
  canTrend?: boolean;
  canWeekend?: boolean;
  status: number;
}

/** /media/order/query 订单结果。 */
export interface OrderResult {
  sn: string;
  status: number;
  url: string | null;
  screenshot?: string | null;
  publishedAt?: string | null;
  feedback?: {reason?: string; url?: string; screenshot?: string} | null;
}

/** /media/order 创建订单入参。 */
export interface CreateOrderInput {
  sn: string;
  resourceId: number;
  title: string;
  content: string;
  publishLimited?: string;
  remark?: string;
  owner?: string;
}

/** /media/order 创建订单结果。 */
export interface CreateOrderResult {
  partnerSn: string;
}

/** /we-media/order 创建自媒体订单入参（doc L315-326）。
 *  publish_form/publish_type/account_rule 为自媒体独有必填项。 */
export interface CreateWeMediaOrderInput {
  sn: string;
  resourceId: number;
  title: string;
  /** 内容预览地址（URL 格式，与新闻媒体的富文本 content 语义不同）。 */
  content: string;
  /** 发布形式 1: 图文发布 2: 优先图文，未通过则截图发布。 */
  publishForm: number;
  /** 发布类型 1: 图文 2: 视频 3: 动态。 */
  publishType: number;
  /** 发布规则 2: 只允许更换同类型账号 3: 不允许换号发布。 */
  accountRule: number;
  remark?: string;
  owner?: string;
}

// ── getConfig ────────────────────────────────────────────────────────────────

function getConfig(overrides?: Partial<ChaojimeijieConfig>): ChaojimeijieConfig {
  const appid = overrides?.appid ?? process.env.CHAOJIMEIJIE_APPID;
  const secret = overrides?.secret ?? process.env.CHAOJIMEIJIE_SECRET;
  const baseUrl =
    (overrides?.baseUrl ?? process.env.CHAOJIMEIJIE_API_BASE_URL ?? 'https://vip.chaojimeijie.com/api').replace(/\/$/, '');
  if (!appid) throw new Error('CHAOJIMEIJIE_APPID not configured');
  if (!secret) throw new Error('CHAOJIMEIJIE_SECRET not configured');
  return {appid, secret, baseUrl};
}

// ── 错误 ──────────────────────────────────────────────────────────────────────

class ChaojimeijieApiError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly path: string,
  ) {
    super(`[chaojimeijie ${path}] code=${code}: ${message}`);
    this.name = 'ChaojimeijieApiError';
  }
}

// ── 客户端 ────────────────────────────────────────────────────────────────────

/** 注入公共认证参数并签名。返回完整 params（含 signature）。 */
function signParams(
  params: SignParams,
  config: ChaojimeijieConfig,
  now: () => number,
): SignParams & {signature: string} {
  const withAuth: SignParams = {
    ...params,
    appid: config.appid,
    timestamp: Math.floor(now() / 1000),
    algorithm: 'sha256',
  };
  const signature = sign(withAuth, config.secret);
  return {...withAuth, signature} as SignParams & {signature: string};
}

/** 把 params 对象编码为 query string（值统一转字符串）。 */
function toQuery(params: SignParams): string {
  // 对齐 PHP http_build_query 对列表参数的编码：sn[]=a&sn[]=b（无序 list 语义）。
  // flatten() 把 list 视为 sort + 裸值拼接，与 sn[]=a&sn[]=b 解析出的 PHP 数组在签名
  // 语义上一致（都是无序值集合，sort 后参与签名）。
  const parts: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (Array.isArray(v)) {
      const sorted = [...v].sort();
      for (const item of sorted) {
        parts.push(`${encodeURIComponent(k + '[]')}=${encodeURIComponent(String(item))}`);
      }
    } else {
      parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
    }
  }
  return parts.join('&');
}

export function createChaojimeijieClient(opts: CreateClientOpts = {}) {
  // 懒解析 config：调用时才读 env，让配置缺失表现为 async rejection（可被
  // assert.rejects 捕获），而非构造期同步抛错。
  let cachedConfig: ChaojimeijieConfig | null = null;
  const resolveConfig = (): ChaojimeijieConfig => {
    if (!cachedConfig) cachedConfig = getConfig(opts.config);
    return cachedConfig;
  };
  const fetchFn: FetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
  const now = opts.now ?? Date.now;

  /** 通用 GET：签名后拼 query，解析 envelope。 */
  async function get<T>(path: string, params: SignParams): Promise<T> {
    const config = resolveConfig();
    const signed = signParams(params, config, now);
    const url = `${config.baseUrl}${path}?${toQuery(signed)}`;
    const response = await fetchFn(url, {method: 'GET'});
    return parseEnvelope<T>(response, path);
  }

  /** 通用 POST：签名后塞 JSON body，解析 envelope。 */
  async function post<T>(path: string, params: SignParams): Promise<T> {
    const config = resolveConfig();
    const signed = signParams(params, config, now);
    const url = `${config.baseUrl}${path}`;
    const response = await fetchFn(url, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(signed),
    });
    return parseEnvelope<T>(response, path);
  }

  async function parseEnvelope<T>(response: {json: () => Promise<unknown>}, path: string): Promise<T> {
    const env = (await response.json()) as Envelope<T>;
    if (env.code !== 200) {
      throw new ChaojimeijieApiError(env.message, env.code, path);
    }
    return env.data;
  }

  return {
    /** GET /media/resource：获取新闻媒体资源（分页）。 */
    async listResources(opts?: {page?: number; size?: number}): Promise<{total: number; items: MediaResource[]}> {
      const params: SignParams = {
        page: opts?.page ?? 1,
        size: opts?.size ?? 20,
      };
      return get<{total: number; items: MediaResource[]}>('/media/resource', params);
    },

    /** POST /media/order：创建新闻媒体订单。 */
    async createOrder(input: CreateOrderInput): Promise<CreateOrderResult> {
      // doc §创建新闻媒体订单：title/content/remark/owner "需要urlencode处理"。
      // 对齐 PHP 后端预期——签名与 JSON body 都传 urlencode 后的值。
      const params: SignParams = {
        sn: input.sn,
        resource_id: input.resourceId,
        title: encodeURIComponent(input.title),
        content: encodeURIComponent(input.content),
      };
      if (input.publishLimited !== undefined) params.publish_limited = input.publishLimited;
      if (input.remark !== undefined) params.remark = encodeURIComponent(input.remark);
      if (input.owner !== undefined) params.owner = encodeURIComponent(input.owner);
      const data = await post<{partner_sn: string}>('/media/order', params);
      return {partnerSn: data.partner_sn};
    },

    /** GET /media/order/query：查询订单状态（按 sn 批量，≤20/批）。 */
    async queryOrders(sn: string[]): Promise<OrderResult[]> {
      const params: SignParams = {sn};
      const data = await get<Record<string, unknown>[]>('/media/order/query', params);
      // API 返回 data 为 list；逐项 snake_case → camelCase 映射
      return data.map((d) => {
        const r = d as {
          sn: string;
          status: number;
          url?: string | null;
          screenshot?: string | null;
          published_at?: string | null;
          feedback?: {reason?: string; url?: string; screenshot?: string} | null;
        };
        return {
          sn: r.sn,
          status: r.status,
          url: r.url ?? null,
          screenshot: r.screenshot ?? null,
          publishedAt: r.published_at ?? null,
          feedback: r.feedback ?? null,
        };
      });
    },

    // ── 自媒体（/we-media/*）─────────────────────────────────────────────────

    /** GET /we-media/resource：获取自媒体资源（分页）。 */
    async listWeMediaResources(opts?: {page?: number; size?: number}): Promise<{total: number; items: WeMediaResource[]}> {
      const params: SignParams = {
        page: opts?.page ?? 1,
        size: opts?.size ?? 20,
      };
      return get<{total: number; items: WeMediaResource[]}>('/we-media/resource', params);
    },

    /** POST /we-media/order：创建自媒体订单。
     *  doc §创建自媒体订单：title/content/remark/owner 需 urlencode；
     *  publish_form/publish_type/account_rule 为自媒体独有必填项。 */
    async createWeMediaOrder(input: CreateWeMediaOrderInput): Promise<CreateOrderResult> {
      const params: SignParams = {
        sn: input.sn,
        resource_id: input.resourceId,
        title: encodeURIComponent(input.title),
        content: encodeURIComponent(input.content),
        publish_form: input.publishForm,
        publish_type: input.publishType,
        account_rule: input.accountRule,
      };
      if (input.remark !== undefined) params.remark = encodeURIComponent(input.remark);
      if (input.owner !== undefined) params.owner = encodeURIComponent(input.owner);
      const data = await post<{partner_sn: string}>('/we-media/order', params);
      return {partnerSn: data.partner_sn};
    },

    /** GET /we-media/order/query：查询自媒体订单状态（按 sn 批量，≤20/批）。
     *  响应字段与 /media/order/query 一致（OrderResult 复用）；
     *  自媒体订单状态不含 10/11/12（补发/收录为新闻媒体独有），statusMapper 自带兼容。 */
    async queryWeMediaOrders(sn: string[]): Promise<OrderResult[]> {
      const params: SignParams = {sn};
      const data = await get<Record<string, unknown>[]>('/we-media/order/query', params);
      return data.map((d) => {
        const r = d as {
          sn: string;
          status: number;
          url?: string | null;
          screenshot?: string | null;
          published_at?: string | null;
          feedback?: {reason?: string; url?: string; screenshot?: string} | null;
        };
        return {
          sn: r.sn,
          status: r.status,
          url: r.url ?? null,
          screenshot: r.screenshot ?? null,
          publishedAt: r.published_at ?? null,
          feedback: r.feedback ?? null,
        };
      });
    },
  };
}
