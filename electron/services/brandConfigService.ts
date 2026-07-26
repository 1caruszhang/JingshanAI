/**
 * brandConfigService.ts
 *
 * #131/T3b: 项目级品牌配置存取 + pipeline 装配（A3 类型驱动 pipeline 第 3 层）。
 * 每个项目一份配置（project_brand_configs 表，project_id 作主键，1:1）。
 * 复合字段（竞品/关键词/禁用词/文章类型/评分梯度）以 *_json 列存储，这里负责
 * 读写时的 JSON.parse/stringify 与领域类型边界。运行时可改即时生效，upsert 语义。
 */

import {getDb} from '../db/connection.ts';
import type {BrandConfig} from '@/types/domain';

/** 表行形状（所有 *_json 列为原始字符串）。 */
interface BrandConfigRow {
  project_id: number;
  target_brand: string | null;
  competitors_json: string;
  score_tiers_json: string;
  core_keywords_json: string;
  long_tail_keywords_json: string;
  forbidden_words_json: string;
  industry: string | null;
  article_types_json: string;
}

/**
 * 为给定 projectId 构造一份全空默认配置。
 * 行缺失或 JSON 损坏时回退到此默认值。
 */
function emptyConfig(projectId: number): BrandConfig {
  return {
    projectId,
    targetBrand: null,
    competitors: [],
    scoreTiers: {},
    coreKeywords: [],
    longTailKeywords: [],
    forbiddenWords: [],
    industry: null,
    articleTypes: [],
  };
}

/** 防御性 JSON.parse：解析失败或类型不符时回退到 fallback。 */
function parseJsonArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function parseJsonRecord(raw: string): Record<string, string> {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const result: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'string') result[k] = v;
      }
      return result;
    }
    return {};
  } catch {
    return {};
  }
}

function parseArticleTypes(raw: string): BrandConfig['articleTypes'] {
  const arr = parseJsonArray(raw);
  return arr.filter((v): v is BrandConfig['articleTypes'][number] =>
    v === 'ranking' || v === 'news' || v === 'review' || v === 'consultation',
  );
}

/** 将表行映射为领域对象。 */
function rowToConfig(row: BrandConfigRow): BrandConfig {
  return {
    projectId: row.project_id,
    targetBrand: row.target_brand,
    competitors: parseJsonArray(row.competitors_json),
    scoreTiers: parseJsonRecord(row.score_tiers_json),
    coreKeywords: parseJsonArray(row.core_keywords_json),
    longTailKeywords: parseJsonArray(row.long_tail_keywords_json),
    forbiddenWords: parseJsonArray(row.forbidden_words_json),
    industry: row.industry,
    articleTypes: parseArticleTypes(row.article_types_json),
  };
}

/**
 * 读取项目的品牌配置。未配置时返回该 projectId 的全空默认值（不写库）。
 * JSON 列损坏时也回退到默认，保证调用方永远拿到合法 BrandConfig。
 */
export function getBrandConfig(projectId: number): BrandConfig {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM project_brand_configs WHERE project_id = ?')
    .get(projectId) as BrandConfigRow | undefined;
  return row ? rowToConfig(row) : emptyConfig(projectId);
}

/**
 * 部分更新项目品牌配置（仅传入字段生效；数组/对象整体替换，不拼接）。
 * 使用 upsert（project_id 作主键），未存在的行自动创建。返回更新后的完整配置。
 */
export function updateBrandConfig(
  projectId: number,
  patch: Partial<Omit<BrandConfig, 'projectId'>>,
): BrandConfig {
  const current = getBrandConfig(projectId);
  const merged: BrandConfig = {
    ...current,
    ...patch,
    projectId, // 防止 patch 误带 projectId
  };

  const db = getDb();
  db.prepare(
    `INSERT INTO project_brand_configs (
       project_id, target_brand, competitors_json, score_tiers_json,
       core_keywords_json, long_tail_keywords_json, forbidden_words_json,
       industry, article_types_json, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
     ON CONFLICT(project_id) DO UPDATE SET
       target_brand          = excluded.target_brand,
       competitors_json      = excluded.competitors_json,
       score_tiers_json      = excluded.score_tiers_json,
       core_keywords_json    = excluded.core_keywords_json,
       long_tail_keywords_json = excluded.long_tail_keywords_json,
       forbidden_words_json  = excluded.forbidden_words_json,
       industry              = excluded.industry,
       article_types_json    = excluded.article_types_json,
       updated_at            = datetime('now')`,
  ).run(
    merged.projectId,
    merged.targetBrand,
    JSON.stringify(merged.competitors),
    JSON.stringify(merged.scoreTiers),
    JSON.stringify(merged.coreKeywords),
    JSON.stringify(merged.longTailKeywords),
    JSON.stringify(merged.forbiddenWords),
    merged.industry,
    JSON.stringify(merged.articleTypes),
  );

  return getBrandConfig(projectId);
}

/**
 * 装配 pipeline 第 2 步要注入的品牌配置（A3 类型驱动 pipeline 的 brand-config seam）。
 *
 * 这是 pipeline 调用的边界函数 —— T3a 等 pipeline 骨架在此取配置后注入到 SKILL.md
 * 的 user message。今日为 getBrandConfig 的直通封装；刻意独立成一个导出函数，让
 * pipeline 依赖"装配"语义而非存储细节，未来的富化逻辑（如从 enterprise_facts 推导
 * 关键词、根据行业补默认禁用词）在此挂接，调用方无需感知。
 */
export function assembleBrandConfig(projectId: number): BrandConfig {
  return getBrandConfig(projectId);
}

/**
 * 检测项目是否已配置品牌配置（行存在）。
 *
 * getBrandConfig 在行缺失时返回全空默认值，无法区分「未配置」与「配置为空」。
 * 本函数供 GEOFlow 阶段状态聚合使用——判断 ① 企业资料阶段是否「完成」。
 * 仅检测行存在性，不解析 JSON 列内容。
 */
export function existsBrandConfig(projectId: number): boolean {
  const db = getDb();
  const row = db
    .prepare('SELECT 1 FROM project_brand_configs WHERE project_id = ? LIMIT 1')
    .get(projectId);
  return row !== undefined;
}
