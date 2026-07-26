/**
 * geoflow/risk/tokenizer.ts
 *
 * GEOFlow termFrequencies + cjkTokens 的 TS 移植。用于混合检索的 lexical 分
 * （0.35 权重）和 title 分（0.12 权重）。
 *
 * 策略（对齐 PHP KnowledgeRetrievalService::termFrequencies / cjkTokens）：
 *   - 拉丁/数字：匹配 /[a-z0-9_]+/，长度 > 1 才计入
 *   - CJK（\p{Han}）：连串展开为 unigram，再生成 2/3/4-gram，单串长度上限 8
 *   - 返回 Map<token, count>
 *
 * 设计权威：参考/GEOFlow/app/Services/GeoFlow/KnowledgeRetrievalService.php:763-817
 */

// 注意：用 \p{Script=Han} 全称而非 \p{Han} 简写——某些 Node 构建（含本项目
// 运行时的 Node 24）的 ICU 不识别 script 简写，必须用 \p{Script=Name} 全称。
const LATIN_RE = /[a-z0-9_]+|\p{Script=Han}+/gu;

/** 单次切词：返回所有 token（含重复）。 */
export function tokenize(text: string): string[] {
  if (!text) return [];
  const lower = text.toLowerCase();
  const tokens: string[] = [];
  for (const m of lower.matchAll(LATIN_RE)) {
    const run = m[0];
    if (!run) continue;
    // CJK 连串
    if (/^\p{Script=Han}+$/u.test(run)) {
      tokens.push(...cjkTokens(run));
    } else if (run.length > 1) {
      // 拉丁/数字 token，长度 > 1
      tokens.push(run);
    }
  }
  return tokens;
}

/** 词频表：token → 出现次数。 */
export function termFrequencies(text: string): Map<string, number> {
  const freq = new Map<string, number>();
  for (const t of tokenize(text)) {
    freq.set(t, (freq.get(t) ?? 0) + 1);
  }
  return freq;
}

/**
 * CJK 切词：unigram + 2/3/4-gram，单串长度上限 8。
 *
 * 对齐 PHP cjkTokens：长度 ≤ 8 的串生成全部 1-4 gram；超过 8 的串先按 8 切块再各自 gram。
 * 这覆盖常见中文短语（"云开发"、"腾讯云"、"知识库管理"）。
 */
function cjkTokens(run: string): string[] {
  const chars = Array.from(run);
  const tokens: string[] = [];
  // 长度上限 8：超过则按 8 字符滑窗切块（与 PHP 的 str_split 语义近似）。
  const chunkSize = 8;
  for (let i = 0; i < chars.length; i += chunkSize) {
    const chunk = chars.slice(i, i + chunkSize);
    for (let n = 1; n <= 4; n++) {
      if (chunk.length < n) break;
      for (let j = 0; j <= chunk.length - n; j++) {
        tokens.push(chunk.slice(j, j + n).join(''));
      }
    }
  }
  return tokens;
}

/**
 * 词频重叠分（lexical score）：query tokens 在 text 中的命中率。
 *
 * 对齐 PHP 的 lexicalScore 语义：hits / totalQueryTokens。text 与 query 都走 tokenize。
 */
export function lexicalScore(text: string, queryTokens: string[]): number {
  if (queryTokens.length === 0) return 0;
  const textTokens = new Set(tokenize(text));
  let hits = 0;
  for (const qt of queryTokens) {
    if (textTokens.has(qt)) hits++;
  }
  return hits / queryTokens.length;
}
