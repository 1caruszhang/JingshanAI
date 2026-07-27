/**
 * publisherRegistry.ts — channel_type → IPublisher 分流注册表（T7 / #130）。
 *
 * executePublish 按记录的 channel_type 查注册表；命中则把 publish 委托给 publisher
 * （真实外部推送）；未命中则走 legacy 同步路径（caller-supplied URL）。
 *
 * 注册表是 module-local Map，导出 registerPublisher/getPublisher/overrideRegistry
 * 三个 seam。生产 publisher（chaojimeijie）懒注册：首次 getPublisher('chaojimeijie')
 * 时才构造（避免模块加载即触发 getDb/网络客户端构造，便于单测无副作用导入）。
 *
 * 设计：注册表与 IPublisher 接口对齐 chaojimeijiePublisher.ts。新增 publisher（如
 * 豆包/WordPress）= 新建 IPublisher 实现 + 在本模块注册，executePublish 无需改。
 */

import type {IPublisher} from './chaojimeijie/chaojimeijiePublisher.ts';

/** channel_type 标识常量。 */
export const CHANNEL_TYPE = {
  CHAOJIMEIJIE: 'chaojimeijie',
  CHAOJIMEIJIE_WE_MEDIA: 'chaojimeijie-we-media',
} as const;

/** 注册表（module-local Map）。 */
const registry = new Map<string, IPublisher>();

/** 已懒注册的 channel_type 集合（避免重复构造）。 */
const lazilyRegistered = new Set<string>();

/** 懒注册内置 publisher（chaojimeijie 新闻媒体 + chaojimeijie-we-media 自媒体）。 */
async function lazyRegister(channelType: string): Promise<void> {
  if (lazilyRegistered.has(channelType) || registry.has(channelType)) return;
  if (channelType === CHANNEL_TYPE.CHAOJIMEIJIE) {
    const {createChaojimeijiePublisher} = await import('./chaojimeijie/chaojimeijiePublisher.ts');
    registry.set(channelType, createChaojimeijiePublisher());
    lazilyRegistered.add(channelType);
  } else if (channelType === CHANNEL_TYPE.CHAOJIMEIJIE_WE_MEDIA) {
    const {createChaojimeijieWeMediaPublisher} = await import(
 './chaojimeijie/chaojimeijieWeMediaPublisher.ts'
    );
    registry.set(channelType, createChaojimeijieWeMediaPublisher());
    lazilyRegistered.add(channelType);
  }
}

/**
 * 注册一个 publisher。重复注册同 channel_type 会覆盖（便于测试与热替换）。
 */
export function registerPublisher(publisher: IPublisher): void {
  registry.set(publisher.channelType, publisher);
  lazilyRegistered.add(publisher.channelType); // 显式注册视为已懒注册，跳过懒构造
}

/**
 * 按 channel_type 查 publisher。未注册返回 undefined（调用方走 legacy 路径）。
 *
 * 对内置 channel_type（chaojimeijie）首次调用会懒构造（动态 import + createXxxPublisher）。
 */
export async function getPublisher(
  channelType: string | null | undefined,
): Promise<IPublisher | undefined> {
  if (!channelType) return undefined;
  await lazyRegister(channelType);
  return registry.get(channelType);
}

/**
 * 测试用：整体覆盖注册表（替换为全新 map）。返回恢复函数。
 *
 * 用法：
 *   const restore = overrideRegistry(new Map([['chaojimeijie', mockPublisher]]));
 *   // ... 测试 ...
 *   restore();
 */
export function overrideRegistry(replacement: Map<string, IPublisher>): () => void {
  const saved = new Map(registry);
  const savedLazy = new Set(lazilyRegistered);
  registry.clear();
  lazilyRegistered.clear();
  for (const [k, v] of replacement) {
    registry.set(k, v);
    lazilyRegistered.add(k);
  }
  return () => {
    registry.clear();
    lazilyRegistered.clear();
    for (const [k, v] of saved) registry.set(k, v);
    for (const k of savedLazy) lazilyRegistered.add(k);
  };
}
