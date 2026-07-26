/**
 * geoflow/risk/riskScanner.ts
 *
 * GEOFlow ArticleRiskScanner.scan() 的 TS 移植——纯函数，输入字段内容 + 规则表，
 * 输出 {status, match_count, matches, content_hash, dictionary_hash}。
 *
 * 核心算法（对齐 PHP ArticleRiskScanner.php:49-143）：
 *
 *   1. 归一化所有字段（normalize = NFKC + squish）。
 *   2. 每个字段构造扫描面：raw value（folded + compact_folded 两个变体，带 offset map）。
 *      content 字段额外加一个 HTML/markdown 剥离后的 visible text 面。
 *   3. 逐规则扫描：needle = fold(normalize(word))；blocked 态额外加 compact needle。
 *      对每个 (规则 × 字段 × 面)，用 substr_count 统计命中次数（非重叠计数）。
 *   4. severity 升级：任一 blocked 命中 → 整体 blocked；否则任一 warning 命中 → warning；
 *      全无命中 → clean。
 *
 * 字段长度上限（FIELD_LIMITS）：超出抛错，防止 DoS。
 *
 * JingShanAI 字段映射（与 GEOFlow 不完全一致）：
 *   title       → agent_artifacts.title
 *   content     → agent_artifacts.content
 *   excerpt     → 暂用 article_artifacts_meta.title（JingShanAI 无独立 excerpt 列，可传空）
 *   keywords    → 暂未启用（可传空）
 *   meta_description → 暂未启用（可传空）
 *
 * 设计权威：参考/GEOFlow/app/Services/GeoFlow/ArticleRiskScanner.php:49-143
 */

import {createHash} from 'node:crypto';
import {
  normalize,
  foldWithOffsets,
  compactFoldWithOffsets,
  extractSnippet,
  fold,
} from './folding.ts';
import type {Severity, RiskStatus} from '../workflow/types.ts';

/** 敏感词规则。applies_to 为空数组/未定义 = 全字段。 */
export interface SensitiveRule {
  word: string;
  severity: Severity;
  category?: string;
  suggestion?: string;
  /** 限定字段（'title' | 'excerpt' | 'content' | 'keywords' | 'meta_description'）。空 = 全字段。 */
  appliesTo?: string[];
}

/** 单次命中记录。 */
export interface RiskMatch {
  word: string;
  field: string;
  count: number;
  severity: Severity;
  category?: string;
  suggestion?: string;
  snippet: string;
}

/** scan() 返回值。 */
export interface ScanResult {
  status: RiskStatus;
  matchCount: number;
  matches: RiskMatch[];
  contentHash: string;
  dictionaryHash: string;
}

/** 扫描输入：字段 → 文本。所有字段可选，缺省视为空串。 */
export interface ScanContent {
  title?: string;
  excerpt?: string;
  content?: string;
  keywords?: string;
  metaDescription?: string;
}

/** 字段长度上限。超出抛错（防 DoS）。对齐 PHP FIELD_LIMITS。 */
export const FIELD_LIMITS: Record<string, number> = {
  title: 255,
  excerpt: 10_000,
  content: 200_000,
  keywords: 500,
  meta_description: 500,
};

const FIELDS = ['title', 'excerpt', 'content', 'keywords', 'meta_description'] as const;
type FieldName = (typeof FIELDS)[number];

/** 扫描算法版本。bump 即失效所有历史缓存（写入 dictionary_hash）。 */
export const SCAN_ALGORITHM_VERSION = '1';

/**
 * 构造一个字段的扫描面（surface）。
 *
 * 每个面包含 folded（用于 needle 匹配）+ offsets（用于 snippet 反推）。
 * content 字段额外加 visible text 面（剥 markdown/HTML 后的纯文本）。
 */
interface Surface {
  value: string; // 原文（已 normalize）
  folded: string;
  offsets: number[];
  compactFolded: string;
  compactOffsets: number[];
}

function buildSurfaces(field: FieldName, rawValue: string): Surface[] {
  const value = normalize(rawValue);
  const surfaces: Surface[] = [];

  // 主面：原文 normalized + folded
  const main = foldWithOffsets(value);
  const mainCompact = compactFoldWithOffsets(value);
  surfaces.push({
    value,
    folded: main.folded,
    offsets: main.offsets,
    compactFolded: mainCompact.folded,
    compactOffsets: mainCompact.offsets,
  });

  // content 额外面：visible text（剥 markdown 标记）
  if (field === 'content') {
    const visible = visibleText(value);
    if (visible !== value) {
      const vFolded = foldWithOffsets(visible);
      const vCompact = compactFoldWithOffsets(visible);
      surfaces.push({
        value: visible,
        folded: vFolded.folded,
        offsets: vFolded.offsets,
        compactFolded: vCompact.folded,
        compactOffsets: vCompact.offsets,
      });
    }
  }

  return surfaces;
}

/**
 * 剥 markdown/HTML 标记为可见纯文本。对齐 PHP ArticleHtmlPresenter::markdownToHtml + strip_tags。
 *
 * 简化实现：去掉常见 markdown 语法符号（# * ` > - [ ] ! ()）、HTML 标签、entity。
 * 不做完整 markdown 解析（risk scanner 只关心可见文字内容）。
 */
export function visibleText(markdown: string): string {
  return markdown
    // HTML 标签
    .replace(/<[^>]+>/g, ' ')
    // markdown 代码块/行内代码
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    // markdown 标题/引用/列表/链接/图片语法符号
    .replace(/^#{1,6}\s+/gm, ' ')
    .replace(/^>\s+/gm, ' ')
    .replace(/^[-*+]\s+/gm, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    // markdown 强调符号
    .replace(/[*_~]{1,3}/g, ' ')
    // HTML entity
    .replace(/&[a-zA-Z#0-9]+;/g, ' ')
    // 压空白
    .replace(/\s+/g, ' ')
    .trim();
}

/** 非重叠子串计数（对齐 PHP substr_count）。 */
function substrCount(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  while ((idx = haystack.indexOf(needle, idx)) !== -1) {
    count++;
    idx += needle.length;
  }
  return count;
}

/** 计算内容哈希：sha256(JSON(normalizedContent))。对齐 PHP contentHash。 */
export function contentHash(content: ScanContent): string {
  const normalized: Record<string, string> = {};
  for (const f of FIELDS) {
    const key = f === 'meta_description' ? 'meta_description' : f;
    const camelKey = f === 'meta_description' ? 'metaDescription' : f;
    const value = (content as Record<string, string | undefined>)[camelKey] ?? '';
    normalized[key] = normalize(value);
  }
  return hash(normalized);
}

/** 计算字典哈希：sha256(JSON({scanner_version, rules}))。对齐 PHP dictionaryHash。 */
export function dictionaryHash(rules: SensitiveRule[]): string {
  const payload = {
    scanner_version: SCAN_ALGORITHM_VERSION,
    rules: rules
      .map((r) => ({word: r.word, severity: r.severity, applies_to: r.appliesTo ?? null}))
      .sort((a, b) => (a.word < b.word ? -1 : a.word > b.word ? 1 : 0)),
  };
  return hash(payload);
}

function hash(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(value), 'utf8')
    .digest('hex');
}

/**
 * 扫描主循环。
 *
 * @param content 字段内容。
 * @param rules 敏感词规则（已过滤 is_enabled）。
 * @returns {status, matchCount, matches, contentHash, dictionaryHash}。
 * @throws {RangeError} 字段超长。
 */
export function scan(content: ScanContent, rules: SensitiveRule[]): ScanResult {
  // 1. 归一化 + 长度检查 + 构造扫描面
  const surfacesByField = new Map<FieldName, Surface[]>();
  for (const field of FIELDS) {
    const camelKey = field === 'meta_description' ? 'metaDescription' : field;
    const raw = (content as Record<string, string | undefined>)[camelKey] ?? '';
    if (raw.length > FIELD_LIMITS[field]) {
      throw new RangeError(
        `riskScanner.scan: 字段 ${field} 长度 ${raw.length} 超过上限 ${FIELD_LIMITS[field]}`,
      );
    }
    surfacesByField.set(field, buildSurfaces(field, raw));
  }

  // 2. contentHash / dictionaryHash
  const cHash = contentHash(content);
  const dHash = dictionaryHash(rules);

  // 3. 逐规则扫描
  let status: RiskStatus = 'clean';
  let matchCount = 0;
  const matches: RiskMatch[] = [];

  for (const rule of rules) {
    const normalizedWord = normalize(rule.word);
    const foldedNeedle = fold(normalizedWord);
    if (!foldedNeedle) continue;

    // blocked 态额外构造 compact needle：去掉规则词里的分隔符后再 fold。
    // 用于匹配 compactFolded haystack（"微·信" → "微信"）。
    // 注意：即使 compactNeedle === foldedNeedle（规则词本身无分隔符），也仍要扫
    // compactFolded haystack——因为 haystack 那侧可能含分隔符（用户输入"微·信"），
    // compactFolded 会把它压成"微信"，此时用 folded needle 在 compactFolded 里
    // 也能命中。所以下方扫描循环里，每个 surface 都同时扫 folded 和 compactFolded
    // 两个 haystack，needle 集合统一复用。
    const compactNeedle =
      rule.severity === 'blocked'
        ? fold(normalizedWord.replace(/[\p{Z}\p{P}]+/gu, ''))
        : foldedNeedle;
    const needles = compactNeedle && compactNeedle !== foldedNeedle
      ? [foldedNeedle, compactNeedle]
      : [foldedNeedle];

    // 字段限定：appliesTo 为空 = 全字段
    const fields = rule.appliesTo && rule.appliesTo.length > 0 ? rule.appliesTo : FIELDS;

    for (const fieldName of fields) {
      const surfaces = surfacesByField.get(fieldName as FieldName);
      if (!surfaces) continue;

      let maxCount = 0;
      let hitSurface: Surface | null = null;
      let hitNeedle = '';
      let hitCompact = false;

      for (const surface of surfaces) {
        // blocked 态：每个 surface 同时扫 folded 和 compactFolded 两个 haystack。
        // warning 态：只扫 folded（GEOFlow 设计：compact 仅对 blocked 启用）。
        const haystacks: Array<{hay: string; compact: boolean; offsets: number[]}> =
          rule.severity === 'blocked'
            ? [
                {hay: surface.folded, compact: false, offsets: surface.offsets},
                {hay: surface.compactFolded, compact: true, offsets: surface.compactOffsets},
              ]
            : [{hay: surface.folded, compact: false, offsets: surface.offsets}];

        for (const {hay, compact, offsets: hayOffsets} of haystacks) {
          for (const needle of needles) {
            const count = substrCount(hay, needle);
            if (count > maxCount) {
              maxCount = count;
              hitSurface = {...surface, offsets: hayOffsets};
              hitNeedle = needle;
              hitCompact = compact;
            }
          }
        }
      }

      if (maxCount > 0 && hitSurface) {
        matchCount += maxCount;
        // severity 升级
        if (rule.severity === 'blocked') {
          status = 'blocked';
        } else if (status !== 'blocked') {
          status = 'warning';
        }

        // snippet 提取（用主面的 offset；compact 命中时反推到主面近似位置）
        const offsets = hitCompact ? hitSurface.compactOffsets : hitSurface.offsets;
        const foldedHaystack = hitCompact ? hitSurface.compactFolded : hitSurface.folded;
        const foldedStart = foldedHaystack.indexOf(hitNeedle);
        const snippet =
          foldedStart >= 0
            ? extractSnippet(hitSurface.value, offsets, foldedStart, hitNeedle.length)
            : '';

        matches.push({
          word: rule.word,
          field: fieldName,
          count: maxCount,
          severity: rule.severity,
          category: rule.category,
          suggestion: rule.suggestion,
          snippet,
        });
      }
    }
  }

  return {
    status,
    matchCount,
    matches,
    contentHash: cHash,
    dictionaryHash: dHash,
  };
}
