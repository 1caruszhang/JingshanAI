/**
 * geoflow/prompt/templateEngine.ts
 *
 * GEOFlow prompt 模板引擎的纯 TS 移植。两段正则替换：
 *
 *   1. 条件块 `{{#if name}}...{{/if}}`：name 是已知变量（title/keyword/knowledge，
 *      大小写不敏感）且值非空 → 保留 inner；否则删除整块。
 *   2. 变量替换 `{{name}}`：已知变量按值替换（已知但为空 → 空串）；
 *      未知变量保留原 token 不动。
 *
 * 已知变量名定义在 KNOWN_PROMPT_VARS。GEOFlow 的 prompt 文案用 `{{title}}`、
 * `{{#if keyword}}{{keyword}}{{/if}}`、`{{#if Knowledge}}{{Knowledge}}{{/if}}`
 * 三种（注意 Knowledge 大写 K，靠大小写不敏感匹配）。
 *
 * 设计权威：参考/GEOFlow/app/Services/GeoFlow/WorkerExecutionService.php:552-584
 */

import {KNOWN_PROMPT_VARS} from '../workflow/types.ts';

/** 模板变量上下文：已知变量名 → 字符串值。 */
export interface PromptContext {
  title?: string;
  keyword?: string;
  knowledge?: string;
}

const CONDITIONAL_RE = /\{\{#if\s+([A-Za-z_][A-Za-z0-9_]*)\s*\}\}(.*?)\{\{\/if\}\}/gsu;
const VARIABLE_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/gu;

function isKnownVar(name: string): boolean {
  return KNOWN_PROMPT_VARS.includes(name.toLowerCase());
}

function contextValue(ctx: PromptContext, name: string): string {
  switch (name.toLowerCase()) {
    case 'title':
      return ctx.title ?? '';
    case 'keyword':
      return ctx.keyword ?? '';
    case 'knowledge':
      return ctx.knowledge ?? '';
    default:
      return '';
  }
}

/**
 * 渲染 prompt 模板。两段正则顺序执行：先条件块，后变量。
 *
 * 已知变量为空时：条件块整体丢弃；裸变量替换为空串。
 * 未知变量：条件块原样保留（不视为已知）；裸变量保留 `{{name}}` token。
 *
 * @param template 原始模板字符串。
 * @param context 变量上下文。
 */
export function renderPromptTemplate(template: string, context: PromptContext): string {
  // 阶段 1：条件块。对每个 {{#if name}}...{{/if}}，若 name 是已知变量：
  // 值非空 → 保留 inner；值空 → 删除整块。未知 name → 原样保留（包括外层标记）。
  const afterConditional = template.replace(
    CONDITIONAL_RE,
    (fullMatch, varName: string, inner: string) => {
      if (!isKnownVar(varName)) return fullMatch;
      const value = contextValue(context, varName);
      return value.trim() !== '' ? inner : '';
    },
  );

  // 阶段 2：变量替换。已知变量按值替换（包括已知但为空 → 空串）；
  // 未知变量保留 `{{name}}` 原始 token。
  return afterConditional.replace(VARIABLE_RE, (fullMatch, varName: string) => {
    if (!isKnownVar(varName)) return fullMatch;
    return contextValue(context, varName);
  });
}

/**
 * 模板是否显式引用了已知上下文变量（任意形式：裸变量或条件块）。
 *
 * 用于决定是否需要 appendSmartPromptContext：若模板已显式用 {{title}} 等，
 * 说明作者已经把上下文写进 prompt，不再追加；否则追加"任务上下文"块。
 *
 * 注意：只有引用了**已知**变量（title/keyword/knowledge）才返回 true。
 * 只引用未知变量（如 {{customVar}}）不视为"显式上下文"，仍会触发追加。
 */
export function promptHasKnownContextVariables(template: string): boolean {
  for (const m of template.matchAll(VARIABLE_RE)) {
    if (m[1] && isKnownVar(m[1])) return true;
  }
  for (const m of template.matchAll(CONDITIONAL_RE)) {
    if (m[1] && isKnownVar(m[1])) return true;
  }
  return false;
}
