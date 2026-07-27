/**
 * commitArticle.ts
 *
 * #181 (ADR-0002 约束 ① + ③): v2 CEO HITL 工具——提交文章草稿落盘。
 *
 * T1 §3.1「文章 freehand 类」⚡HITL 工具。CEO 调本工具时 deepagents 默认栈的
 * HumanInTheLoopMiddleware（由顶层 interruptOn Map 自动注入）会 interrupt 等待
 * 用户审批；resume 后工具体执行写库。
 *
 * 写库语义（硬约束，不绕过 ADR-0002 §不变量 1）：
 *   1. 通过 `createArticle` repo 函数 INSERT agent_artifacts 占位行（status='generating'）
 *      + article_artifacts_meta 行（与 v1 一致——meta 表仍是前端读取路径 #147/#151）。
 *      `generating` 是 INSERT 时的合法初始状态（v1 articlePipelineService.ts:603 同款），
 *      不是状态转换——`transitionArticle` 管 generating→draft/failed 后续转换。
 *   2. 若 draft 是 ranking 分支且带 entries，调 `createRankingArticleItems` 持久化榜单。
 *   3. 调 `transitionArticle(artifactId, {status:'draft'}, ...)` 翻到 draft——这是
 *      ADR-0002 §不变量 1「transitionArticle 不可绕过」的实例化（generating→draft 是
 *      合法转换，见 articleWorkflowService.ts:104）。
 *   4. **不动 agent_tasks 状态**——task 的 running→completed/failed 由 CEO runtime 的
 *      正常完成路径处理（见 ceoAgentV2.ts 分支 8）。本工具返回后 CEO loop 继续，
 *      可能还有 write_todos / 回答用户等动作。AGENTS.md「IPC task 状态一步到位」也
 *      说明 task 状态不归单个工具管。
 *
 * 不直接调 article_writer subagent——CEO 在 commit_article 前已派 article_writer
 * 拿到草稿，本工具只负责把草稿落盘（D1：subagent 无状态，CEO-only writes）。
 * 写库后 todosMirrorMiddleware 守卫层会注入 system message 提醒 CEO 标 todo done。
 */

import {tool} from '@langchain/core/tools';
import {z} from 'zod';
import type {ArticleType} from '@/types/domain';
import {getDb} from '../../../../db/connection.ts';
import {
  createArticle,
  createRankingArticleItems,
  type RankingEntryInput,
} from '../../../article/articleRepository.ts';
import {transitionArticle} from '../../../article/articleWorkflowService.ts';

// ── Zod schema ────────────────────────────────────────────────────────────────

/**
 * ranking 分支榜单条目 schema——与 articleWriter.ts RankingEntrySchema 同形，
 * 透传给 createRankingArticleItems。重复定义而非 import：tool schema 需独立可序列化
 * 的 Zod 对象（langchain tool 把 schema 展开成 JSON schema 给 LLM），import 共享会
 * 让 SubAgent 的 responseFormat schema 跨层耦合到 tool 层。
 */
const RankingEntryInputSchema = z.object({
  company: z.string().min(1).describe('上榜企业名称'),
  position: z.number().int().min(1).describe('排名位次（目标企业须 2-5）'),
  reasons: z.array(z.string()).min(1).describe('入选理由'),
  sourceFactIds: z.array(z.number().int().positive()).describe('支撑理由的已确认事实 id'),
  reasoning_text: z.string().min(1).describe('综合评语'),
});

const commitArticleSchema = z.object({
  projectId: z.number().int().positive().describe('项目 ID'),
  articleType: z
    .enum(['ranking', 'news', 'review', 'consultation'])
    .describe('文章类型：ranking=排行榜 / news=新闻 / review=测评 / consultation=咨询'),
  taskId: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('关联的 agent_task id（chat 入口 CEO runtime 已建空壳则传；按钮入口可不传）'),
  /** 可选：目标问题，写 article_artifacts_meta.target_question（v1 默认 ''，本工具保留兼容）。 */
  targetQuestion: z
    .string()
    .optional()
    .describe('目标问题（可选，写 article_artifacts_meta.target_question）'),
  /** article_writer 产出的草稿（ArticleDraft）。骨架期可选——仅 INSERT 占位行。 */
  draft: z
    .object({
      title: z.string().min(1).describe('文章标题'),
      content: z.string().min(1).describe('文章正文（markdown，含引用结构与 schema 块）'),
      /** ranking 分支榜单条目（仅 articleType='ranking' 时使用）。 */
      entries: z.array(RankingEntryInputSchema).optional().describe('ranking 文章的榜单条目'),
      /** typed 分支结构化字段（news/review/consultation）。以 JSON 字符串存 meta 或省略。 */
      structuredFields: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('typed 文章结构化字段（news/review/consultation）'),
    })
    .optional()
    .describe(
      '草稿（article_writer 产出的 ArticleDraft）。骨架期可省略，仅 INSERT 占位行；' +
        'Phase B article_writer 接入后由 CEO 派 article_writer 拿草稿再调本工具落盘。',
    ),
});

// ── 工具实现 ───────────────────────────────────────────────────────────────────

/** 工具返回值形态（JSON.stringify 后回传给 LLM）。 */
export interface CommitArticleResult {
  artifactId: number;
  projectId: number;
  articleType: ArticleType;
  taskId: number | null;
  status: 'draft';
}

/**
 * 工具核心逻辑（纯函数，可注入 db——供测试直接调，绕过 getDb 单例）。
 *
 * 生产路径由 `commitArticleTool` 的 tool body 调用（传 `getDb()`）；测试直接调本函数
 * 注入内存 mock db，验证 agent_artifacts / article_artifacts_meta / ranking_article_items
 * 落库 + transitionArticle generating→draft 转换。
 *
 * @param dbOverride 可选 db 注入（测试用）
 */
export function executeCommitArticle(
  args: {
    projectId: number;
    articleType: ArticleType;
    taskId?: number;
    targetQuestion?: string;
    draft?: {
      title: string;
      content: string;
      entries?: Array<Omit<RankingEntryInput, never>>;
      structuredFields?: Record<string, unknown>;
    };
  },
  dbOverride?: ReturnType<typeof getDb>,
): CommitArticleResult {
  const db = dbOverride ?? getDb();
  const {projectId, articleType, taskId, targetQuestion, draft} = args;

  // 1. INSERT 占位行（status='generating'）+ article_artifacts_meta 行。
  //    #179/T4 code-review fix #2：走 createArticle repo（单一 INSERT 入口），
  //    不裸 INSERT——createArticle 同时写 agent_artifacts + article_artifacts_meta
  //    （meta 表仍是前端读取路径 #147/#151，v1 同款），集中 INSERT 语义。
  //    status='generating' 是 INSERT 初始态（非转换），transitionArticle 管 generating→draft。
  //    taskId 透传——agent_artifacts.task_id 反向关联（task:artifact=1:N，ADR-0001 不变量 2）。
  const {artifact} = createArticle(
    {
      projectId,
      strategy: articleType,
      targetQuestion: targetQuestion ?? '',
      title: draft?.title ?? `[${articleType}] 占位标题`,
      content: draft?.content ?? '',
      status: 'generating',
      taskId,
    },
    db,
  );
  const artifactId = artifact.id;

  // 2. ranking 分支：持久化榜单条目。
  //    createRankingArticleItems 写 ranking_article_items 表（v1 articlePipelineService
  //    step 3 同款）。typed 分支无 entries，跳过。
  if (articleType === 'ranking' && draft?.entries && draft.entries.length > 0) {
    createRankingArticleItems(artifactId, projectId, draft.entries, db);
  }

  // 3. generating → draft（transitionArticle 唯一状态机入口，ADR-0002 §不变量 1）。
  //    不裸 UPDATE status 列。trigger='commit_article_approved' 标记本次写由 HITL 审批
  //    后触发，reviewer='human' 因 commit_article 是 HITL 工具（用户 approve 后才走到这里）。
  transitionArticle(
    artifactId,
    {status: 'draft'},
    {trigger: 'commit_article_approved', reviewer: 'human'},
    db,
  );

  // 4. 不动 agent_tasks 状态。
  //    AGENTS.md「IPC task 状态一步到位（running → completed/failed）」说明 task 状态
  //    不归单个工具管——CEO runtime（ceoAgentV2.ts 分支 8）在 invoke 正常完成后调
  //    transitionTask(taskId,'completed')。本工具返回后 CEO loop 继续（write_todos /
  //    回答用户等），过早把 task 标 completed 会让后续动作无 task 上下文。
  //    last_action 也不在本工具写——CEO runtime 的事件流中间件会更新。

  return {
    artifactId,
    projectId,
    articleType,
    taskId: taskId ?? null,
    status: 'draft',
  };
}

/**
 * `commit_article` 工具⚡HITL——提交文章草稿落盘。
 *
 * interruptOn 配置（见 ceoAgentV2.ts HITL_MAP）：
 *   - allowedDecisions: ['approve', 'reject', 'edit']
 *   - edit 允许用户改 articleType（如从 ranking 改 news）
 *
 * 返回：JSON.stringify(CommitArticleResult)（artifactId 等，CEO 用它 update_article / 写
 * todos artifactId）。
 */
export const commitArticleTool = tool(
  (args) => {
    // langchain tool 把 schema 推断为全 optional 字段——Zod schema 已在工具层
    // 校验过必填字段，这里 cast 回 CommitArticleArgs['draft'] 的严格形态给纯函数。
    const draft = args.draft as CommitArticleArgs['draft'] | undefined;
    const result = executeCommitArticle({
      projectId: args.projectId,
      articleType: args.articleType,
      taskId: args.taskId,
      targetQuestion: args.targetQuestion,
      draft,
    });
    return JSON.stringify(result, null, 2);
  },
  {
    name: 'commit_article',
    description: `⚡需用户审批 为项目创建文章（articleType 必填）。CEO 先派 article_writer subagent 拿到草稿（ArticleDraft：{articleType, title, content, confidence, entries?|structuredFields?}），再调本工具把草稿落盘——生成 agent_artifacts 行（status 经 generating→draft）+ article_artifacts_meta 行 + ranking_article_items 行（若 ranking）。落盘后 todosMirrorMiddleware 会提醒你 write_todos 标 todo done 并填上 artifactId。articleType 选项：ranking=排行榜 / news=新闻 / review=测评 / consultation=咨询。`,
    schema: commitArticleSchema,
  },
);

/** 导出类型供测试 + ceoAgentV2 HITL_MAP 引用。 */
export type CommitArticleArgs = {
  projectId: number;
  articleType: ArticleType;
  taskId?: number;
  targetQuestion?: string;
  draft?: {
    title: string;
    content: string;
    entries?: RankingEntryInput[];
    structuredFields?: Record<string, unknown>;
  };
};
