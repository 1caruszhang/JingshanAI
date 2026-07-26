/**
 * signer.ts — 超级媒介 API HMAC 签名（T7 / #130）。
 *
 * 复刻 超级媒介api通用说明.md §签名算法 的 PHP `flatten()` + `hash_hmac()`：
 *   1. flatten(params)：
 *      - 字典 → ksort by key asc → 每项 sprintf('%s=%s', key, value) → 空分隔拼接
 *      - 列表 → sort by element asc → 元素裸值（无 key=）→ 空分隔拼接
 *      - 嵌套递归；signature 键被排除
 *   2. signature = hash_hmac(algorithm, flatten(params), secret)，hex 小写输出
 *
 * algorithm 默认 sha256（PHP hash_hmac_algos 支持的算法名）。
 *
 * 设计权威：参考/GEOFlow/api/超级媒介api通用说明.md §签名算法（行 28-90）。
 */

import {createHmac} from 'node:crypto';

/** Flatten 的值类型：标量 / 列表 / 嵌套字典。 */
export type SignValue = string | number | boolean | SignValue[] | {[key: string]: SignValue};
/** 请求参数（顶层总是字典）。 */
export type SignParams = Record<string, SignValue>;

/**
 * 判断 JS 值是否"作为字典"参与签名（对齐 PHP `array_is_list` 的反义）。
 *
 * PHP `flatten` 用 `array_is_list` 区分 list（顺序数组）vs dict（关联数组）。
 * 在 JS 里：Array 一律作为 list；plain object 一律作为 dict。
 * （我们不会向签名器传稀疏数组或带数字 key 的对象，这两类边界用不到。）
 */
function isList(v: SignValue): v is SignValue[] {
  return Array.isArray(v);
}

function isDict(v: SignValue): v is {[key: string]: SignValue} {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * 将 params 展平为 canonical 字符串（PHP `flatten` 的 TS 移植）。
 *
 * - 字典：键名升序 → `key=value` 片段
 * - 列表：元素升序 → 裸值片段
 * - 嵌套递归
 * - signature 键在顶层与任意嵌套层均被排除
 * - 片段间用空字符串拼接（PHP `$separator = ''`）
 *
 * @param data 请求参数（不含 signature，或包含也会被忽略）
 * @returns canonical 字符串
 */
export function flatten(data: SignParams | SignValue[]): string {
  const segments: string[] = [];

  if (isList(data)) {
    // 列表：按元素升序排序后裸值输出。元素可能是标量或嵌套结构。
    // JS Array.sort 默认按字符串排序，对齐 PHP sort() 的行为（SORT_STRING 隐含）。
    const sorted = [...data].sort(compareForSort);
    for (const item of sorted) {
      segments.push(isList(item) || isDict(item) ? flatten(item) : String(item));
    }
  } else {
    // 字典：按键名升序 → key=value
    const keys = Object.keys(data).sort();
    for (const key of keys) {
      if (key === 'signature') continue;
      const value = data[key];
      const piece = isList(value) || isDict(value) ? flatten(value) : String(value);
      segments.push(`${key}=${piece}`);
    }
  }

  return segments.join('');
}

/**
 * 列表元素排序比较器。
 *
 * PHP `sort()` 不带 flag 时等价 SORT_STRING（元素先转 string 再按字节序比较）。
 * 标量直接 `String(a)` 比较；混合类型（标量 + 嵌套）边界用字符串化结果比较，
 * 与 PHP 在标量/数组混合时的行为不完全一致，但本 API 实际签名数据里
 * 列表元素均为标量（如 sn 列表），此简化不影响正确性。
 */
function compareForSort(a: SignValue, b: SignValue): number {
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

/**
 * 生成 HMAC 签名（hex 小写）。
 *
 * 语义对齐 PHP 样例：`algorithm` 既是请求参数（默认 sha256，随请求发送）也是
 * hash_hmac 用的算法名。因此 sign() 会：
 *   1. 取 algorithm = 入参 > params.algorithm > 'sha256'
 *   2. 把 algorithm 注入 params（若缺省），保证它出现在 flatten 输出里
 *      （服务器侧验签需要 algorithm 字段参与签名）
 *
 * @param params 请求参数（algorithm 缺省时按 sha256 注入）
 * @param secret 代理商密钥
 * @param algorithm 显式覆盖 hash_hmac 算法名（默认从 params.algorithm 读，再缺省 sha256）
 */
export function sign(
  params: SignParams,
  secret: string,
  algorithm?: string,
): string {
  const algo = algorithm ?? (typeof params.algorithm === 'string' ? params.algorithm : 'sha256');
  // 注入 algorithm 到 params（若已有则不变；若入参显式覆盖则以入参为准）
  const paramsWithAlgo: SignParams =
    'algorithm' in params
      ? params
      : {...params, algorithm: algo};
  // 若入参显式给了 algorithm（与 params.algorithm 不同），覆盖 params
  if (algorithm !== undefined) {
    paramsWithAlgo.algorithm = algorithm;
  }
  return createHmac(algo, secret).update(flatten(paramsWithAlgo)).digest('hex');
}
