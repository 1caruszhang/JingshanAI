/**
 * geoflow/risk/folding.ts
 *
 * GEOFlow ArticleRiskScanner 的 Unicode 折叠层 TS 移植。风险扫描不能裸做
 * 子串匹配——用户/LLM 可能用全角字符、Unicode 等价字、分隔符混淆（"微·信"
 * 应命中 "微信"）。本模块提供四类规范化原语：
 *
 *   normalize(s)        NFKC + 空白压缩（对齐 PHP 的 Normalizer + Str::squish）
 *   fold(s)             case fold（JS toLowerCase 对 CJK 无副作用，对拉丁/希腊等
 *                       做 case fold；与 PHP mb_convert_case MB_CASE_FOLD 等价）
 *   foldWithOffsets(s)  fold + 返回 originalOffsets，用于把 folded 位置反推回原文
 *                       （snippet 提取用）
 *   compactFold(s)      再去掉 \p{Z}\p{P}（空白/标点），击败 "微·信" 类分隔符混淆
 *
 * offset map 的语义：foldedChars[i] 对应原文 originalOffsets[i..] 范围。
 * 简化实现：每个 folded char 记录其原文起始 index（不做范围，足够 snippet 用）。
 *
 * 设计权威：参考/GEOFlow/app/Services/GeoFlow/ArticleRiskScanner.php:287-354
 */

/** NFKC 归一化 + 多空白压成单空格 + 前后 trim。对齐 PHP normalize()。 */
export function normalize(s: string): string {
  if (!s) return '';
  const nfkc = s.normalize('NFKC');
  // Str::squish 等价：把任意空白序列（含 \s、\u00A0、\u3000 等）压成单个 ASCII 空格，再 trim。
  // \p{White_Space} 覆盖 Unicode 所有空白字符。
  return nfkc.replace(/[\p{White_Space}]+/gu, ' ').trim();
}

/** Case fold。JS 的 toLowerCase 在绝大多数 Unicode 上等价于 MB_CASE_FOLD。 */
export function fold(s: string): string {
  if (!s) return '';
  return s.toLowerCase();
}

/** fold 结果 + 每个 folded 字符对应的原文起始 offset。 */
export interface FoldedWithOffsets {
  folded: string;
  /** foldedChars[i] → 原文 index。长度 === folded.length。 */
  offsets: number[];
}

/**
 * fold 并构建 offset map。
 *
 * 实现要点：不能简单 `s.toLowerCase()` 后用 string.length 算 offset（toLower 可能
 * 改变字符数，如 'İ'.toLowerCase() → 'i̇' 两字符；某些 surrogate pair fold 后变化）。
 * 安全做法：按**码位**遍历原文，对每个码位单独 fold，累加结果；每个产出字符记原文码位 index。
 *
 * 这与 PHP foldWithOriginalOffsetMap 的 per-char fold 语义一致。代价：少量 locale
 * 特殊 fold（如德语 ß→ss）会被拆成"逐字符 fold 后拼接"，但对风险扫描场景足够——
 * 敏感词字典本身也是 normalize+fold 后的，两侧用同一函数即可对齐。
 */
export function foldWithOffsets(s: string): FoldedWithOffsets {
  if (!s) return {folded: '', offsets: []};
  const foldedChars: string[] = [];
  const offsets: number[] = [];
  // 用 for...of 按 Unicode 码位遍历（默认即码位迭代）。
  let charIndex = 0;
  for (const ch of s) {
    const folded = ch.toLowerCase();
    for (const fc of folded) {
      foldedChars.push(fc);
      offsets.push(charIndex);
    }
    charIndex++;
  }
  return {folded: foldedChars.join(''), offsets};
}

/** 紧凑 fold：去掉空白 (\p{Z}) 和标点 (\p{P})，再 fold。用于击败分隔符混淆。 */
export function compactFold(s: string): string {
  if (!s) return '';
  // \p{Z} = Unicode 空白（含 \u00A0 \u3000），\p{P} = Unicode 标点。
  const compacted = s.replace(/[\p{Z}\p{P}]+/gu, '');
  return fold(compacted);
}

/**
 * compactFold + offset map。每个产出字符记原文码位 index（用于 snippet 反推）。
 *
 * 与 foldWithOffsets 区别：先把原文去掉 Z/P 类字符（offset 仍指原始码位），
 * 再 fold。offset 表长度 === compactFolded.length。
 */
export function compactFoldWithOffsets(s: string): FoldedWithOffsets {
  if (!s) return {folded: '', offsets: []};
  const foldedChars: string[] = [];
  const offsets: number[] = [];
  let charIndex = 0;
  for (const ch of s) {
    // 跳过 Z/P 字符（与 compactFold 的 replace 等价，但保留 offset 维度）。
    if (/[\p{Z}\p{P}]/u.test(ch)) {
      charIndex++;
      continue;
    }
    const folded = ch.toLowerCase();
    for (const fc of folded) {
      foldedChars.push(fc);
      offsets.push(charIndex);
    }
    charIndex++;
  }
  return {folded: foldedChars.join(''), offsets};
}

/**
 * 从 offset map 反推原文 snippet。
 *
 * @param original 原文字符串
 * @param offsets  fold 时的 offset 表
 * @param foldedStart 在 folded 串里的命中起始 index
 * @param foldedLen 命中长度（folded 字符数）
 * @param pad 命中前后额外截取的原文字符数（默认 40，对齐 PHP snippet 的 ±40）
 */
export function extractSnippet(
  original: string,
  offsets: number[],
  foldedStart: number,
  foldedLen: number,
  pad = 40,
): string {
  if (offsets.length === 0 || foldedStart >= offsets.length) return '';
  const startIdx = offsets[foldedStart];
  const endFoldedIdx = Math.min(foldedStart + foldedLen, offsets.length) - 1;
  const endIdx = offsets[endFoldedIdx] + 1; // +1 因为 offsets 记的是起始码位

  const padStart = Math.max(0, startIdx - pad);
  const padEnd = Math.min(original.length, endIdx + pad);

  // 用 Array.from 按码位切片（避免切到 surrogate pair 中间）。
  const codePoints = Array.from(original);
  const slice = codePoints.slice(padStart, padEnd).join('');
  const prefix = padStart > 0 ? '…' : '';
  const suffix = padEnd < codePoints.length ? '…' : '';
  return prefix + slice + suffix;
}

/** 去掉可见分隔符（Z/P），用于把"微·信"压成"微信"做 needle。对齐 withoutVisibleSeparators。 */
export function withoutVisibleSeparators(s: string): string {
  return s.replace(/[\p{Z}\p{P}]+/gu, '');
}
