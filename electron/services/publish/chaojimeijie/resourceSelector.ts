/**
 * resourceSelector.ts — 超级媒介资源选择器（硬筛 + LLM 判断）（T7 / #130）。
 *
 * 三层策略（复刻 intentRouter.ts 的 hard-rule + LLM-judge 模式）：
 *
 *   1. 硬筛（hard filter）：status=2(已通过) && record_situation=2(百度包收录)
 *      && price <= maxPrice（AUTO_PUBLISH_MAX_PRICE）。硬筛不通过的资源不进 LLM。
 *
 *   2. 候选裁剪：硬筛后按 price ASC + pcWeight DESC 预排，取前 N（默认 10）交 LLM，
 *      避免上下文过长。N 由 LLMLLMableCandidates 控制。
 *
 *   3. LLM 判断：传候选摘要 + 文章标题/行业上下文 → {resourceId, confidence, reason}。
 *      confidence >= 0.5 且 resourceId 在候选集 → 采用；否则回退 price ASC 第一名。
 *      LLM 调用失败/非 JSON/低置信度一律回退，永不抛错（保证发布主流程不中断）。
 *
 * 设计权威：用户决策（"行业/收录等规则 + llm 判断"）；intentRouter.ts 是三层模式范本。
 */

import {safeParseJson} from '../../../prompts/jsonUtils.ts';
import {loadPrompt} from '../../../prompts/loader.ts';
import {CHANNEL_TYPE_LABEL} from './enums.ts';
import type {MediaResource} from './client.ts';

/** 选择上下文（文章侧信息，供 LLM 判断参考）。 */
export interface SelectionContext {
  /** 文章标题。 */
  title: string;
  /** 项目行业（中文自由文本，如"云计算""汽车音响改装"）。 */
  industry?: string;
  /** 单订单预算上限（来自 AUTO_PUBLISH_MAX_PRICE）。 */
  maxPrice: number;
  /** 期望 channel_type 候选（int 列表，来自 industry→channel_type 映射；空 = 不限）。 */
  channelTypes?: number[];
}

/** ChatFn 注入 seam（对齐 intentRouter.ChatFn 形状；测试注入 mock）。 */
export type ChatFn = (
  role: 'chat',
  messages: {role: 'system' | 'user'; content: string}[],
  options?: {responseFormat?: 'json_object'},
) => Promise<{content: string}>;

/** 选择器注入参数。 */
export interface SelectResourceOpts {
  /** 测试注入 mock；默认调真实 llmService.chat。 */
  chatFn?: ChatFn;
  /** 交 LLM 的最大候选数，默认 10。 */
  llmCandidatesCap?: number;
  /** 置信度阈值，默认 0.5。 */
  confidenceThreshold?: number;
}

/** 默认 chatFn：懒 import llmService 避免循环依赖。 */
const defaultChatFn: ChatFn = async (role, messages, options) => {
  const {chat} = await import('../../llmService.ts');
  const result = await chat(role, messages, options as {responseFormat?: 'json_object'});
  return {content: result.content};
};

/**
 * 硬筛：status=2 && record_situation=2 && price<=maxPrice &&（channelTypes 空 OR 包含）。
 *
 * status / record_situation 是硬约束（"已通过" + "百度包收录" 是 MVP 阶段对收录率的
 * 最低要求）。channelTypes 是软约束（industry 匹配，可空）。
 */
export function hardFilter(
  resources: MediaResource[],
  ctx: SelectionContext,
): MediaResource[] {
  const allowedChannels =
    ctx.channelTypes && ctx.channelTypes.length > 0 ? new Set(ctx.channelTypes) : null;
  return resources.filter((r) => {
    if (r.status !== 2) return false; // RESOURCE_STATUS.APPROVED
    if (r.recordSituation !== 2) return false; // RECORD_SITUATION.BAIDU_GUARANTEED
    if (r.price > ctx.maxPrice) return false;
    if (allowedChannels !== null && r.channelType !== undefined && !allowedChannels.has(r.channelType)) {
      return false;
    }
    return true;
  });
}

/** 预排序：price ASC, pcWeight DESC（null pcWeight 视为 0）。 */
function preSort(resources: MediaResource[]): MediaResource[] {
  return [...resources].sort((a, b) => {
    if (a.price !== b.price) return a.price - b.price;
    const pa = a.pcWeight ?? 0;
    const pb = b.pcWeight ?? 0;
    return pb - pa;
  });
}

/**
 * 排序候选（硬筛 + 预排，无 LLM）（T4 / #157 推荐列表数据源）。
 *
 * 这是 selectResource 的「确定性前半段」：硬筛通过 + price ASC/pcWeight DESC 排序。
 * 单选场景（selectResource）在此基础上多走一次 LLM 精排 + 回退；
 * 列表推荐场景（T4 审核页推荐区）直接取前 N 即可——推荐是批量曝光，不必逐个过 LLM。
 *
 * @returns 硬筛 + 预排后的完整候选列表（caller 自行 slice 取前 N）。
 *          硬筛后空集返回 []（与 selectResource 返回 null 的语义对齐）。
 */
export function rankResources(
  resources: MediaResource[],
  ctx: SelectionContext,
): MediaResource[] {
  const filtered = hardFilter(resources, ctx);
  if (filtered.length === 0) return [];
  return preSort(filtered);
}

/** 构造 LLM 候选摘要。 */
function buildCandidateSummary(resources: MediaResource[], ctx: SelectionContext): string {
  const lines = resources.map((r, idx) => {
    const channel = r.channelType !== undefined ? (CHANNEL_TYPE_LABEL[r.channelType] ?? r.channelType) : '?';
    return `${idx + 1}. id=${r.id} name=${r.name} price=${r.price} channel_type=${channel} pc_weight=${r.pcWeight ?? 0} mobile_weight=${r.mobileWeight ?? 0} published_rate=${r.publishedRate ?? '?'}`;
  });
  const industryLine = ctx.industry ? `\n项目行业：${ctx.industry}` : '';
  return `文章标题：${ctx.title}${industryLine}\n\n候选资源（已硬筛 status/收录/价格）：\n${lines.join('\n')}`;
}

/**
 * 选择资源：硬筛 → 裁剪 → LLM 判断 → 回退。
 *
 * @returns 选中的资源，或 null（硬筛后空集）。永不抛错（LLM 失败回退到 price ASC）。
 */
export async function selectResource(
  resources: MediaResource[],
  ctx: SelectionContext,
  opts: SelectResourceOpts = {},
): Promise<MediaResource | null> {
  const sorted = rankResources(resources, ctx);
  if (sorted.length === 0) return null;

  const cap = opts.llmCandidatesCap ?? 10;
  const threshold = opts.confidenceThreshold ?? 0.5;
  const candidates = sorted.slice(0, cap);

  // 单候选：无需 LLM，直接返回（节省一次模型调用）。
  if (candidates.length === 1) return candidates[0];

  const chatFn = opts.chatFn ?? defaultChatFn;
  const systemPrompt = loadPrompt('media_resource_selection');
  const userContent = buildCandidateSummary(candidates, ctx);
  const messages: {role: 'system' | 'user'; content: string}[] = [
    {role: 'system', content: systemPrompt},
    {role: 'user', content: userContent},
  ];

  let parsed: {resourceId?: number; confidence?: number; reason?: string} | null = null;
  try {
    const response = await chatFn('chat', messages, {responseFormat: 'json_object'});
    const content = response.content ?? '';
    if (content.trim().length > 0) {
      parsed = safeParseJson(content) as typeof parsed;
    }
  } catch (err) {
    console.warn(
      `[resourceSelector] LLM judge 调用失败，回退 price ASC：`,
      err instanceof Error ? err.message : err,
    );
  }

  // LLM 判断有效：resourceId 在候选集 + confidence >= 阈值
  if (
    parsed &&
    typeof parsed.resourceId === 'number' &&
    typeof parsed.confidence === 'number' &&
    parsed.confidence >= threshold
  ) {
    const picked = candidates.find((c) => c.id === parsed!.resourceId);
    if (picked) return picked;
  }

  // 回退：硬筛后预排第一名
  return sorted[0];
}
