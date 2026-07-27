import type {
  AgentArtifact,
  AgentTask,
  AgentTaskStep,
  ArticleArtifactMeta,
  ArticleClaim,
  ArticleClaimSource,
  ArticleGenerateResult,
  ArticleReview,
  ArticleType,
  BrandConfig,
  GeoFlowStageStatus,
  ChatMessage,
  EnterpriseFact,
  FactReviewIntent,
  FactStatus,
  InterruptDecisionV2,
  Project,
  PublishRecord,
  PublishStatus,
  QuestionPoolItem,
  RankingArticleParams,
  ReflectionHypothesis,
  SourceRecommendation,
  SourceDecision,
  TitleCandidate,
  ToolApproval,
  UserSettings,
  VisibilityCheck,
  VisibilityDiagnosis,
} from '@/types/domain';

import type {FactExtractionResult} from '../services/facts/factTypes.ts';
import type {ClaimReviewResult} from '../services/article/claimReviewService.ts';
import type {GeoReviewResult} from '../services/article/geoReviewService.ts';

interface IndexingResult {
  entryId: number;
  chunkCount: number;
  status: 'pending' | 'indexed' | 'failed';
  error?: string;
}

interface KnowledgeSearchResult {
  chunkId: number;
  distance: number;
  chunkText: string;
  chunkIndex: number;
  entryId: number;
  entryTitle: string;
  sourceType: string | null;
  sourceFilePath: string | null;
}

interface RagAnswer {
  answer: string;
  sources: Array<{
    chunkId: number;
    entryId: number;
    entryTitle: string;
    chunkText: string;
    chunkIndex: number;
    sourceType: string | null;
    sourceFilePath: string | null;
  }>;
  model: string;
}

interface AssistantStreamStartResult {
  runId: number;
}

interface PublishPlanInput {
  artifactId: number;
  projectId: number;
  channels: Array<{
    name: string;
    platform: string;
    channelType?: string;
  }>;
}

/**
 * publish:execute 入参（#125/T5-impl + T7/#130 channel_type 分流）。
 *
 * approve 之后的新一步。按 channel_type 分流：
 *   - chaojimeijie：委托 publisher（OSS 预览 + 建订单 + pending→publishing），publishedUrl 可省
 *   - legacy（doubao/website 等）：UI 填占位 URL 或真实回执，publishedUrl 必填
 *
 * T7 已接通真实外部推送（超级媒介 publisher via publisherRegistry）。
 */
interface PublishExecuteInput {
  publishRecordId: number;
  /** legacy 渠道必填；chaojimeijie 渠道由 publisher 产 URL，可省。 */
  publishedUrl?: string;
  externalId?: string;
  actualPrice?: number;
}

/**
 * publish:run 入参（#154/T1，对齐 pipeline:run 哲学）。
 *
 * 单 IPC 一次调用把一篇已审核通过的文章分发到多个超级媒介资源。后端事务 plan
 * + per-record execute + 结构化结果返回；前端拿 results 直接渲染时间轴。
 */
interface PublishRunInput {
  artifactId: number;
  projectId: number;
  /** 用户在 UI 选中的媒体列表（resources 来自 chaojimeijieApi.listResources）。
   *  kind 决定走哪个 publisher：'news'（默认）→ channel_type='chaojimeijie'；
   *  'we-media' → channel_type='chaojimeijie-we-media'。自媒体订单参数
   *  （publishForm/publishType/accountRule）由 publisher 内部用默认值，不开放给前端。 */
  resources: Array<{
    resourceId: number;
    name: string;
    channelType: string;
    price?: number;
    kind?: 'news' | 'we-media';
  }>;
}

/**
 * publish:run 返回值：每条 record 的最终状态（#154/T1）。
 *
 * status='publishing' 表示已提交到 publisher（等轮询转 published）；
 * status='failed' 时 reason 给出可读原因。前端据 results 渲染时间轴。
 */
interface PublishRunResult {
  results: Array<{
    recordId: number;
    status: PublishStatus;
    reason?: string;
  }>;
}

/**
 * chaojimeijie:listResources 返回的 items 元素类型（handler 裁剪后的展示列）。
 *
 * 两类资源走不同 API 端点，字段集不同，但 id/name/price/status 等基础列共享。
 * 用 kind 字段做判别联合（discriminated union），前端 switch kind 决定渲染哪组字段。
 * 内部细节隔离（order_sn/resource_id/preview_url）永不透传。
 */
export type ChaojimeijieListResourceItem =
  | (ChaojimeijieNewsResourceFields & {kind?: 'news'})
  | (ChaojimeijieWeMediaResourceFields & {kind: 'we-media'});

/** 新闻媒体展示列（MediaResource 裁剪，对应 /media/resource）。 */
export interface ChaojimeijieNewsResourceFields {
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

/** 自媒体展示列（WeMediaResource 裁剪，对应 /we-media/resource）。 */
export interface ChaojimeijieWeMediaResourceFields {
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

export interface IpcChannels {
  ping: () => 'pong';

  'db:query': (sql: string, params?: unknown[]) => unknown[];
  'db:exec': (sql: string, params?: unknown[]) => {changes: number; lastInsertRowid: number | bigint};
  'db:migrate': () => {currentVersion: number; targetVersion: number};
  'db:vectorSearch': (params: {
    table: string;
    queryVector: number[];
    limit: number;
  }) => Array<{rowid: number; distance: number}>;

  'dialog:openFile': (options?: {
    multiple?: boolean;
    filters?: Array<{name: string; extensions: string[]}>;
  }) => string[];

  'app:getPath': (name: 'userData' | 'home' | 'downloads') => string;

  // 项目
  'project:create': (data: {name: string; description?: string; industry?: string; region?: string}) => Project;
  'project:list': () => Project[];
  'project:get': (id: number) => Project | null;
  'project:update': (id: number, data: Partial<Project>) => void;
  'project:delete': (id: number) => void;
  'project:artifactCount': (projectId: number) => number;

  // 知识库
  'kb:ingestText': (params: {
    projectId: number;
    title: string;
    content: string;
  }) => IndexingResult;
  'kb:ingestFile': (params: {
    projectId: number;
    title: string;
    filePath: string;
  }) => IndexingResult;
  'kb:indexEntry': (params: {entryId: number}) => IndexingResult;
  'kb:search': (params: {
    projectId: number;
    query: string;
    limit?: number;
  }) => KnowledgeSearchResult[];
  'kb:facts': (projectId: number) => EnterpriseFact[];
  'kb:factsUpdate': (id: number, status: EnterpriseFact['status']) => void;

  // 事实抽取与审核
  'fact:extract': (params: {
    projectId: number;
    entryId?: number;
    chunkIds?: number[];
    mode?: 'ontology' | 'free';
    formInputs?: Record<string, string>;
  }) => FactExtractionResult;
  'fact:list': (params: {
    projectId: number;
    status?: FactStatus;
    factType?: string;
    limit?: number;
    offset?: number;
  }) => {facts: EnterpriseFact[]; total: number};
  'fact:listPending': (params: {projectId: number; sessionId?: number}) => EnterpriseFact[];
  'fact:confirm': (params: {factIds: number[]; reviewerNote?: string}) => {confirmed: number[]};
  'fact:reject': (params: {factIds: number[]; reviewerNote?: string}) => {rejected: number[]};
  'fact:modifyAndConfirm': (params: {
    factId: number;
    newFactValue: string;
    newFactType?: string;
    reviewMessageId?: number;
  }) => EnterpriseFact;
  'fact:missingFields': (projectId: number) => {missing: string[]; riskWarnings: string[]};
  'fact:parseReviewIntent': (params: {
    text: string;
    facts: {factId: number; displayIndex: number; factType: string; factValue: string}[];
  }) => FactReviewIntent;

  'rag:ask': (params: {
    projectId: number;
    query: string;
    limit?: number;
  }) => RagAnswer;

  // Assistant Runtime
  'assistant:streamStart': (params: {
    sessionId?: number;
    projectId?: number;
    requestId: string;
    runType?: string;
  }) => AssistantStreamStartResult;
  'assistant:streamCancel': (requestId: string) => void;
  'assistant:history': (sessionId: number, limit?: number) => ChatMessage[];
  'assistant:queueList': (runId: number) => Array<Record<string, unknown>>;
  'assistant:queueUpdate': (itemId: number, status: string, metadata?: Record<string, unknown>) => void;

  // 工具审批
  'toolApproval:respond': (approvalId: number, approved: boolean, note?: string) => void;
  'toolApproval:listPending': () => ToolApproval[];

  // Agent Task Runtime
  'agentTask:create': (params: {
    sessionId?: number;
    projectId?: number;
    title?: string;
    userGoal: string;
  }) => AgentTask;
  'agentTask:run': (params: {
    sessionId?: number;
    projectId?: number;
    title?: string;
    userGoal: string;
    /**
     * #182/T3 §2.2: 任务来源标记。'ipc-button' = Dashboard 按钮起的 chat 任务；
     * 'agent'（默认）= 用户手动打字。写 agent_tasks.origin 列。
     */
    origin?: 'agent' | 'ipc-button';
    /** #90: 文件附件列表（名称、类型、字节数、可选的 base64 内容） */
    files?: Array<{name: string; type: string; bytes: number; content?: string}>;
  }) => AgentTask;
  'agentTask:get': (id: number) => AgentTask | null;
  'agentTask:list': (filters?: {projectId?: number; status?: string; limit?: number}) => AgentTask[];
  'agentTask:resume': (id: number, resumeValue?: unknown) => AgentTask;
  /**
   * #79/#182: Respond to a HITL interrupt with langchain-native decisions.
   *
   * 项目本地 `{type, note?, editedArgs?}` shape（InterruptDecisionV2），主进程适配层
   * 翻译为 langchain `{type, message?, editedAction:{name, args}}`。见 T3 §1.3。
   */
  'agentTask:respondInterrupt': (taskId: number, decisions: InterruptDecisionV2[]) => AgentTask;
  'agentTask:pause': (id: number) => void;
  'agentTask:cancel': (id: number) => void;
  'agentTask:retry': (id: number) => void;
  'agentTask:timeline': (id: number) => AgentTaskStep[];
  'agentTask:artifacts': (id: number) => AgentArtifact[];

  // 草稿 / 产物
  'draft:list': (projectId: number) => AgentArtifact[];
  'draft:get': (id: number) => AgentArtifact | null;
  'draft:update': (id: number, content: string) => void;
  'draft:review': (id: number, approved: boolean, note?: string) => void;

  // 发布
  'publish:plan': (params: PublishPlanInput) => PublishRecord[];
  'publish:approve': (params: {publishRecordIds: number[]; approved: boolean}) => void;
  'publish:execute': (params: PublishExecuteInput) => PublishRecord;
  'publish:status': (publishRecordId: number) => PublishRecord | null;
  // #154/T1：单 IPC 批量分发（事务 plan + per-record execute + 结构化结果）
  'publish:run': (params: PublishRunInput) => Promise<PublishRunResult>;

  // 超级媒介：列出可选媒体资源（广场「超级媒介」分区下半区数据源）
  // 字段从后端 MediaResource/WeMediaResource 裁剪 + camelCase 映射，只暴露展示必需列。
  // 凭据缺失或 API 失败时 handler 兜底返回 {total: 0, items: []}，不抛错。
  // kind 区分新闻媒体（默认）/ 自媒体；两类字段集不同，items 返回联合类型，
  // 前端按 kind 字段区分渲染（news 走 channelType，we-media 走 platform）。
  'chaojimeijie:listResources': (opts?: {
    kind?: 'news' | 'we-media';
    page?: number;
    size?: number;
  }) => {
    total: number;
    items: Array<ChaojimeijieListResourceItem>;
  };

  // 超级媒介：推荐资源（T4 / #157 审核后推荐区数据源）
  // 复用 selectResource 的硬筛 + 预排逻辑（hardFilter + preSort），按
  // 「行业匹配 + price ASC + pcWeight DESC」产排序候选，取前 N（默认 5）作为推荐。
  // 不调 LLM（推荐是列表场景，避免每次审核页渲染都触发模型调用；单选才走 LLM）。
  // 返回 recommendedIds：用户在 UI 据此标记「推荐」badge；resources 全量仍由
  // chaojimeijie:listResources 单独拉取（T3 广场 / T4 推荐区共享同一渲染层）。
  // 凭据缺失/不可用时兜底返回空数组，不抛错——前端隐藏推荐区即可。
  'chaojimeijie:recommendResources': (params: {
    artifactId: number;
    projectId: number;
    kind?: 'news' | 'we-media';
    limit?: number;
  }) => number[];

  // 可见性
  'visibility:check': (params: {publishRecordId: number; query?: string}) => VisibilityCheck;
  'visibility:diagnose': (params: {checkId: number}) => VisibilityDiagnosis;

  // 反思假设
  'reflection:list': (filters?: {status?: string; scope?: string}) => ReflectionHypothesis[];
  'reflection:approve': (id: number) => void;
  'reflection:reject': (id: number) => void;
  'reflection:archive': (id: number) => void;

  // 文章生成
  /** @deprecated Phase C：改用 pipeline:run（GEOFlow 收敛入口）。老入口保留不删，待 Phase D 清理。 */
  'article:generate': (params: {
    projectId: number;
    strategy: 'support_article';
    supportArticleType?: string;
    targetQuestion: string;
    title?: string;
    adoptedSources?: SourceRecommendation[];
  }) => {artifact: AgentArtifact; meta: ArticleArtifactMeta; claims: ArticleClaim[]};

  'article:list': (projectId: number) => Array<{artifact: AgentArtifact; meta: ArticleArtifactMeta}>;

  'article:get': (artifactId: number) => {
    artifact: AgentArtifact;
    meta: ArticleArtifactMeta;
    claims: Array<ArticleClaim & {sources: ArticleClaimSource[]}>;
    reviews: ArticleReview[];
  };

  'article:claimReview': (artifactId: number) => ClaimReviewResult;
  'article:geoReview': (artifactId: number) => GeoReviewResult;
  'article:updateContent': (artifactId: number, content: string) => void;

  // Phase 7：问题池、信源发现、标题生成、排行榜文章
  'question:generate': (projectId: number) => QuestionPoolItem[];
  'question:list': (projectId: number) => QuestionPoolItem[];
  'question:select': (id: number) => void;
  'question:reject': (id: number) => void;
  'source:discover': (projectId: number, targetQuestion: string) => SourceRecommendation[];
  'source:adopt': (
    projectId: number,
    targetQuestion: string,
    source: SourceRecommendation,
  ) => void;
  'source:skip': (
    projectId: number,
    targetQuestion: string,
    source: SourceRecommendation,
  ) => void;
  'source:listDecisions': (
    projectId: number,
    targetQuestion: string,
  ) => SourceDecision[];
  'source:clearDecisions': (projectId: number, targetQuestion: string) => void;
  'source:removeDecision': (projectId: number, targetQuestion: string, url: string) => void;
  'title:generate': (projectId: number, targetQuestion: string) => TitleCandidate[];
  /** @deprecated Phase C：改用 pipeline:run（GEOFlow 收敛入口）。老入口保留不删，待 Phase D 清理。 */
  'article:generateRanking': (params: RankingArticleParams) => ArticleGenerateResult;

  // GEOFlow 收敛入口（Phase C）：统一两个老入口（article:generate /
  // article:generateRanking）为单条确定性 pipeline。老入口保留不删，标 @deprecated。
  'pipeline:run': (params: {
    projectId: number;
    /** 文章类型，必填。ranking→排行榜，news/review/consultation→支持类。 */
    articleType: ArticleType;
    targetQuestion: string;
    /** 可选预设标题。 */
    title?: string;
    /** ranking 类用：竞品名单。不传则从 brandConfig 读。 */
    competitors?: string[];
    /** news 类用：事件摘要。 */
    eventSummary?: string;
    /** 用户采纳的信源。 */
    adoptedSources?: SourceRecommendation[];
    /** 复用既有 agent_tasks.id（聊天框入口传，Dashboard 入口不传→pipeline 自建）。 */
    taskId?: number;
  }) => ArticleGenerateResult;

  // GEOFlow 端到端 7 阶段状态聚合（内容生产工作台 Stepper 展示真实 pipeline 进度）。
  // 单一入口并行复用各领域 repository，返回 7 段聚合状态，避免前端 N+1 查询。
  'geoflow:stageStatus': (projectId: number) => GeoFlowStageStatus[];

  // 窗口
  'window:minimize': () => void;
  'window:maximize': () => void;
  'window:unmaximize': () => void;
  'window:close': () => void;
  'window:isMaximized': () => boolean;
  'window:platform': () => NodeJS.Platform;

  // 用户设置（#37 登录信息进设置）
  'settings:get': () => UserSettings;
  'settings:set': (patch: Partial<UserSettings>) => UserSettings;

  // #131/T3b: 项目级品牌配置
  'brandConfig:get': (projectId: number) => BrandConfig;
  'brandConfig:update': (projectId: number, patch: Partial<Omit<BrandConfig, 'projectId'>>) => BrandConfig;
}
