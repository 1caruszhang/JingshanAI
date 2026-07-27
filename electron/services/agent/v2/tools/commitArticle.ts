/**
 * commitArticle.ts
 *
 * #179/T4 (ADR-0002 约束 ① + ③): v2 CEO HITL 工具——提交文章生成请求。
 *
 * T1 §3.1「文章 freehand 类」⚡HITL 工具。CEO 调本工具时 deepagents 默认栈的
 * HumanInTheLoopMiddleware（由顶层 interruptOn Map 自动注入）会 interrupt 等待
 * 用户审批；resume 后工具体执行写库。
 *
 * 写库语义（硬约束，不绕过 ADR-0002 §不变量 1）：
 *   - 通过 `createArticle` repo 函数 INSERT agent_artifacts 占位行（status='generating'）
 *     + article_artifacts_meta 行（与 v1 一致——meta 表仍是前端读取路径 #147/#151）
 *   - `generating` 是 INSERT 时的合法初始状态（v1 articlePipelineService.ts:603 同款），
 *     不是状态转换——transitionArticle 管 generating→draft/failed 后续转换，由
 *     article_writer 完成后调用（Phase B 落地）
 *   - 不直接调 article_writer subagent——CEO 在 commit_article 前已派 article_writer
 *     拿到草稿，本工具只负责落盘（D1：subagent 无状态，CEO-only writes）
 *   - 写库后 todosMirrorMiddleware 守卫层会注入 system message 提醒 CEO 标 todo done
 *
 * ⚠️ 骨架期（Phase A）：工具体仅 INSERT 占位 + 返回 artifactId，不接真 article_writer
 *    subagent（Phase B 落地）。这足以验证 HITL interrupt/resume + 写库语义。
 */

import {tool} from '@langchain/core/tools';
import {z} from 'zod';
import type {ArticleType} from '@/types/domain';
import {createArticle} from '../../../article/articleRepository.ts';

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
  /** 草稿内容——Phase B 由 article_writer subagent 产出后传给本工具落盘。骨架期可选。 */
  draft: z
    .object({
      title: z.string().min(1).describe('文章标题'),
      content: z.string().min(1).describe('文章正文（markdown）'),
    })
    .optional()
    .describe('草稿（article_writer 产出的结构化结果）。骨架期可省略，仅 INSERT 占位行。'),
});

/**
 * `commit_article` 工具⚡HITL——提交文章生成请求。
 *
 * interruptOn 配置（见 ceoAgentV2.ts HITL_MAP）：
 *   - allowedDecisions: ['approve', 'reject', 'edit']
 *   - edit 允许用户改 articleType（如从 ranking 改 news）
 *
 * 返回：{artifactId}（落盘后回传，CEO 用它 update_article / 写 todos artifactId）。
 */
export const commitArticleTool = tool(
  ({projectId, articleType, taskId, draft}) => {
    // #179/T4 code-review fix #2：走 createArticle repo（单一 INSERT 入口），
    // 不裸 INSERT——createArticle 同时写 agent_artifacts + article_artifacts_meta
    // （meta 表仍是前端读取路径 #147/#151，v1 同款），集中 INSERT 语义。
    // status='generating' 是 INSERT 初始态（非转换），transitionArticle 管 generating→draft。
    const {artifact} = createArticle({
      projectId,
      strategy: articleType,
      targetQuestion: '', // Phase B article_writer 接入后由 CEO 传入
      title: draft?.title ?? `[${articleType}] 占位标题`,
      content: draft?.content ?? '',
      status: 'generating',
      taskId,
    });

    return JSON.stringify(
      {artifactId: artifact.id, projectId, articleType, taskId: taskId ?? null},
      null,
      2,
    );
  },
  {
    name: 'commit_article',
    description: `⚡需用户审批 为项目创建文章（articleType 必填）。CEO 先派 article_writer subagent 拿到草稿，再调本工具落盘（生成 agent_artifacts 占位行）。落盘后 todosMirrorMiddleware 会提醒你 write_todos 标 todo done 并填上 artifactId。articleType 选项：ranking=排行榜 / news=新闻 / review=测评 / consultation=咨询。`,
    schema: commitArticleSchema,
  },
);

/** 导出类型供测试 + ceoAgentV2 HITL_MAP 引用。 */
export type CommitArticleArgs = {
  projectId: number;
  articleType: ArticleType;
  taskId?: number;
  draft?: {title: string; content: string};
};
