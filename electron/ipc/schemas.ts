import {z} from 'zod';

export const DbQuerySchema = z.object({
  sql: z.string().min(1),
  params: z.array(z.unknown()).optional(),
});

export const DbExecSchema = z.object({
  sql: z.string().min(1),
  params: z.array(z.unknown()).optional(),
}).refine(
  (data) => !SQL_DANGEROUS_RE.test(data.sql),
  (data) => ({
    message: `db:exec 拒绝危险 SQL（含 DROP/ATTACH/DETACH/PRAGMA/VACUUM/REINDEX）：${data.sql.slice(0, 80)}`,
  }),
);

/**
 * db:exec 危险 SQL 关键字黑名单。
 *
 * 拦截会破坏数据库结构或绕过应用层的状态机/权限的语句：
 *   - DROP / DROP TABLE / DROP INDEX：删表删库
 *   - ATTACH / DETACH：挂载外部数据库（可绕过文件系统隔离）
 *   - PRAGMA（非读）：PRAGMA writable_schema=1 等可破坏 schema 元数据
 *     —— 注意：PRAGMA 也有读用法（如 PRAGMA table_info），但 db:exec 是写通道，
 *        读 PRAGMA 应走 db:query；这里全拦，读场景用 db:query。
 *   - VACUUM / REINDEX：重写整个数据库文件，桌面端单进程无必要经 IPC 触发
 *
 * 允许：INSERT / UPDATE / DELETE / SELECT / CREATE / ALTER / BEGIN / COMMIT / SAVEPOINT。
 *
 * 检测方式：在 SQL 字符串里匹配这些关键字（大小写不敏感，词边界）。
 * 这是纵深防御，不是安全边界——renderer 仍有其他写路径（IPC service），
 * 但本黑名单堵住了"裸 SQL 随便 DROP"的最大后门。
 */
const SQL_DANGEROUS_RE = /\b(DROP\s+|ATTACH\s+|DETACH\s+|PRAGMA\s+|VACUUM|REINDEX)\b/i;

export type DbExecInput = z.infer<typeof DbExecSchema>;

export const KbIngestTextSchema = z.object({
  projectId: z.number().int().positive(),
  title: z.string().min(1),
  content: z.string().min(1),
});

export const KbIngestFileSchema = z.object({
  projectId: z.number().int().positive(),
  title: z.string().min(1),
  filePath: z.string().min(1),
});

export const KbIndexEntrySchema = z.object({
  entryId: z.number().int().positive(),
});

export const KbSearchSchema = z.object({
  projectId: z.number().int().positive(),
  query: z.string().min(1),
  limit: z.number().int().min(1).max(50).optional(),
});

export const RagAskSchema = z.object({
  projectId: z.number().int().positive(),
  query: z.string().min(1),
  limit: z.number().int().min(1).max(50).optional(),
});

export const VectorSearchSchema = z.object({
  table: z.string().min(1),
  queryVector: z.array(z.number()).min(1),
  limit: z.number().int().min(1).max(100).default(10),
});

export const OpenFileSchema = z.object({
  multiple: z.boolean().optional(),
  filters: z
    .array(
      z.object({
        name: z.string(),
        extensions: z.array(z.string()).min(1),
      }),
    )
    .optional(),
});

export const AppPathSchema = z.enum(['userData', 'home', 'downloads']);

// Project
export const ProjectCreateSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  industry: z.string().optional(),
  region: z.string().optional(),
});

export const ProjectUpdateSchema = z.object({
  id: z.number().int().positive(),
  data: z.record(z.unknown()),
});

export const ProjectIdSchema = z.number().int().positive();

// Facts
export const KbFactsUpdateSchema = z.object({
  id: z.number().int().positive(),
  status: z.enum(['candidate', 'confirmed', 'rejected', 'deprecated']),
});

export const FactExtractSchema = z.object({
  projectId: z.number().int().positive(),
  entryId: z.number().int().positive().optional(),
  chunkIds: z.array(z.number().int().positive()).optional(),
  mode: z.enum(['ontology', 'free']).optional(),
  formInputs: z.record(z.string()).optional(),
});

export const FactListSchema = z.object({
  projectId: z.number().int().positive(),
  status: z.enum(['candidate', 'confirmed', 'rejected', 'deprecated']).optional(),
  factType: z.string().optional(),
  // `limit` is optional; the repository (`listFacts`) defaults to 100 when omitted.
  // Cap raised to 500 to avoid a zod CJS-bundle boundary rejection at exactly 200.
  limit: z.number().int().min(1).max(500).optional(),
  offset: z.number().int().min(0).optional(),
});

export const FactListPendingSchema = z.object({
  projectId: z.number().int().positive(),
  sessionId: z.number().int().positive().optional(),
});

export const FactConfirmSchema = z.object({
  factIds: z.array(z.number().int().positive()).min(1),
  reviewerNote: z.string().optional(),
});

export const FactRejectSchema = z.object({
  factIds: z.array(z.number().int().positive()).min(1),
  reviewerNote: z.string().optional(),
});

export const FactModifyAndConfirmSchema = z.object({
  factId: z.number().int().positive(),
  newFactValue: z.string().min(1),
  newFactType: z.string().optional(),
  reviewMessageId: z.number().int().positive().optional(),
});

export const FactMissingFieldsSchema = z.number().int().positive();

export const FactParseReviewIntentSchema = z.object({
  text: z.string().min(1),
  facts: z.array(
    z.object({
      factId: z.number().int().positive(),
      displayIndex: z.number().int().positive(),
      factType: z.string(),
      factValue: z.string(),
    }),
  ).min(1),
});

// Assistant
export const AssistantStreamStartSchema = z.object({
  sessionId: z.number().int().positive().optional(),
  projectId: z.number().int().positive().optional(),
  requestId: z.string().min(1),
  runType: z.string().optional(),
});

export const AssistantStreamCancelSchema = z.string().min(1);

export const AssistantHistorySchema = z.object({
  sessionId: z.number().int().positive(),
  limit: z.number().int().min(1).max(200).optional(),
});

export const AssistantQueueListSchema = z.number().int().positive();

export const AssistantQueueUpdateSchema = z.object({
  itemId: z.number().int().positive(),
  status: z.string(),
  metadata: z.record(z.unknown()).optional(),
});

// Tool approvals
export const ToolApprovalRespondSchema = z.object({
  approvalId: z.number().int().positive(),
  approved: z.boolean(),
  note: z.string().optional(),
});

// Agent tasks
export const AgentTaskCreateSchema = z.object({
  sessionId: z.number().int().positive().optional(),
  projectId: z.number().int().positive().optional(),
  title: z.string().optional(),
  userGoal: z.string().min(1),
});

// #90: AgentTaskRun 在 AgentTaskCreate 基础上新增 files 字段
// #182/T3 §2.2: 新增 origin 字段——区分「按钮起的 chat 任务」(ipc-button) 与
// 「用户手动打字」(agent，默认)。origin 写入 agent_tasks.origin 列（036 迁移
// CHECK 已扩值含 'ipc-button'）。不传时 handler 默认 'agent'，向后兼容现有调用方。
export const AgentTaskRunSchema = z.object({
  sessionId: z.number().int().positive().optional(),
  projectId: z.number().int().positive().optional(),
  title: z.string().optional(),
  userGoal: z.string().min(1),
  /** 任务来源标记。不传时 handler 默认 'agent'（向后兼容）。 */
  origin: z.enum(['agent', 'ipc-button']).optional(),
  files: z
    .array(
      z.object({
        name: z.string().min(1),
        type: z.string(),
        bytes: z.number().int().positive(),
        content: z.string().optional(),
      }),
    )
    .optional(),
});

export const AgentTaskIdSchema = z.number().int().positive();

export const AgentTaskListSchema = z.object({
  projectId: z.number().int().positive().optional(),
  status: z.string().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

// #77: resume 时传入 taskId 及可选的 resumeValue
export const AgentTaskResumeSchema = z.object({
  taskId: z.number().int().positive(),
  resumeValue: z.unknown().optional(),
});

/**
 * #79/#182: HITL interrupt response — 对齐 langchain 原生 resume shape (T3 §1.3)。
 *
 * 项目本地字段名 `{type, note?, editedArgs?}`，主进程适配层（handler）翻译为
 * langchain `{type, message?, editedAction:{name, args}}`。`toolName` 字段退役——
 * langchain 按 `decisions[i]` 顺序匹配 `actionRequests[i]`，不靠 toolName 定位。
 *
 * langchain 匹配语义：UI 必须按 actionRequests 数组顺序收集 decisions，不能跳过
 * 单条（要么每条都决策、要么全 reject）——避免顺序错位。
 *
 * 见 docs/wayfinder/175/T3-resolution.md §1.3 + T4-resolution.md §2.2。
 */
export const AgentTaskInterruptRespondSchema = z.object({
  taskId: z.number().int().positive(),
  decisions: z
    .array(
      z.object({
        type: z.enum(['approve', 'reject', 'edit']),
        note: z.string().optional(),
        /** 仅 type='edit' 时使用——替换的工具参数（langchain editedAction.args）。 */
        editedArgs: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .min(1),
});

// Drafts / artifacts
export const DraftListSchema = z.number().int().positive();

export const DraftGetSchema = z.number().int().positive();

export const DraftUpdateSchema = z.object({
  id: z.number().int().positive(),
  content: z.string(),
});

export const DraftReviewSchema = z.object({
  id: z.number().int().positive(),
  approved: z.boolean(),
  note: z.string().optional(),
});

// Publish
export const PublishPlanSchema = z.object({
  artifactId: z.number().int().positive(),
  projectId: z.number().int().positive(),
  channels: z.array(
    z.object({
      name: z.string().min(1),
      platform: z.string().min(1),
      channelType: z.string().optional(),
    }),
  ),
});

export const PublishApproveSchema = z.object({
  publishRecordIds: z.array(z.number().int().positive()),
  approved: z.boolean(),
});

/**
 * publish:execute 入参校验（#125/T5-impl）。
 *
 * approve 之后的新一步：UI 填占位 URL 或真实 URL，service 写 4 列 + 触发 visibility。
 *
 * T7/#130：publishedUrl 改可选——chaojimeijie 渠道由 publisher 自己产 URL
 * （OSS 预览），caller 不传；legacy 渠道仍需 caller 传占位/真实 URL。
 */
export const PublishExecuteSchema = z.object({
  publishRecordId: z.number().int().positive(),
  publishedUrl: z.string().url().optional(),
  externalId: z.string().optional(),
  actualPrice: z.number().nonnegative().optional(),
});

export const PublishStatusSchema = z.number().int().positive();

/**
 * publish:run 入参校验（#154/T1，对齐 pipeline:run 哲学）。
 *
 * 单 IPC 批量分发：artifactId + projectId + resources（用户在广场选中的媒体列表）。
 * resources 至少 1 条（空列表无意义，前端不应发起）；channelType 必填（目前恒为
 * 'chaojimeijie'，但保留字段为后续多渠道扩展铺底座）。
 *
 * kind 区分新闻媒体（默认 'news'，channel_type='chaojimeijie'）与自媒体
 * （'we-media'，channel_type='chaojimeijie-we-media'），决定走哪个 publisher。
 * 自媒体订单有 3 个独有必填参数：publishForm/publishType/accountRule
 * （doc L324-326），仅 kind='we-media' 时必填，news 时忽略。
 */
export const PublishRunSchema = z.object({
  artifactId: z.number().int().positive(),
  projectId: z.number().int().positive(),
  resources: z
    .array(
      z.object({
        resourceId: z.number().int().positive(),
        name: z.string().min(1),
        channelType: z.string().min(1),
        price: z.number().nonnegative().optional(),
        kind: z.enum(['news', 'we-media']).optional(),
      }),
    )
    .min(1, '至少选择一个媒体资源'),
});

/**
 * chaojimeijie:listResources 入参校验（广场「超级媒介」分区）。
 * page/size 均可选，默认 1/20，与 client.listResources 对齐。
 * size 上限 200：广场/推荐区为「一次拉全量资源」会传 200（见
 * DistributionPlazaView.tsx 与 handlers.ts recommendResources），上限需覆盖该用例。
 * kind 区分新闻媒体（默认）/ 自媒体——两者走不同 API 端点（/media/resource vs
 * /we-media/resource），字段集完全不同，handler 按 kind 分流。
 */
export const ChaojimeijieListResourcesSchema = z
  .object({
    kind: z.enum(['news', 'we-media']).optional(),
    page: z.number().int().positive().optional(),
    size: z.number().int().positive().max(200).optional(),
  })
  .optional();

/**
 * chaojimeijie:recommendResources 入参校验（T4 / #157 审核后推荐区）。
 * artifactId/projectId 必填（用于读文章标题 + 项目行业作为硬筛上下文）；
 * limit 可选，默认 5，上限 20（避免推荐列表过长失去「精选」语义）。
 * kind 区分新闻媒体（默认）/ 自媒体，与 listResources 一致。
 */
export const ChaojimeijieRecommendResourcesSchema = z.object({
  artifactId: z.number().int().positive(),
  projectId: z.number().int().positive(),
  kind: z.enum(['news', 'we-media']).optional(),
  limit: z.number().int().positive().max(20).optional(),
});

// Visibility
export const VisibilityCheckSchema = z.object({
  publishRecordId: z.number().int().positive(),
  query: z.string().optional(),
});

export const VisibilityDiagnoseSchema = z.object({
  checkId: z.number().int().positive(),
});

// Reflection
export const ReflectionListSchema = z.object({
  status: z.string().optional(),
  scope: z.string().optional(),
});

export const ReflectionIdSchema = z.number().int().positive();

// Article
// Phase 7：信源推荐对象（article:generate 的 adoptedSources 与 source:* 决策共用）
const SourceRecommendationSchema = z.object({
  url: z.string().min(1),
  title: z.string(),
  relevanceReason: z.string(),
});

export const ArticleGenerateSchema = z.object({
  projectId: z.number().int().positive(),
  strategy: z.literal('support_article'),
  supportArticleType: z.string().optional(),
  targetQuestion: z.string().min(1),
  title: z.string().optional(),
  adoptedSources: z.array(SourceRecommendationSchema).optional(),
});

export const ArticleIdSchema = z.number().int().positive();

export const ArticleUpdateContentSchema = z.object({
  artifactId: z.number().int().positive(),
  content: z.string(),
});

// Phase 7：问题池、信源发现、标题生成、排行榜文章
export const QuestionGenerateSchema = z.number().int().positive();
export const QuestionListSchema = z.number().int().positive();
export const QuestionSelectSchema = z.number().int().positive();
export const QuestionRejectSchema = z.number().int().positive();

export const ProjectQuestionSchema = z.object({
  projectId: z.number().int().positive(),
  targetQuestion: z.string().min(1),
});

export const SourceDiscoverSchema = ProjectQuestionSchema;

// Phase 7：信源「采用 / 跳过」决策持久化（SourceRecommendationSchema 见上）
export const SourceAdoptSchema = z.object({
  projectId: z.number().int().positive(),
  targetQuestion: z.string().min(1),
  source: SourceRecommendationSchema,
});

export const SourceSkipSchema = SourceAdoptSchema;

export const SourceListDecisionsSchema = ProjectQuestionSchema;
export const SourceClearDecisionsSchema = ProjectQuestionSchema;

export const SourceRemoveDecisionSchema = z.object({
  projectId: z.number().int().positive(),
  targetQuestion: z.string().min(1),
  url: z.string().min(1),
});
export const TitleGenerateSchema = ProjectQuestionSchema;

export const ArticleGenerateRankingSchema = z.object({
  projectId: z.number().int().positive(),
  competitors: z.array(z.string()),
  targetQuestion: z.string().min(1),
});

/**
 * GEOFlow 收敛入口（Phase C）：pipeline:run 的 Zod schema。
 *
 * articleType 必填且限 4 值枚举（与 domain.ts ArticleType 对齐），杜绝老入口
 * supportArticleType 自由字符串的校验空洞。其余字段可选。
 */
export const PipelineRunSchema = z.object({
  projectId: z.number().int().positive(),
  articleType: z.enum(['ranking', 'news', 'review', 'consultation']),
  targetQuestion: z.string().min(1),
  title: z.string().optional(),
  competitors: z.array(z.string()).optional(),
  eventSummary: z.string().optional(),
  adoptedSources: z.array(SourceRecommendationSchema).optional(),
  taskId: z.number().int().positive().optional(),
});

/**
 * GEOFlow 阶段状态聚合：geoflow:stageStatus 的 Zod schema。
 *
 * 前端直接传单 number（projectId），对齐 question:list 等单 number IPC 模式。
 */
export const GeoflowStageStatusSchema = z.number().int().positive();

// 用户设置（#37 登录信息进设置）
export const SettingsUpdateSchema = z.object({
  userName: z.string().optional(),
});

// #131/T3b: 项目级品牌配置更新
export const BrandConfigUpdateSchema = z.object({
  targetBrand: z.string().nullable().optional(),
  competitors: z.array(z.string()).optional(),
  scoreTiers: z.record(z.string(), z.string()).optional(),
  coreKeywords: z.array(z.string()).optional(),
  longTailKeywords: z.array(z.string()).optional(),
  forbiddenWords: z.array(z.string()).optional(),
  industry: z.string().nullable().optional(),
  articleTypes: z.array(z.enum(['ranking', 'news', 'review', 'consultation'])).optional(),
});
