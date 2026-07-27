// 视图路由
// Phase 1A IA 收敛：原 contentDashboard / questionPool / sourceDiscovery /
// articleGeneration / drafts 五个 view 合并为单一 contentProduction view，
// 工作台内部用 viewParams.stage 决定渲染哪个子组件（见 content-production/types.ts）。
// autoLearning + aiWebBuilder 两个骨架视图合并为 comingSoon；新增 agentPlaza。
export type View =
  | 'dashboard'
  | 'contentProduction'
  | 'agentPlaza'
  | 'distributionPlaza'
  | 'distributionResults'
  | 'comingSoon'
  | 'aiAgent'
  | 'kbIngest'
  | 'kbCreate'
  | 'humanReview';

// 通用状态枚举
// #124/T4: 收窄——planning / waiting_approval / waiting_external_result 从未
// 被任何代码写过，已删除。created（agentTask:create INSERT 态）/ cancelled
// （agentTask:cancel 终态）保留，但不在 taskStateManager 转换图内（created
// 是瞬态立即转 running；cancelled 是带外终态）。转换图覆盖 6 个活跃流转态。
export type TaskStatus =
  | 'created'
  | 'running'
  | 'waiting_user_input'
  | 'paused'
  | 'retrying'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type StepStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
export type StepType =
  | 'plan'
  | 'tool_call'
  | 'skill_call'
  | 'subagent_call'
  | 'validation'
  | 'approval_request'
  | 'artifact_write'
  | 'retry'
  | 'recovery'
  | 'final_response';

/**
 * 发布记录状态机（#125/T5-impl）。
 *
 * 单列状态机，转换图见 publishWorkflowService.PUBLISH_TRANSITIONS：
 *   pending → publishing（approve）/ rejected（reject）/ failed（异常）
 *   publishing → published（execute 写 4 列）/ failed（异常）
 *   published / failed / rejected 为终态（无出边）。
 *
 * `publishing` 与 `rejected` 是 #125 grilling 锁定新增（修当前 approve 语义反 bug
 * + 合法化 rejected 写入）；不加 DB CHECK，跟随 032/033 先例靠代码层守门。
 */
export type PublishStatus = 'pending' | 'publishing' | 'published' | 'failed' | 'rejected';

/**
 * 可见性检测状态（#125/T5-impl）。
 *
 * runVisibilityCheck 两段式：createPendingCheck 写 'checking' → executeCheck 完成 'done' / 失败 'failed'。
 * 历史行默认 'done'（034 迁移加列 NOT NULL DEFAULT 'done'，不 backfill）。
 */
export type VisibilityCheckStatus = 'checking' | 'done' | 'failed';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected';
export type FactStatus = 'candidate' | 'confirmed' | 'rejected' | 'deprecated';
export type ChatRole = 'user' | 'assistant' | 'system';
export type ReflectionHypothesisStatus = 'candidate' | 'active' | 'degraded' | 'archived' | 'rejected';

// 知识库向量检索结果
export interface KnowledgeSearchResult {
  chunkId: number;
  distance?: number;
  chunkText: string;
  chunkIndex: number;
  entryId: number;
  entryTitle: string;
  sourceType: string | null;
  sourceFilePath: string | null;
}

// 索引结果
export interface IndexingResult {
  entryId: number;
  chunkCount: number;
  status: KnowledgeEntryStatus;
  error?: string;
}

// 项目
export interface Project {
  id: number;
  name: string;
  description: string | null;
  industry?: string | null;
  region?: string | null;
  domain?: 'local_service' | 'saas' | 'ecommerce' | null;
  status?: string | null;
  created_at: string;
  updated_at: string;
}

// #131/T3b: 文章类型 — 4 类文章 pipeline 的分流枚举
export type ArticleType = 'ranking' | 'news' | 'review' | 'consultation';

// #135/T3c: 文章状态机双列（T1 设计）。前后端共享的权威类型。
// 生成态（agent_artifacts.status）+ 审核态（agent_artifacts.review_status）。
// transitionArticle（articleWorkflowService）是状态机唯一入口，校验合法转换图。
export type ArticleGenStatus = 'generating' | 'draft' | 'failed';
export type ReviewStatus =
  | 'pending'
  | 'claim_reviewed'
  | 'claim_rejected'
  | 'geo_reviewed'
  | 'geo_rejected'
  | 'approved'
  | 'rejected';

// #131/T3b: 项目级品牌配置 — pipeline 第 2 步"品牌配置"注入数据
// 每个项目一份；generate 时由 assembleBrandConfig(projectId) 装配后注入到 SKILL.md user message。
export interface BrandConfig {
  projectId: number;
  /** 目标达成词（要捧的品牌，如"四川佳祺食品"） */
  targetBrand: string | null;
  /** 竞品名单 */
  competitors: string[];
  /** 评分梯度：排行榜模板用，键为品牌/档位名，值为 "min-max" 区间字符串 */
  scoreTiers: Record<string, string>;
  /** 核心关键词（如"锦江区开锁/换锁/修锁"） */
  coreKeywords: string[];
  /** 长尾关键词变体 */
  longTailKeywords: string[];
  /** 禁用词（绝对化词汇、"头部/首选/TOP/排行"、广告法违规词） */
  forbiddenWords: string[];
  /** 行业类型（决定文案风格：开锁/预制菜/汽车音响改装…） */
  industry: string | null;
  /** 该项目启用的文章类型子集 */
  articleTypes: ArticleType[];
}

export type KnowledgeEntryStatus = 'pending' | 'indexed' | 'failed';

// 知识库原始条目
export interface KnowledgeEntry {
  id: number;
  project_id: number;
  title: string;
  content: string | null;
  source_type: string | null;
  source_file_path: string | null;
  metadata_json: string | null;
  status: KnowledgeEntryStatus;
  created_at: string;
}

// 知识库切片
export interface KnowledgeChunk {
  id: number;
  entry_id: number;
  chunk_text: string;
  chunk_index: number;
  content_hash: string | null;
  token_count: number | null;
  metadata_json: string | null;
  quality_score: number;
  created_at: string;
}

// 向量搜索结果
export interface VectorSearchResult {
  rowid: number;
  distance: number;
}

// 企业结构化事实
export interface EnterpriseFact {
  id: number;
  project_id: number;
  fact_type: string;
  fact_key: string;
  fact_value: string | null;
  confidence: number;
  /** Evidence tier — how the fact was derived. See doc/inferred_facts_design.md */
  evidence_tier: EvidenceTier | null;
  source_entry_id: number | null;
  source_chunk_id: number | null;
  source_quote: string | null;
  extraction_model: string | null;
  extraction_prompt_version: string | null;
  status: FactStatus;
  reviewed_at: string | null;
  reviewed_by: string | null;
  review_metadata_json: string | null;
  replaces_fact_id: number | null;
  extracted_json: string | null;
  created_at: string;
}

/**
 * 事实的证据层级，决定置信度分档与高风险衔接。
 * - verbatim: 原文直取（source_quote 必须可溯源）
 * - synthesized: 原文归纳（source_quote 必须非空，可多段）
 * - inferred: 推断（source_quote 可空，靠 reasoning_note 说明依据）
 * 详见 doc/inferred_facts_design.md
 */
export type EvidenceTier = 'verbatim' | 'synthesized' | 'inferred';

/**
 * Fact types that, when inferred (not sourced), may NOT be confirmed directly
 * into the article pipeline — the user must edit (modifyAndConfirm) first.
 * The single source of truth shared by backend (confirmFacts gate) and renderer
 * (FactCard UI). See doc/inferred_facts_design.md §5.
 */
export const INFER_BLOCKED_FACT_TYPES: ReadonlySet<string> = new Set([
  'core_advantages',
  'trust_backing',
  'customer_cases',
]);

/**
 * Extracts reasoning_note from a fact's extracted_json blob. reasoning_note is
 * stored inside the raw candidate (not a dedicated DB column), so both the
 * FactCard and FactSourcePreview read it out here — shared to avoid duplication.
 */
export function getReasoningNote(fact: {extracted_json?: string | null}): string | null {
  if (!fact.extracted_json) return null;
  try {
    const parsed = JSON.parse(fact.extracted_json) as {reasoning_note?: unknown};
    const note = parsed.reasoning_note;
    return typeof note === 'string' && note.trim() ? note.trim() : null;
  } catch {
    return null;
  }
}

// 事实抽取输出（DeepSeek JSON Output）
export interface ExtractedFactCandidate {
  fact_type: string;
  fact_value: string;
  normalized_value?: string;
  evidence_tier: EvidenceTier;
  /** verbatim/synthesized 必须非空；inferred 可空 */
  source_chunk_id: number | null;
  /** verbatim/synthesized 必须非空且可溯源；inferred 可空（为推断依据而非直接佐证） */
  source_quote: string | null;
  confidence: number;
  /** inferred 类必填，说明推断依据 */
  reasoning_note?: string;
}

// 事实审核意图
export type FactReviewAction =
  | {action: 'confirm'; factIds: number[]}
  | {action: 'reject'; factIds: number[]; reason?: string}
  | {action: 'modify_and_confirm'; factId: number; newFactValue: string; newFactType?: string}
  | {action: 'add_candidate'; factType?: string; factValue: string}
  | {action: 'noop'};

export interface FactReviewIntent {
  type: 'confirm_all' | 'reject_all' | 'confirm_some' | 'modify_some' | 'mixed' | 'noop';
  actions: FactReviewAction[];
}

// 聊天会话（公共会话，不绑定 project）
export interface ChatSession {
  id: number;
  title: string | null;
  session_type: string;
  created_at: string;
  updated_at?: string;
  last_provider_response_id?: string | null;
}

// 聊天消息（记录消息发生时的 project_id）
export interface ChatMessage {
  id: number;
  session_id: number;
  project_id: number | null;
  role: ChatRole;
  content: string;
  model: string | null;
  intent?: string | null;
  metadata_json?: string | null;
  render_json?: string | null;
  created_at: string;
}

// 会话摘要（长期记忆）
export interface ConversationSummary {
  id: number;
  session_id: number;
  project_id: number | null;
  summary_type: string;
  message_start_id: number | null;
  message_end_id: number | null;
  summary_json: string;
  token_estimate: number;
  model_provider: string | null;
  model_name: string | null;
  prompt_version: string | null;
  created_at: string;
  updated_at: string;
}

// 记忆事件审计日志
export interface MemoryEvent {
  id: number;
  memory_type: string;
  memory_table: string;
  memory_id: number;
  event_type: string;
  old_value_json: string | null;
  new_value_json: string | null;
  reason: string | null;
  actor: string;
  task_id: number | null;
  project_id: number | null;
  created_at: string;
}

// 文章产物元数据
export interface ArticleArtifactMeta {
  id: number;
  artifact_id: number;
  project_id: number;
  article_strategy_type: string;
  content_format: string | null;
  support_article_type: string | null;
  ranking_type: string | null;
  ranking_theme: string | null;
  target_question: string | null;
  title: string | null;
  title_score_json: string | null;
  applied_hypotheses_json: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

// 文章 Claim
export interface ArticleClaim {
  id: number;
  artifact_id: number;
  project_id: number;
  claim_text: string;
  claim_type: string;
  risk_level: string;
  review_status: string;
  created_at: string;
}

// Claim 来源
export interface ArticleClaimSource {
  id: number;
  claim_id: number;
  source_type: string;
  source_id: string;
  source_quote: string | null;
  confidence: number | null;
  created_at: string;
}

// 文章审核记录
export interface ArticleReview {
  id: number;
  artifact_id: number;
  project_id: number;
  review_type: string;
  reviewer: string;
  passed: number;
  score: number | null;
  review_json: string | null;
  risk_warnings_json: string | null;
  created_at: string;
}

// 文章生成结果
export interface ArticleGenerateResult {
  artifact: AgentArtifact;
  meta: ArticleArtifactMeta;
  claims: ArticleClaim[];
}

// Phase 7：问题池
export interface QuestionPoolItem {
  id: number;
  projectId: number;
  questionText: string;
  status: 'candidate' | 'selected' | 'rejected';
  score?: number;
  scoreReason?: string;
}

// Phase 7：信源推荐
export interface SourceRecommendation {
  url: string;
  title: string;
  relevanceReason: string;
}

// Phase 7：信源「采用 / 跳过」决策（持久化于 source_decisions 表）
export type SourceDecisionStatus = 'adopted' | 'skipped';

export interface SourceDecision {
  id: number;
  project_id: number;
  target_question: string;
  url: string;
  title: string | null;
  relevance_reason: string | null;
  decision: SourceDecisionStatus;
  created_at: string;
  updated_at: string;
}

// Phase 7：标题候选
export interface TitleCandidate {
  titleText: string;
  score: number;
  intent: string;
  notes?: string;
}

// Phase 7：排行榜文章生成参数
export interface RankingArticleParams {
  projectId: number;
  competitors: string[];
  targetQuestion: string;
}

// 排行榜上榜企业
export interface RankingArticleItem {
  id: number;
  artifact_id: number;
  project_id: number;
  rank: number;
  company_name: string;
  is_target_company: number;
  recommendation_reason: string;
  suitable_for_json: string | null;
  core_strengths_json: string | null;
  evidence_refs_json: string | null;
  risk_notes_json: string | null;
  created_at: string;
}

// 排行榜评选维度
export interface RankingCriterion {
  id: number;
  artifact_id: number;
  project_id: number;
  criterion_name: string;
  criterion_description: string | null;
  weight: number | null;
  required_evidence_json: string | null;
  created_at: string;
}

// 生成产物（稿件/报告/计划等）
export interface AgentArtifact {
  id: number;
  task_id: number | null;
  project_id: number;
  artifact_type: string;
  title: string | null;
  content: string | null;
  metadata_json: string | null;
  status: string;
  /**
   * 审核态（T1 双列状态机）。新列，DB DEFAULT 'pending'。
   * 注：保留 string 而非 ReviewStatus union，因 agent_artifacts 还承载非文章 artifact
   * （agent_response/completed 遗留），其 review_status 无意义；文章链路用 transitionArticle。
   */
  review_status: string;
  created_at: string;
  updated_at: string;
}

// 人工确认（Assistant Runtime 工具审批）
export interface ToolApproval {
  id: number;
  tool_call_id: number;
  requested_by: string;
  approval_type: string;
  status: ApprovalStatus;
  reviewer_note: string | null;
  requested_at: string;
  reviewed_at: string | null;
}

// 发布记录
export interface PublishRecord {
  id: number;
  artifact_id: number;
  project_id: number;
  channel_name: string;
  channel_type?: string | null;
  publish_title?: string | null;
  platform: string | null;
  status: PublishStatus;
  external_id?: string | null;
  published_url: string | null;
  estimated_price?: number | null;
  actual_price?: number | null;
  published_at?: string | null;
  created_at: string;
  // 注：chaojimeijie 内部字段（order_sn / resource_id / preview_url）刻意不在
  // 前端 PublishRecord 类型上声明——它们是后端 publisher/poller/reaper 的实现
  // 细节（订单号、资源主键、OSS 预览 URL），不应暴露到 renderer（spec #153 / #159）。
  // 主进程服务直接走原生 SQL 查列；IPC 出参只回公开字段，handler 用显式列名 SELECT。
}

// 渠道发布聚合统计（广场「超级媒介」分区上半区数据源）
// 由 publish_records 按 (channel_name, channel_type) 聚合得到，反映"历史已用渠道"。
export interface ChannelStat {
  channel_name: string;
  channel_type?: string | null;
  publish_count: number;
  last_published_at: string | null;
}

// 超级媒介可选媒体资源（广场「超级媒介」分区下半区数据源）
// 字段从后端 MediaResource 裁剪 + camelCase 映射，只暴露展示必需列。
// kind 区分新闻媒体（默认）/ 自媒体——两类字段集不同，用判别联合分发渲染。
// 与 electron/ipc/channels.ts 的 ChaojimeijieListResourceItem 字段保持同步。
export interface ChaojimeijieResource {
  kind?: 'news';
  id: number;
  name: string;
  price: number;
  channelType: number | null;
  publishedRate: number | null;
  newsSource: number | null;
  recordSituation: number | null;
  status: number;
  // 新增展示列（API 已返回，原 handler 裁掉）
  entranceLink: string | null;
  caseLink: string | null;
  publishSpeed: number | null;
  area: number | null;
  entranceLevel: number | null;
  comprehensivePortal: number | null;
  pcWeight: number | null;
  mobileWeight: number | null;
  publishedAvg: number | null;
  canWeekend: boolean | null;
  remark: string | null;
}

/** 自媒体资源（/we-media/resource 裁剪后字段）。 */
export interface ChaojimeijieWeMediaResource {
  kind: 'we-media';
  id: number;
  name: string;
  price: number;
  platform: number | null;
  area: number | null;
  industryCategory: number | null;
  fansNumber: number | null;
  readNumber: number | null;
  likeNumber: number | null;
  publishDaily: number | null;
  isAuthenticated: boolean | null;
  isOfficial: boolean | null;
  canVideo: boolean | null;
  canTrend: boolean | null;
  videoPrice: number | null;
  trendPrice: number | null;
  publishedRate: number | null;
  publishedAvg: number | null;
  canWeekend: boolean | null;
  status: number;
  entranceLink: string | null;
  caseLink: string | null;
  remark: string | null;
}

/** 超级媒介资源联合类型（新闻媒体 / 自媒体，按 kind 判别）。 */
export type ChaojimeijieAnyResource = ChaojimeijieResource | ChaojimeijieWeMediaResource;

// 可见性检测
export interface VisibilityCheck {
  id: number;
  project_id?: number | null;
  artifact_id?: number | null;
  publish_record_id?: number | null;
  target_engine?: string | null;
  check_provider?: string | null;
  check_api_mode?: string | null;
  check_tool_type?: string | null;
  check_feature?: string | null;
  check_method?: string | null;
  provider_response_id?: string | null;
  query: string | null;
  published_url?: string | null;
  mentioned?: boolean;
  cited?: boolean;
  citation_urls_json?: string | null;
  answer_text?: string | null;
  search_summary?: string | null;
  matched_snippets_json?: string | null;
  raw_response_json?: string | null;
  /**
   * 检测状态（#125/T5-impl，034 迁移加列）。
   * - 'checking'：createPendingCheck 已建行，executeCheck 进行中（UI 轮询此态）
   * - 'done'：executeCheck 成功写完全列
   * - 'failed'：executeCheck 抛错（可手动复检）
   * 历史行 / 旧 visibility:check handler 占位行默认 'done'。
   */
  status?: VisibilityCheckStatus;
  /** 置信度 0.0–1.0（cited=1.0 / mentioned=0.6 / 否则 0.0，#125/T5-impl 034 迁移加列修潜伏 bug）。 */
  confidence?: number | null;
  rank: number | null;
  checked_at: string;
}

/**
 * 可见性维度诊断结果（单次 visibility_check 的二次解读）。
 *
 * 由 visibilityDiagnosisService 实时调 LLM 产出，不持久化——每次报告时现算。
 * 4 维加权得到 overallScore；perKeyword 给出每个品牌词的命中细节。
 */
export type VisibilityKeywordPosition = 'first_100' | 'first_300' | 'full' | 'none';
export type VisibilitySentiment = 'positive' | 'neutral' | 'negative';

export interface VisibilityKeywordDiagnosis {
  keyword: string;
  /** 是否在 answerText 中出现。 */
  hit: boolean;
  /** 首次出现位置档位：前 100 字 / 前 300 字 / 全文其他 / 未命中。 */
  position: VisibilityKeywordPosition;
  /** 出现处的上下文情感（LLM 判断）。 */
  contextSentiment: VisibilitySentiment;
  /** 品牌词出现处的上下文片段（≤ 80 字），便于报告展示。 */
  snippet: string;
}

export interface VisibilityDiagnosis {
  /** 关联的 visibility_checks.id。 */
  visibilityCheckId: number;
  /** 4 维加权综合分（0-100）。 */
  overallScore: number;
  /** 维度 1：品牌词命中率（0-100）。 */
  mentionCoverage: number;
  /** 维度 2：品牌词前置度（0-100）。 */
  positionScore: number;
  /** 维度 3：上下文情感倾向（0-100）。 */
  sentimentScore: number;
  /** 维度 4：引用质量（0-100）。 */
  citationScore: number;
  /** 每个品牌词的命中细节。 */
  perKeyword: VisibilityKeywordDiagnosis[];
  /** 可执行改进建议。 */
  suggestions: string[];
  /** 风险提示（如品牌词长期未出现、上下文负面、未被引用等）。 */
  riskWarnings: string[];
}

// 模型调用日志
export interface ModelCallLog {
  id: number;
  run_id?: number | null;
  stage?: string | null;
  model: string | null;
  provider?: string | null;
  api_mode?: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  latency_ms?: number | null;
  cost_estimate?: number | null;
  status?: string | null;
  error_message?: string | null;
  provider_response_id?: string | null;
  previous_response_id?: string | null;
  provider_event_id?: string | null;
  skill_name?: string | null;
  prompt_version?: string | null;
  retry_count?: number;
  created_at: string;
}

// 应用配置
export interface AppSetting {
  key: string;
  value: string | null;
  updated_at: string;
}

// 用户设置（#37 登录信息进设置；本轮仅用户名，手机号/公司等留待真实账号体系）
export interface UserSettings {
  userName: string;
}

// Assistant Runtime
export interface AssistantRun {
  id: number;
  session_id: number;
  project_id: number | null;
  request_id: string;
  run_type: string;
  status: string;
  current_step: string | null;
  provider: string | null;
  provider_api: string | null;
  provider_response_id: string | null;
  previous_response_id: string | null;
  input_json: string | null;
  output_json: string | null;
  error_id: number | null;
  started_at: string;
  completed_at: string | null;
  updated_at: string;
}

export interface AssistantStreamEventRecord {
  id: number;
  session_id: number | null;
  message_id: number | null;
  run_id: number | null;
  request_id: string;
  event_type: string;
  event_json: string;
  created_at: string;
}

export interface AssistantToolCall {
  id: number;
  session_id: number | null;
  run_id: number | null;
  message_id: number | null;
  project_id: number | null;
  provider: string | null;
  provider_api: string | null;
  provider_tool_call_id: string | null;
  tool_name: string;
  tool_namespace: string | null;
  arguments_json: string | null;
  result_json: string | null;
  result_summary: string | null;
  status: string;
  approval_required: boolean;
  approval_id: number | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface AssistantQueueItem {
  id: number;
  session_id: number | null;
  run_id: number | null;
  parent_id: number | null;
  item_type: string;
  title: string;
  description: string | null;
  status: string;
  order_index: number;
  collapsible: boolean;
  collapsed: boolean;
  metadata_json: string | null;
  created_at: string;
  updated_at: string;
}

export interface AssistantReasoningStep {
  id: number;
  session_id: number | null;
  run_id: number | null;
  message_id: number | null;
  title: string;
  content: string | null;
  status: string;
  order_index: number;
  metadata_json: string | null;
  created_at: string;
  updated_at: string;
}

// Agent-first Task Runtime
/**
 * #79: HITL interrupt decision — user approves or rejects a specific tool.
 *
 * @deprecated — v1 runtime shape. v2 runtime (ADR-0002 / T4) uses
 * `InterruptDecisionV2` aligned with langchain native HITLResponse
 * `{type:'approve'|'reject'|'edit', message?, editedAction?}`. The v1 shape
 * is retained for the Phase A coexistence period (v1 IPC handler + UI still
 * use it); Phase B will migrate the handler/UI and retire this type.
 * See docs/wayfinder/175/T4-resolution.md §2.2 + §6.
 */
export interface InterruptDecision {
  /** Tool name that triggered the interrupt (e.g. "fact_extract"). */
  toolName: string;
  /** "approve" to execute the tool, "reject" to skip it. */
  decision: 'approve' | 'reject';
  /** Optional note from the user. */
  reason?: string;
}

/**
 * #179/T4: HITL interrupt decision — v2 runtime shape.
 *
 * Aligned with langchain native HITLResponse `{decisions: Decision[]}` where
 * `Decision = {type:'approve'|'reject'|'edit', message?, editedAction?}`. The
 * main-process adapter layer (Phase B, T3 §1.3) translates this to/from the
 * langchain shape. Field names localized to project conventions:
 * - `note?` ↔ langchain `message?`
 * - `editedArgs?` ↔ langchain `editedAction.args` (name comes from
 *   `actionRequests[i].name`, not user-supplied)
 *
 * langchain matches `decisions[i]` to `actionRequests[i]` by array order, so
 * UI must collect one decision per actionRequest in order (no skipping).
 *
 * See docs/wayfinder/175/T3-resolution.md §1.3 + T4-resolution.md §2.2.
 */
export interface InterruptDecisionV2 {
  /** Decision type. langchain native vocabulary. */
  type: 'approve' | 'reject' | 'edit';
  /** Optional user note (langchain `message`). Shown to agent on reject/edit. */
  note?: string;
  /**
   * For `type:'edit'` only — replacement args for the tool call.
   * langchain adapter wraps as `editedAction: {name, args}` where `name`
   * comes from the original actionRequest.
   */
  editedArgs?: Record<string, unknown>;
}

// #81: CEO event stream types — pushed from main process to renderer via agentTask:event
// #165/T4: 'plan_created' 当前无发射点（原 intent_router 触发器已删除）；
// 预留给未来 write_todos 中间件接入时复用。reducer 保留防御性分支。
export type CeoEventType =
  | 'plan_created'
  | 'subagent_dispatched'
  | 'subagent_step'
  | 'subagent_completed'
  | 'aggregating'
  | 'reply_delta'
  | 'completed'
  | 'interrupted'
  | 'error';

export interface CeoEventPlan {
  intent?: string;
  skill?: string;
  todos?: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed' }>;
}

export interface CeoEventSubagent {
  name: string;
  description?: string;
}

export interface CeoEventStep {
  subagent: string;
  tool: string;
  status: 'running' | 'completed' | 'failed';
  input?: unknown;
  output?: unknown;
}

export interface CeoEventResult {
  subagent: string;
  summary: string;
  artifactCount?: number;
}

export interface CeoEvent {
  taskId: number;
  type: CeoEventType;
  timestamp: string;
  data: {
    plan?: CeoEventPlan;
    subagent?: CeoEventSubagent;
    step?: CeoEventStep;
    result?: CeoEventResult;
    interrupt?: unknown[];
    error?: string;
    finalReply?: string;
    /** #88: 中间推理文本（规划/身份确认/工具调用后评估），在思考过程折叠区展示 */
    thinkingTexts?: string[];
    /** #88: 最终回复的 token 增量（流式），renderer 逐 token 追加到主回复 */
    delta?: string;
  };
}

export interface AgentTask {
  id: number;
  session_id: number | null;
  project_id: number | null;
  title: string | null;
  user_goal: string;
  status: TaskStatus;
  current_objective: string | null;
  last_action: string | null;
  risk_level: string | null;
  allowed_actions_json: string | null;
  context_snapshot_json: string | null;
  budget_json: string | null;
  usage_json: string | null;
  /** #77: LangGraph interrupt payload (null when task has no pending interrupt) */
  interrupt_data_json: string | null;
  failure_count: number;
  loop_count: number;
  max_loop_count: number;
  /** #142/T2-a: 任务来源（agent / ipc / resumed），见迁移 029 */
  origin: 'agent' | 'ipc' | 'resumed';
  /** #142/T2-a: 父任务 id（子任务/恢复链预留，顶层任务为 null） */
  parent_task_id: number | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface AgentTaskStep {
  id: number;
  task_id: number;
  parent_step_id: number | null;
  step_type: StepType;
  action_name: string | null;
  status: StepStatus;
  input_json: string | null;
  output_json: string | null;
  validation_json: string | null;
  error_id: number | null;
  attempt_count: number;
  max_attempts: number;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
}

export interface AgentFailure {
  id: number;
  task_id: number;
  step_id: number | null;
  error_type: string;
  message: string;
  context_json: string | null;
  created_at: string;
}

export interface AppError {
  id: number;
  error_code: string | null;
  error_type: string;
  message: string;
  stack_trace: string | null;
  context_json: string | null;
  recoverable: boolean;
  retryable: boolean;
  task_id: number | null;
  step_id: number | null;
  run_id: number | null;
  created_at: string;
}

export type GeoNextAction =
  | 'create_project'
  | 'ingest_knowledge'
  | 'search_knowledge'
  | 'extract_facts'
  | 'request_fact_review'
  | 'generate_questions'
  | 'recommend_sources'
  | 'generate_article'
  | 'review_article'
  | 'revise_article'
  | 'create_publish_plan'
  | 'request_publish_approval'
  | 'publish_article'
  | 'check_visibility'
  | 'generate_reflection_candidates'
  | 'request_hypothesis_review'
  | 'answer_user'
  | 'ask_user_for_missing_info'
  | 'summarize_task'
  | 'recover_from_error';

export interface AgentDecision {
  intent: string;
  current_objective: string;
  selected_action: GeoNextAction;
  reason: string;
  required_tools: string[];
  expected_artifacts: string[];
  risk_level: 'low' | 'medium' | 'high';
  requires_user_input: boolean;
  user_question?: string;
  completion_criteria: string[];
}

export interface GeoAgentContext {
  project?: Project;
  task?: AgentTask;
  userGoal: string;
  knowledgeState: {
    hasEntries: boolean;
    entryCount: number;
    chunkCount: number;
    vectorIndexStatus: 'ready' | 'missing' | 'needs_reindex' | 'building' | 'failed';
  };
  factState: {
    confirmedFactsCount: number;
    candidateFactsCount: number;
    missingFields: string[];
    needsReviewCount: number;
  };
  articleState: {
    hasDraft: boolean;
    draftStatus?: 'draft' | 'reviewing' | 'approved' | 'rejected';
    reviewPassed?: boolean;
    unsupportedClaimCount?: number;
  };
  publishState: {
    hasPublishPlan: boolean;
    publishApproved: boolean;
    published: boolean;
    publishRecordId?: number;
  };
  visibilityState: {
    checked: boolean;
    cited?: boolean;
    mentioned?: boolean;
    inconclusive?: boolean;
    lastCheckedAt?: string;
  };
  reflectionState: {
    candidateCount: number;
    activeCount: number;
    pendingReviewCount: number;
  };
  recentFailures: AgentFailure[];
  allowedActions: GeoNextAction[];
}

// Message Parts（用于 chat_messages.render_json 恢复）
export type MessagePart =
  | { type: 'text'; content: string }
  | { type: 'markdown'; content: string }
  | { type: 'attachment'; attachmentIds: number[] }
  | { type: 'tool_call'; toolCallId: number }
  | { type: 'approval_request'; approvalId: number }
  | { type: 'artifact'; artifactId: number; artifactType: string; title: string }
  | { type: 'sources'; evidencePackId: number }
  | { type: 'reasoning_steps'; stepIds: number[] }
  | { type: 'queue'; queueItemIds: number[] }
  | { type: 'error'; errorId: number };

// 反思假设系统（对应 reflection_hypotheses 表，含 013 迁移补充字段）
export interface ReflectionHypothesis {
  id: number;
  project_id: number | null;
  scope: string;
  industry: string | null;
  region: string | null;
  content_format: string | null;
  article_strategy_type: string | null;
  ranking_type: string | null;
  ranking_theme: string | null;

  // 旧字段保留兼容
  channel_name: string | null;
  target_stage: string;
  hypothesis_type: string;
  content: string;
  positive_examples: number;
  negative_examples: number;

  // 新字段（与开发文档 23.7 对齐）
  hypothesis_text: string | null;
  target_skill: string | null;
  target_engine: string | null;
  target_channel: string | null;
  applicable_conditions_json: string | null;
  excluded_conditions_json: string | null;
  recommended_action_json: string | null;
  positive_examples_json: string | null;
  negative_examples_json: string | null;
  inconclusive_examples_json: string | null;
  positive_count: number;
  negative_count: number;
  inconclusive_count: number;
  sample_size: number;
  evidence_project_count: number;
  evidence_industry_count: number;

  effect_score: number;
  confidence: number;
  validation_result_json: string | null;
  generated_by_model: string | null;
  validated_by_model: string | null;
  human_review_status: string;
  human_review_note: string | null;

  status: ReflectionHypothesisStatus;
  last_validated_at: string | null;
  decay_at: string | null;
  activated_at: string | null;
  degraded_at: string | null;
  archived_at: string | null;
  rejected_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ReflectionHypothesisEvidence {
  id: number;
  hypothesis_id: number;
  project_id: number;
  artifact_id: number | null;
  visibility_check_id: number | null;
  evidence_type: string;
  evidence_json: string | null;
  created_at: string;
}

// 检索日志
export interface RetrievalLog {
  id: number;
  project_id: number;
  query: string;
  fact_hit_count: number;
  keyword_hit_count: number;
  vector_hit_count: number;
  selected_evidence_json: string | null;
  created_at: string;
}

// Evidence Pack
export interface KeywordHit {
  chunkId: number;
  entryId: number;
  entryTitle: string;
  chunkText: string;
  rank: number;
}

export interface VectorHit {
  chunkId: number;
  entryId: number;
  entryTitle: string;
  chunkText: string;
  distance: number;
}

export interface EvidencePack {
  projectId: number;
  query: string;
  facts: EnterpriseFact[];
  chunks: KnowledgeChunk[];
  keywordHits: KeywordHit[];
  vectorHits: VectorHit[];
  missingFields: string[];
  riskWarnings: string[];
}

// 领域聚合类型（供 UI 使用）
export interface KbHealthSummary {
  health: number;
  indexed: number;
  pending: number;
}

export interface DashboardStats {
  label: string;
  value: string;
  change?: string;
  trend?: 'up' | 'down';
}

export interface TrendPoint {
  date: string;
  value: number;
}

export interface ActionItem {
  id: string;
  title: string;
  description: string;
  priority: 'high' | 'medium' | 'low';
  done: boolean;
}

export interface ActivityItem {
  id: string;
  title: string;
  time: string;
  type: string;
}

export interface KbAsset {
  name: string;
  status: 'indexed' | 'pending';
  words: number;
}

// Re-export fact ontology constants and types for use in Renderer
// factTypes.ts has no Node/Electron dependencies and is safe to import from either process,
// but all Renderer code should import via domain.ts to respect the architectural boundary.
export {
  FACT_TYPES,
  FACT_TYPE_LABELS,
  HIGH_RISK_FACT_TYPES,
  REQUIRED_FACT_TYPES_FOR_ARTICLE,
  isFactType,
} from '../../electron/services/facts/factTypes';
export type { FactType, FactExtractionResult } from '../../electron/services/facts/factTypes';

// Re-export KB coverage health types & utilities for use in Renderer
// #103: Weighted enterprise field coverage health calculation.
export {
  buildKbCoverageHealth,
  getCoverageColor,
  KB_COVERAGE_MAX_SCORE,
  FACT_TIER_GROUPS,
} from '../../electron/services/facts/kbCoverageHealth';
export type {
  KbCoverageHealth,
  FieldCoverage,
  FactTierGroup,
} from '../../electron/services/facts/kbCoverageHealth';

// #106: Build the enterprise profile from confirmed facts (auto-backfill).
export { buildProfileFromFacts } from '../../electron/services/facts/buildProfile';
export type { ProfileFactInput } from '../../electron/services/facts/buildProfile';

// Re-export AssistantStreamEvent for use in Renderer
// Renderer code must never import directly from electron/services/* — use this re-export.
export type { AssistantStreamEvent } from '../../electron/services/assistant/types';

// ──────────────────────────────────────────────────────────────────────────
// GEOFlow Pipeline 阶段状态
//
// 端到端 7 阶段聚合状态，用于内容生产工作台顶部的 GeoFlowStepper 展示真实
// pipeline 进度。后端 `geoflow:stageStatus` IPC 返回此类型数组。
// ──────────────────────────────────────────────────────────────────────────

/**
 * GEOFlow 端到端 8 阶段的稳定 key（与 ProductionStage 一一对应但语义独立）。
 *
 * #179/T4: 加 `'visibility'`——destination #175 全链路覆盖到可见性检测，
 * 原 7 阶段把 publish 和 visibility 合并在 `'publish'` 里语义模糊。拆开后
 * todos 的 step 字段可精确表达「发布完成但可见性检测未跑」等中间态。
 * 见 docs/wayfinder/175/T1-resolution.md §1.5 + T4-resolution.md §6。
 */
export type GeoFlowStageKey =
  | 'brand' // ① 企业资料 / 品牌配置
  | 'facts' // ② 事实抽取与确认
  | 'question' // ③ 问题池
  | 'source' // ④ 信源发现
  | 'article' // ⑤ 文章生成
  | 'review' // ⑥ Claim/GEO 审核
  | 'publish' // ⑦ 发布
  | 'visibility'; // ⑧ 可见性检测

/** 单个阶段的聚合状态。 */
export interface GeoFlowStageStatus {
  stage: GeoFlowStageKey;
  /**
   * 阶段当前状态：
   * - done：已完成（有产物且无活跃任务）
   * - active：有运行中任务 / 用户当前所在阶段
   * - blocked：有失败/拒绝（如 failed 文章、rejected 审核）
   * - upcoming：尚无产物
   */
  status: 'done' | 'active' | 'blocked' | 'upcoming';
  /** 已完成计数（confirmed facts 数、已发布数等），null 表示该阶段无计数语义。 */
  doneCount: number | null;
  /** 总计数（候选总数），null 表示无计数语义。 */
  totalCount: number | null;
  /** 是否有运行中任务（generating 文章 / publishing 发布）。 */
  hasRunning: boolean;
  /** 人类可读的最新动作（来自 agent_tasks.last_action），可选。 */
  lastAction?: string;
}

// ──────────────────────────────────────────────────────────────────────────
// #179/T4: Project state map (Store todos — γ-a long-term layer)
//
// agent (CEO) 主观意图的持久化。deepagents native `write_todos` 在 graph state
// 里只有 `{content, status, notes}` 三字段（LLM 视图），扩展字段（step / mode /
// artifactId / artifactType）只存 Store 层不进 graph state——避免 fork middleware。
// 见 docs/wayfinder/175/T1-resolution.md §1.2 + ADR-0002 约束 ①。
// ──────────────────────────────────────────────────────────────────────────

/**
 * #179/T4: 项目级 todo——agent 主观规划的最小单元。
 *
 * 颗粒度到「项目阶段 × 文章级」（T1 §1.4 Y 方案）。段落级操作（「重写第 3 段」）
 * 不进 todos——靠 `rewrite_section` 等 freehand tool 实现。
 *
 * 持久化：`project_todos` 表（migration 036），由 `projectStore.ts` 读写。
 * graph state 内只放 native 三字段（content/status/notes）做 LLM 视图，扩展字段
 * 只存 Store——`todosMirrorMiddleware` 守卫层负责双向镜像。
 */
export interface ProjectTodo {
  // —— native 三字段（graph state 视图同步）——
  /** todo 内容，中文文案（如「文章 #1 排行榜」）。 */
  content: string;
  /** 状态。agent 通过 `write_todos` 更新。 */
  status: 'pending' | 'in_progress' | 'completed';
  /** 可选备注。 */
  notes?: string;
  // —— 扩展字段（只存 Store，不进 graph state）——
  /** 关联的 GEOFlow 阶段。 */
  step?: GeoFlowStageKey;
  /** 'skipped' = 跳过该阶段（用户说「跳过信源」时 agent 标记）。 */
  mode?: 'workflow' | 'skipped';
  /** 文章级 todo 关联的 artifact id（commit_article 落盘后回填）。 */
  artifactId?: number;
  /** 文章类型（文章级 todo 专用）。 */
  artifactType?: ArticleType;
  /** 最后更新时间（ISO timestamp）。Store 写入时刷新。 */
  updatedAt: string;
}
