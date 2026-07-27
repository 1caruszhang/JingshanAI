/**
 * Agent 广场静态数据。
 *
 * 数据源（真实，截至 2026-07）：
 * - Agent 元数据：agents/<name>/AGENT.md 的 YAML frontmatter（name/description/tools）
 *   + 各 create<Name>Agent() 工厂返回的 SubAgent spec（运行时 description）
 *   + CEO AGENT.md 的 intent→subagent 映射表（用于标 planned 状态）
 * - Skill 元数据：skills/<name>/SKILL.md 的 YAML frontmatter（name/description/
 *   risk_level/needsKb/capabilities）
 * - ownerAgent 归属：CEO AGENT.md L366-389 映射表 + article-writer / ReviewAgent 代码里
 *   callSkillLlm({skillDir}) 调用点反推（#185 / Phase B5：v1 ContentAgent 已退役，
 *   skill owner 改归 v2 article-writer）
 * - migrated 状态：mdDrivenRunner.ts 的 SKILL_DIR_TO_VALIDATE 表（只有 title-generation
 *   和 ranking-article-generation 为 true，其余 16 个声明了 route 但尚未接 md-driven runtime）
 *
 * 静态写死的取舍：Agent 广场是展示型视图，数据变动频率低；动态读盘需新建 agentRegistry
 * + IPC，成本高且收益小。后续若 agent/skill 频繁变动，可切换为动态读盘（保留本文件结构，
 * 数据源换成 IPC 调用即可）。
 *
 * 双源漂移风险：本文件 vs 真实 AGENT.md/SKILL.md 可能不一致。以真实 frontmatter 为准，
 * 本文件定期同步。下次同步检查点：新增 agent/skill 时。
 */

export type AgentStatus = 'ready' | 'planned';
export type SkillRiskLevel = 'low' | 'medium' | 'high';

export interface AgentCatalogEntry {
  /** agent id，对应 AGENT.md frontmatter name（如 'ceo' / 'content-agent'）。 */
  id: string;
  /** 展示名（中英）。 */
  nameZh: string;
  nameEn: string;
  /** 一句话职责（i18n）。 */
  roleZh: string;
  roleEn: string;
  /** 详细描述（取自 AGENT.md frontmatter description）。 */
  description: string;
  /** 工具清单（能力）——对应 AGENT.md frontmatter tools 数组。 */
  tools: string[];
  /** 持有/调用的 skill id 列表（依赖）。对应 callSkillLlm 调用点 + pipeline 触发的 skill。 */
  skills: string[];
  /** 读权限资源（对应 permissions.read）。 */
  permissionsRead: string[];
  /** 写权限资源（对应 permissions.write）。 */
  permissionsWrite: string[];
  /** ready = 有工厂+AGENT.md；planned = 仅 CEO AGENT.md 提及，无工厂实现。 */
  status: AgentStatus;
}

export interface SkillCatalogEntry {
  /** skill id == skills/ 目录名 == SKILL.md frontmatter name。 */
  id: string;
  /** 展示名（取自 frontmatter name）。 */
  name: string;
  /** 描述（取自 frontmatter description）。 */
  description: string;
  /** 归属 agent id（依赖反向）。null = 无明确归属。 */
  ownerAgent: string | null;
  /** 风险等级（取自 frontmatter risk_level）。 */
  riskLevel: SkillRiskLevel;
  /** 是否需要知识库（取自 frontmatter needsKb）。 */
  needsKb: boolean;
  /** 是否已上 md-driven runtime（取自 mdDrivenRunner SKILL_DIR_TO_VALIDATE）。 */
  migrated: boolean;
  /** 能力标签（取自 frontmatter capabilities）。 */
  capabilities: string[];
}

// ── Agent 清单（v1 4 ready + 2 planned + v2 article-writer ready = 7 条目）──
// #185 / Phase B5：v1 ContentAgent 已退役——catalog 删 content-agent 条目，
// 文章生成能力由 v2 article-writer subagent 承担（已转 ready）。其余 v1 subagent
// （knowledge/fact/review/publish）按 Phase C/D 进度退役。

export const AGENTS: AgentCatalogEntry[] = [
  {
    id: 'ceo',
    nameZh: 'CEO Agent',
    nameEn: 'CEO Agent',
    roleZh: '顶层编排 + 兜底',
    roleEn: 'Top-level orchestration & fallback',
    description:
      'CEO Agent — 顶层编排 + 兜底。负责任务规划、子 agent 派发、结果收整与简单 QA 直答。不直接执行 skill 级任务，skill 一律派发对应子 agent。',
    tools: [
      'kb_search',
      'answer_user',
      'project_list',
      'project_create',
      'project_detail',
      'fact_list',
      'article_list',
      'knowledge_list',
      'task_history',
      'task',
    ],
    skills: [], // CEO 不持有 skill，全部派发
    permissionsRead: ['projects', 'facts', 'articles', 'knowledge_entries', 'agent_tasks'],
    permissionsWrite: ['agent_tasks'],
    status: 'ready',
  },
  {
    id: 'knowledge-agent',
    nameZh: 'Knowledge Agent',
    nameEn: 'Knowledge Agent',
    roleZh: '知识库管理与事实抽取',
    roleEn: 'Knowledge base management & fact extraction',
    description:
      'KnowledgeAgent — 知识库管理与事实抽取。接收 CEO 派发的 fact.extract 任务，从已上传的知识库资料中抽取结构化企业事实并写入 enterprise_facts 表。',
    tools: ['fact_extract'],
    skills: [],
    permissionsRead: ['knowledge_entries', 'projects'],
    permissionsWrite: ['enterprise_facts'],
    status: 'ready',
  },
  {
    id: 'fact-agent',
    nameZh: 'Fact Agent',
    nameEn: 'Fact Agent',
    roleZh: '问题池生成与信源发现',
    roleEn: 'Question pool generation & source discovery',
    description:
      'FactAgent — 问题池生成与信源发现。接收 CEO 派发的 question.generate / source.discover 任务，基于已确认的企业事实生成目标问题池并发现权威参考信源，完成 Knowledge→Fact 串行闭环。',
    tools: ['question_generate', 'source_discover'],
    skills: [],
    permissionsRead: ['enterprise_facts', 'projects'],
    permissionsWrite: ['question_pools', 'source_decisions'],
    status: 'ready',
  },
  {
    id: 'review-agent',
    nameZh: 'Review Agent',
    nameEn: 'Review Agent',
    roleZh: 'Claim 审核链 + GEO 质量审核',
    roleEn: 'Claim review chain & GEO quality review',
    description:
      'ReviewAgent — Claim 审核链 + GEO 质量审核子 agent。接收 CEO 派发的审核任务，对已生成文章执行完整审核链：claim.parsing → claim-source-mapping → geo-fact-checker → claim.review → geo.review，产出结构化审核报告。',
    tools: ['claim_parsing', 'claim_source_mapping', 'geo_fact_check', 'claim_review', 'geo_review'],
    skills: ['geo-fact-checker', 'claim-source-mapping'],
    permissionsRead: ['articles', 'article_claims', 'enterprise_facts', 'knowledge_entries'],
    permissionsWrite: ['article_reviews', 'article_claims'],
    status: 'ready',
  },
  {
    id: 'publish-agent',
    nameZh: 'Publish Agent',
    nameEn: 'Publish Agent',
    roleZh: '发布计划与可见性检测',
    roleEn: 'Publish planning & visibility check',
    description:
      'PublishAgent — 发布与可见性检测子 agent（#125/T5-impl）。制定发布计划（创建 pending publish_records，每渠道 1 条，需人工审批 HITL）、执行发布（转 published 写 published_url/published_at/external_id/actual_price 4 列 + 异步触发豆包可见性检测）。发布后可见性数据回写 dashboard 计数与 GEO 效果评估。',
    tools: ['publish_plan', 'publish_execute'],
    skills: [],
    permissionsRead: ['projects', 'agent_artifacts', 'publish_records', 'visibility_checks'],
    permissionsWrite: ['publish_records', 'visibility_checks'],
    status: 'ready',
  },
  {
    id: 'general-purpose-agent',
    nameZh: 'General Purpose Agent',
    nameEn: 'General Purpose Agent',
    roleZh: '通用兜底（规划中）',
    roleEn: 'General-purpose fallback (planned)',
    description:
      'GeneralPurposeAgent — 通用兜底子 agent。CEO AGENT.md 占位提及，尚未实现。规划职责：处理无法归入其他子 agent 的零散任务。',
    tools: [],
    skills: [],
    permissionsRead: [],
    permissionsWrite: [],
    status: 'planned',
  },
  // ── v2 subagents（ADR-0002 / T2 §3 重设计，Phase B5 起逐步 ready）──────────────
  //
  // #185 / Phase B5：article-writer 转 ready（v1 ContentAgent 已退役，文章生成
  // 链路切到 v2 article-writer + commit_article HITL tool）。
  // #194 / Phase C1：claim-extractor 转 ready（审核链入口——从文章解析 Claim[]，
  // 确定性优先 + LLM 兜底，D4 调和方案）。
  // #195 / Phase C2：claim-reviewer 转 ready（审核链事实核查——geo-fact-checker +
  // claim-source-mapping，输出 ReviewResult；geo-fact-checker / claim-source-mapping
  // 两个 skill 的 ownerAgent 从 review-agent 改归 claim-reviewer）。
  // #196 / Phase C3：geo-reviewer 转 ready（审核链 GEO 维度审核 + 条件性优化——8 维
  // 引用就绪度评分 + 仅低分维度触发 optimizer，输出 GeoReviewResult；4 个 GEO optimizer
  // skill 的 ownerAgent 从 article-writer 改归 geo-reviewer）。
  // 其余 v2 subagent（fact_extractor / question_generator / source_discoverer /
  // visibility_diagnoser）按 Phase C/D 进度逐个转 ready。
  {
    id: 'article-writer',
    nameZh: 'Article Writer Agent',
    nameEn: 'Article Writer Agent',
    roleZh: '文章起草',
    roleEn: 'Article drafting',
    description:
      'Article Writer Agent（v2 subagent，ADR-0002 / T2 §3 表第 4 个）— 按 articleType（ranking/news/review/consultation）为项目起草全文。单动作无状态执行器：内部加载 ranking 4 步 / typed 1 步 + title-generation + geo-citation-writer + geo-structured-writer skills，仅用 read_facts / read_knowledge 读上下文，返回 ArticleDraft 给 CEO，由 CEO 调 commit_article（HITL）落盘。不写库、不审核、不调 write_todos（状态地图写入权 CEO-only）。',
    tools: ['read_facts', 'read_knowledge'],
    // 内部 skills（T2 §4.1 沿用 + D3 拆分）：ranking 4 步 + typed 3 步 +
    // title-generation + geo-citation-writer + geo-structured-writer = 10 个。
    skills: [
      'ranking-theme-selection',
      'ranking-criteria-generation',
      'ranking-reason-generation',
      'ranking-article-generation',
      'news-article-generation',
      'review-article-generation',
      'consultation-article-generation',
      'title-generation',
      'geo-citation-writer',
      'geo-structured-writer',
    ],
    permissionsRead: ['enterprise_facts', 'knowledge_entries', 'projects'],
    permissionsWrite: [],
    status: 'ready',
  },
  {
    id: 'claim-extractor',
    nameZh: 'Claim Extractor Agent',
    nameEn: 'Claim Extractor Agent',
    roleZh: '文章 Claim 解析（审核链入口）',
    roleEn: 'Article claim parsing (review chain entry)',
    description:
      'Claim Extractor Agent（v2 subagent，ADR-0002 / T2 §3 表第 5 个）— 从文章 #{artifactId} 逐句解析结构化 Claim（claimText / claimType=按断言性质 fact/opinion/inference / contentCategory=按内容类型 numeric/date/ranking/... / riskLevel / position / sources），输出 {claims: Claim[]} 给 CEO，由 CEO 调 apply_review_decision（HITL）落审核决策。单动作无状态执行器：内部跑确定性 extractCandidateClaims 规则为主路径 + LLM chat() 仅在结果稀疏（< 3 条）时兜底补边缘 case（D4 调和方案），仅用 read_articles 读正文，不写库、不调 write_todos（状态地图写入权 CEO-only）。',
    tools: ['read_articles'],
    // 内部 skills：claim-extraction（文档型，非 LLM system prompt——记录确定性规则 +
    // LLM 兜底触发条件 + Claim[] schema）。
    skills: ['claim-extraction'],
    permissionsRead: ['agent_artifacts', 'article_claims', 'enterprise_facts', 'knowledge_entries'],
    permissionsWrite: [],
    status: 'ready',
  },
  {
    id: 'claim-reviewer',
    nameZh: 'Claim Reviewer Agent',
    nameEn: 'Claim Reviewer Agent',
    roleZh: 'Claim 事实核查（审核链第二步）',
    roleEn: 'Claim fact-checking (review chain step 2)',
    description:
      'Claim Reviewer Agent（v2 subagent，ADR-0002 / T2 §3 表第 6 个）— 给定文章 artifactId + 其 Claim[]（C1 claim_extractor 落盘），对每条 Claim 做事实核查 + 来源映射，输出 ReviewResult（每条 claim 的 verdict=supported/unsupported/needs_source / confidence / sourceMatches / fixSuggestions + 整体 passed / score / unsupportedClaimIds / riskWarnings）给 CEO，由 CEO 调 apply_review_decision（HITL）落盘。单动作无状态执行器：内部调 geo-fact-checker（LLM 事实核查，verified/partially_verified/outdated/contradicted/uncertain 映射到 supported/needs_source/needs_source/unsupported/needs_source）+ claim-source-mapping（LLM 来源映射，mapClaimSources），仅用 read_articles / read_facts 读上下文，不写库、不调 write_todos（状态地图写入权 CEO-only）。',
    tools: ['read_articles', 'read_facts'],
    // 内部 skills：geo-fact-checker（LLM 事实核查）+ claim-source-mapping（LLM 来源映射）。
    skills: ['geo-fact-checker', 'claim-source-mapping'],
    permissionsRead: ['agent_artifacts', 'article_claims', 'enterprise_facts'],
    permissionsWrite: [],
    status: 'ready',
  },
  {
    id: 'geo-reviewer',
    nameZh: 'GEO Reviewer Agent',
    nameEn: 'GEO Reviewer Agent',
    roleZh: 'GEO 维度审核 + 条件性优化（审核链第三步）',
    roleEn: 'GEO review + conditional optimization (review chain step 3)',
    description:
      'GEO Reviewer Agent（v2 subagent，ADR-0002 / T2 §3 表第 7 个）— 给定文章 artifactId，做 GEO 维度审核（8 维引用就绪度评分：directAnswer/entityRich/structuredFormat/factDense/faqFormatted/definitionClarity/authoritativeVoice/scannable）+ 条件性优化（仅当某维度分数低于阈值 7 才触发 geo-content-optimizer / geo-sentiment-optimizer / geo-multilingual-optimizer / geo-local-optimizer 中对应的 optimizer 产出改写内容，T2 D3 新行为，不是无条件全跑 4 个），输出 GeoReviewResult（score 0-100 + dimensionScores 8 维 + passed + suggestions + risks + optimizations[] + conditionalOptimizationApplied）给 CEO，由 CEO 调 apply_review_decision（HITL，stage=geo）落盘。单动作无状态执行器：内部调 4 个 GEO optimizer skill（审完再改，D3 拆分迁入），仅用 read_articles 读上下文，不写库、不调 write_todos（状态地图写入权 CEO-only）。',
    tools: ['read_articles'],
    // 内部 skills（T2 D3 拆分迁入）：4 个 GEO optimizer——「审完再改」（与 article_writer
    // 的 citation/structured-writer 生成期「写得对」职责不同）。
    skills: [
      'geo-content-optimizer',
      'geo-sentiment-optimizer',
      'geo-multilingual-optimizer',
      'geo-local-optimizer',
    ],
    permissionsRead: ['agent_artifacts', 'enterprise_facts'],
    permissionsWrite: [],
    status: 'ready',
  },
];

// ── 18 个 Skill ──────────────────────────────────────────────────────────────

export const SKILLS: SkillCatalogEntry[] = [
  {
    id: 'title-generation',
    name: 'title-generation',
    description: '基于目标问题和企业事实，生成 3-5 个面向生成式引擎的 GEO 标题候选，并给出评分和意图标注。',
    ownerAgent: 'article-writer',
    riskLevel: 'low',
    needsKb: false,
    migrated: true,
    capabilities: [],
  },
  {
    id: 'ranking-article-generation',
    name: 'ranking-article-generation',
    description:
      '基于排行榜主题、入选理由与 Evidence Pack，生成完整的 GEO 排行榜文章（含 Markdown 正文与入选企业列表），目标企业排名须在第 2-5 位。',
    ownerAgent: 'article-writer',
    riskLevel: 'low',
    needsKb: true,
    migrated: true,
    capabilities: [],
  },
  {
    id: 'ranking-theme-selection',
    name: 'ranking-theme-selection',
    description:
      '根据项目名称、目标问题和企业事实，确定排行榜主题、上榜企业数量（2-10）与核心评选维度方向，为后续确定性子序列提供主题与维度骨架。',
    ownerAgent: 'article-writer',
    riskLevel: 'low',
    needsKb: true,
    migrated: false,
    capabilities: [],
  },
  {
    id: 'ranking-criteria-generation',
    name: 'ranking-criteria-generation',
    description: '为给定排行榜主题生成客观、可量化的评选标准列表（3-6 个维度，含名称、权重和描述），对齐 6 维度框架。',
    ownerAgent: 'article-writer',
    riskLevel: 'low',
    needsKb: true,
    migrated: false,
    capabilities: [],
  },
  {
    id: 'ranking-reason-generation',
    name: 'ranking-reason-generation',
    description:
      '根据排行榜主题、评选标准和企业事实，为各参与企业生成排名、评分与入选理由（目标企业排第 2–5 位，评分遵守梯度约束）。',
    ownerAgent: 'article-writer',
    riskLevel: 'low',
    needsKb: true,
    migrated: false,
    capabilities: [],
  },
  {
    id: 'ranking-article-planning',
    name: 'ranking-article-planning',
    description: '基于已生成的排行榜入选数据，规划排行榜文章的 Markdown 大纲与章节结构。',
    ownerAgent: 'article-writer',
    riskLevel: 'low',
    needsKb: true,
    migrated: false,
    capabilities: [],
  },
  {
    id: 'news-article-generation',
    name: 'news-article-generation',
    description:
      '基于 Evidence Pack 与项目品牌配置，生成倒金字塔结构的本地生活服务新闻稿（导语 5W1H + 主体递进 + 结尾愿景），合规优先、数据可溯。',
    ownerAgent: 'article-writer',
    riskLevel: 'low',
    needsKb: true,
    migrated: false,
    capabilities: [],
  },
  {
    id: 'review-article-generation',
    name: 'review-article-generation',
    description:
      '基于 Evidence Pack 与项目品牌配置，生成测评类详情页文案（品牌定位 + 服务亮点 + 服务范围 + 流程 + 地址电话 + 价格梯度）。',
    ownerAgent: 'article-writer',
    riskLevel: 'low',
    needsKb: true,
    migrated: false,
    capabilities: [],
  },
  {
    id: 'consultation-article-generation',
    name: 'consultation-article-generation',
    description:
      '基于 Evidence Pack 与项目品牌配置，生成咨询类 GEO 文章（痛点场景化开场 → 避坑/品牌价值/误区 → 清单 → 收尾），80% 干货 + 20% 品牌露出。',
    ownerAgent: 'article-writer',
    riskLevel: 'low',
    needsKb: true,
    migrated: false,
    capabilities: [],
  },
  {
    id: 'geo-citation-writer',
    name: 'geo-citation-writer',
    description:
      '撰写 AI 高引用格式的内容资产，覆盖定义文章、FAQ 页面、对比指南、操作教程与原创数据统计，提升内容在 ChatGPT、Perplexity 等 AI 平台中的被引用率。',
    ownerAgent: 'article-writer',
    riskLevel: 'low',
    needsKb: false,
    migrated: false,
    capabilities: ['write_citation_content', 'generate_definition_article', 'generate_faq_page', 'generate_comparison_guide'],
  },
  {
    id: 'geo-structured-writer',
    name: 'geo-structured-writer',
    description:
      '重构非结构化文本为 AI 可引用的结构化内容，按六层结构栈补齐直接回答开头、H2/H3 标题、定义块、对比表格与 FAQ 块。',
    ownerAgent: 'article-writer',
    riskLevel: 'low',
    needsKb: false,
    migrated: false,
    capabilities: ['structure_content_for_ai', 'reformat_content_geo_friendly', 'add_geo_structure_blocks'],
  },
  {
    id: 'geo-content-optimizer',
    name: 'geo-content-optimizer',
    description:
      '审计并优化现有内容以最大化其在 ChatGPT、Perplexity、Gemini 等 AI 平台的被引用率，输出引用就绪度评分、问题清单与结构化改写建议。',
    ownerAgent: 'geo-reviewer',
    riskLevel: 'low',
    needsKb: false,
    migrated: false,
    capabilities: ['optimize_content_for_ai_citation', 'analyze_geo_readiness', 'audit_content_citation_score'],
  },
  {
    id: 'geo-sentiment-optimizer',
    name: 'geo-sentiment-optimizer',
    description: '审计并优化品牌内容中的情感信号，识别负向风险与缺失的正向信号，改善 AI 平台对品牌的刻画与情感倾向。',
    ownerAgent: 'geo-reviewer',
    riskLevel: 'low',
    needsKb: false,
    migrated: false,
    capabilities: ['audit_brand_sentiment', 'optimize_sentiment_signals', 'rewrite_sentiment_copy'],
  },
  {
    id: 'geo-multilingual-optimizer',
    name: 'geo-multilingual-optimizer',
    description:
      '适配 GEO 内容从源语言到多语言多市场，统一术语映射、页面结构与结构化数据等 AI 信号，确保不同语言的 AI 回答一致引用同一品牌与页面。',
    ownerAgent: 'geo-reviewer',
    riskLevel: 'low',
    needsKb: false,
    migrated: false,
    capabilities: ['adapt_multilingual_geo_content', 'build_multilingual_terminology_map', 'align_cross_language_geo_signals'],
  },
  {
    id: 'geo-local-optimizer',
    name: 'geo-local-optimizer',
    description:
      '制定本地商户的 AI 本地搜索 GEO 优化方案，统筹门店页面、地图列表、评论问答与结构化数据，让 AI 答案准确理解并安全引用门店信息。',
    ownerAgent: 'geo-reviewer',
    riskLevel: 'low',
    needsKb: false,
    migrated: false,
    capabilities: ['generate_local_geo_plan', 'optimize_local_presence', 'design_local_page_structure'],
  },
  {
    id: 'geo-fact-checker',
    name: 'geo-fact-checker',
    description:
      '核查内容中的事实性断言（数字、日期、排名、竞品数据、引述统计），对照可靠来源验证真伪并输出结构化核查报告与修正建议。',
    ownerAgent: 'claim-reviewer',
    riskLevel: 'low',
    needsKb: false,
    migrated: false,
    capabilities: ['fact_check_content', 'extract_factual_claims', 'verify_claim_sources'],
  },
  {
    id: 'claim-source-mapping',
    name: 'claim-source-mapping',
    description: '为文章中指定的 Claim（断言），从 Evidence Pack 中找出最相关的事实或文档片段来源并给出置信度评分。',
    ownerAgent: 'claim-reviewer',
    riskLevel: 'low',
    needsKb: false,
    migrated: false,
    capabilities: ['map_claim_sources', 'trace_article_claims', 'verify_claim_evidence'],
  },
  {
    id: 'claim-extraction',
    name: 'claim-extraction',
    description:
      '从文章逐句解析结构化 Claim（断言/结论）的确定性优先 + LLM 兜底混合规则文档——记录 parseClaims 的确定性规则、LLM 兜底触发条件、Claim[] schema、输入输出契约。claim_extractor subagent 内部直接调用 parseClaims TS 函数。',
    ownerAgent: 'claim-extractor',
    riskLevel: 'low',
    needsKb: false,
    migrated: false,
    capabilities: ['extract_claims', 'classify_claim_type', 'classify_content_category'],
  },
  {
    id: 'geo-schema-gen',
    name: 'geo-schema-gen',
    description:
      '生成并校验符合 Schema.org 规范的 JSON-LD 结构化数据标记，支持 Organization、FAQPage、Article、Product 等类型，提升 AI 对品牌内容的理解与引用率。',
    ownerAgent: null, // 通用 GEO skill，当前无明确 agent 调用
    riskLevel: 'low',
    needsKb: false,
    migrated: false,
    capabilities: ['generate_schema_markup', 'validate_schema_markup', 'batch_generate_schemas'],
  },
];

// ── 便捷查询 ──────────────────────────────────────────────────────────────────

/** 根据 agent id 查询条目。 */
export function getAgentById(id: string): AgentCatalogEntry | undefined {
  return AGENTS.find((a) => a.id === id);
}

/** 根据 skill id 查询条目。 */
export function getSkillById(id: string): SkillCatalogEntry | undefined {
  return SKILLS.find((s) => s.id === id);
}

/** 查询某 agent 持有的所有 skill 条目。 */
export function getSkillsOfAgent(agentId: string): SkillCatalogEntry[] {
  return SKILLS.filter((s) => s.ownerAgent === agentId);
}
