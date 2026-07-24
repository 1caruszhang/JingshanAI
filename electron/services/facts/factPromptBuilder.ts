import {FACT_TYPES, FACT_TYPE_LABELS, isFactType, type FactType} from './factTypes.ts';

export const FACT_EXTRACTION_PROMPT_VERSION = 'fact-extraction.prompt-contract.v2';
export const FACT_ONTOLOGY_PROMPT_VERSION = 'fact-ontology.prompt-contract.v2';

export interface FactChunkContext {
  chunkId: number;
  entryId: number;
  entryTitle: string;
  chunkText: string;
}

/**
 * Builds the `fact_type` reference list shown to the LLM. When `factTypes` is
 * provided (domain-narrowed), only those types are listed; otherwise the full
 * ontology is used.
 */
function buildFactTypeList(factTypes?: readonly string[]): string {
  const types = (factTypes && factTypes.length > 0 ? factTypes : FACT_TYPES).filter((t) =>
    isFactType(t as string),
  ) as readonly string[];
  return types.map((t) => `- ${t}: ${FACT_TYPE_LABELS[t as FactType]}`).join('\n');
}

function buildChunkBlocks(chunks: FactChunkContext[]): string {
  return chunks
    .map(
      (c, idx) =>
        `【片段 ${idx + 1}】\nchunk_id: ${c.chunkId}\n来源条目: ${c.entryTitle}\n内容:\n${c.chunkText}`,
    )
    .join('\n\n---\n\n');
}

/**
 * Shared evidence-tier contract — the heart of prompt-contract.v2.
 * Tells the LLM how to classify each fact's evidence and what source_quote /
 * reasoning_note rules apply per tier. doc/inferred_facts_design.md §2–3.
 */
const EVIDENCE_TIER_CONTRACT = `证据层级（evidence_tier）—— 每条事实必须标注，决定该事实的证据强度：
- verbatim（原文直取）：事实值直接来自原文某处。source_quote 必须非空，且必须是能从对应片段精确找到的原文短语/句子（可做标点归一化，但不能改写语义）。
- synthesized（原文归纳）：事实值是对一个或多个片段信息的归纳总结（如从"经营范围:汽车用品销售"归纳出行业为"汽车用品"）。source_quote 必须非空，可引用多个片段的原文（用"；"连接）；校验时至少要有一段能在原文找到。
- inferred（推断）：原文没有明确表达，但可由现有信息合理推断（如核心优势、信任背书这类需要综合判断的结论）。source_quote 可为空字符串；此时 reasoning_note 必须填写，说明推断依据（引用了哪些片段的什么信息、推理逻辑）。

置信度（confidence）请按层级如实给出参考区间：verbatim 给 0.80-1.00；synthesized 给 0.55-0.79；inferred 给 0.30-0.59。不要给自己的推断打高分。`;

/**
 * Shared output-spec block, embedded in both prompts so the JSON contract is
 * identical across the free-extraction and ontology-fill paths.
 */
const OUTPUT_SPEC = `输出要求：
1. 输出必须是合法的 JSON 对象，不要包含任何 Markdown 代码块或解释性文字。
2. JSON 结构为：{"facts": [...], "missing_fields": [...], "risk_warnings": [...]}
3. 每条事实必须包含以下字段：
   - fact_type: 事实类型（必须是给定枚举之一，不能自由创造）
   - fact_value: 提取的事实值，保持原文语义，可适当精简但不得凭空捏造
   - evidence_tier: 证据层级，必须是 "verbatim" | "synthesized" | "inferred" 之一
   - source_chunk_id: 来源片段的 chunk_id（整数）。inferred 类若确无单一来源，可为 null
   - source_quote: verbatim/synthesized 必须非空且真实存在于片段中；inferred 可为空字符串
   - confidence: 置信度（0.0 - 1.0），按上方层级区间给出
   - reasoning_note: 简要说明抽取/推断理由。inferred 类必填（说明推断依据）；其他类可选
4. 优先产出 verbatim / synthesized 类事实；只有当某关键字段（如行业、核心优势）原文未明确表达时，才用 inferred 补全，并在 reasoning_note 中说明依据。
5. 如果同一条信息在多个片段出现，只保留最完整、置信度最高的一条。
6. 不要输出 project_id、source_entry_id 等字段。
7. missing_fields: 从给定枚举中列出文本中明显缺失、且无法合理推断的关键类型。
8. risk_warnings: 如果信息存在矛盾、联系方式不完整、地址模糊、或某条事实为推断但风险较高（如核心优势/信任背书为推断），请给出简短警告。`;

export function buildFactExtractionMessages(context: {
  chunks: FactChunkContext[];
  projectName?: string;
  /** Optional domain-narrowed set; when omitted the full FACT_TYPES is used. */
  factTypes?: readonly string[];
}): {system: string; user: string} {
  const factTypeList = buildFactTypeList(context.factTypes);
  const chunkBlocks = buildChunkBlocks(context.chunks);

  const system = `你是一位企业信息结构化提取专家。请根据用户提供的文本片段，抽取企业的关键经营事实。

可抽取的事实类型（fact_type）必须是以下枚举之一，不能自由创造：
${factTypeList}

${EVIDENCE_TIER_CONTRACT}

${OUTPUT_SPEC}`;

  const user = `请从以下企业资料片段中抽取事实：${context.projectName ? `\n企业/项目：${context.projectName}` : ''}

${chunkBlocks}`;

  return {system, user};
}

export function buildOntologyFillMessages(context: {
  chunks: FactChunkContext[];
  projectName?: string;
  alreadyFilledTypes: readonly string[];
}): {system: string; user: string} {
  const {chunks, projectName, alreadyFilledTypes} = context;

  const alreadyFilledSet = new Set(alreadyFilledTypes);
  const missingTypes = FACT_TYPES.filter((t) => !alreadyFilledSet.has(t));

  const missingFieldList =
    missingTypes.length > 0
      ? missingTypes.map((t) => `- ${t}: ${FACT_TYPE_LABELS[t as FactType]}`).join('\n')
      : '（全部已填写）';

  const filledFieldList =
    alreadyFilledTypes.length > 0
      ? alreadyFilledTypes.map((t) => `- ${t}: ${FACT_TYPE_LABELS[t as FactType] ?? t}`).join('\n')
      : '（无）';

  const chunkBlocks = buildChunkBlocks(chunks);

  const system = `你是一位企业信息结构化提取专家。用户已通过表单手动填写了部分企业事实字段，请你从提供的文档片段中补全尚未填写的缺失字段。

已有手填字段（不需要再提取，跳过即可）：
${filledFieldList}

需要从文档中提取/补全的缺失字段（fact_type 必须是以下之一）：
${missingFieldList}

完整可用的事实类型参考：
${buildFactTypeList()}

${EVIDENCE_TIER_CONTRACT}

${OUTPUT_SPEC}

补充约束：
- 仅抽取以上"缺失字段"列表中的字段，不要抽取已有手填字段。
- 如果文档中找不到某个缺失字段的信息、且无法合理推断，在 missing_fields 中列出该字段。
- source_quote 要求：verbatim/synthesized 类必须真实存在于片段中（inferred 类按上方规则可为空）。`;

  const user = `请从以下企业资料片段中补全缺失字段：${projectName ? `\n企业/项目：${projectName}` : ''}

${chunkBlocks}`;

  return {system, user};
}
