/**
 * ceoToolsV2.ts
 *
 * #183 (Phase B3 / ADR-0002): v2 CEO 22 个直调工具的注册入口。
 *
 * 按 T3 §6.2 表分 7 类（5 读取 + 4 写入 + 2 事实/信源 + 1 问题池 + 4 文章 freehand +
 * 2 跨 artifact + 3 发布/可见性 + 1 claim 落盘）。Phase B 优先完整接通 article 链路
 * （commit_article 已在 #181 落地）；其余工具按"复用现有 service vs. 结构化占位"分两档：
 *
 *   - **完整接通**（DB 真写）：read_project_state / read_facts / read_articles /
 *     read_knowledge / create_project / upsert_brand_profile / update_workflow_state /
 *     commit_article / update_article / trigger_visibility_check
 *   - **HITL 占位**（写库语义已就绪，但 Phase C/D 才接通完整链路）：delete_article /
 *     review_fact / adopt_source / apply_review_decision / execute_publish /
 *     select_question / add_planned_records / rewrite_section / transfer_title /
 *     swap_section——工具签名 + Zod 完整（HITL_MAP 与 UI 卡片能渲染），工具体内
 *     做 best-effort DB 写或返回结构化 "Phase X 接通中" 提示，CEO 收到后透明告知用户。
 *
 * 设计原则（ADR-0002 约束 ③）：每个 tool 必有 Zod schema；HITL tool 由顶层 `interruptOn`
 * Map（`ceoAgentV2.ts` 的 HITL_MAP）触发 interrupt——工具体本身只负责 resume 后的写库。
 */

import {tool} from '@langchain/core/tools';
import type {StructuredTool} from '@langchain/core/tools';
import {z} from 'zod';
import {getDb} from '../../../../db/connection.ts';
import type {BrandConfig} from '@/types/domain';

// ── 复用现有工具 / service ────────────────────────────────────────────────────

import {readProjectStateTool} from './readProjectState.ts';
import {commitArticleTool} from './commitArticle.ts';
import {updateWorkflowStateTool} from './updateWorkflowState.ts';
import {persistClaimsTool, readClaimsTool} from './claimPersistence.ts';

import {createProject} from '../../../projectService.ts';
import {updateBrandConfig} from '../../../brandConfigService.ts';
import {transitionArticle} from '../../../article/articleWorkflowService.ts';
import {
  planPublish,
  type PublishChannel,
} from '../../../publish/publishWorkflowService.ts';
import {
  createPendingCheck,
  executeCheck,
  type VisibilityCheckOptions,
} from '../../../visibilityChecker.ts';
import {getArtifactById} from '../../../article/articleRepository.ts';

// ── 公共 Zod schemas（HITL tool 共用形态）────────────────────────────────────

const projectIdSchema = z.number().int().positive().describe('项目 ID');
const artifactIdSchema = z.number().int().positive().describe('文章 artifact ID');

/**
 * 只读 SQL 查询小工具——消除 read_* tool 的 Duplicated Code（getRows → JSON.stringify）。
 *
 * 仅服务本文件 3 个 read_* tool——不导出（避免 Speculative Generality）。
 */
function runReadQuery(sql: string, params: (number | string)[]): string {
  const db = getDb();
  const rows = db.prepare(sql).all(...params);
  return JSON.stringify(rows, null, 2);
}

// ── 1. 状态读取类（4 个，纯只读）──────────────────────────────────────────────
//
// read_project_state 已存在（readProjectState.ts）。其余 3 个 v1 ceoTools 已实现，
// 但 v1 工具混了 answerUserTool 等 RAG 入口，这里独立定义精简版本，避免与 v1 耦合。

const readFactsSchema = z.object({
  projectId: projectIdSchema,
  status: z
    .enum(['confirmed', 'candidate', 'rejected'])
    .optional()
    .describe('筛选状态（不传返回全部）'),
  limit: z.number().int().min(1).max(100).optional().describe('返回条数，默认 50'),
});

export const readFactsTool = tool(
  ({projectId, status, limit = 50}) => {
    let sql = `SELECT id, fact_type, fact_key, fact_value, confidence, status, source_entry_id, created_at
               FROM enterprise_facts WHERE project_id = ?`;
    const params: (number | string)[] = [projectId];
    if (status) {
      sql += ' AND status = ?';
      params.push(status);
    }
    sql += ' ORDER BY created_at DESC LIMIT ?';
    params.push(limit);
    return runReadQuery(sql, params);
  },
  {
    name: 'read_facts',
    description:
      '列出项目的事实条目。可按 status 筛选（confirmed/candidate/rejected），默认最近 50 条。subagent 与 CEO 共享调用——article_writer 内部用它拿已确认事实做 Evidence Pack。',
    schema: readFactsSchema,
  },
);

const readArticlesSchema = z.object({
  projectId: projectIdSchema.optional(),
  artifactId: artifactIdSchema.optional(),
  status: z
    .enum(['draft', 'completed', 'published', 'generating', 'failed'])
    .optional()
    .describe('筛选状态'),
  limit: z.number().int().min(1).max(100).optional().describe('返回条数，默认 50'),
});

export const readArticlesTool = tool(
  ({projectId, artifactId, status, limit = 50}) => {
    // 单篇读取
    if (artifactId !== undefined) {
      const row = getArtifactById(artifactId);
      return JSON.stringify(row ?? {error: `artifact ${artifactId} 不存在`}, null, 2);
    }
    if (projectId === undefined) {
      return JSON.stringify({error: '需提供 projectId 或 artifactId'}, null, 2);
    }
    let sql = `SELECT id, title, artifact_type, status, review_status, created_at, updated_at
               FROM agent_artifacts WHERE project_id = ? AND artifact_type != 'agent_response'`;
    const params: (number | string)[] = [projectId];
    if (status) {
      sql += ' AND status = ?';
      params.push(status);
    }
    sql += ' ORDER BY created_at DESC LIMIT ?';
    params.push(limit);
    return runReadQuery(sql, params);
  },
  {
    name: 'read_articles',
    description:
      '列出项目的文章 / 按 artifactId 拿单篇。article_writer / claim_reviewer / geo_reviewer 共享调用——他们按 artifactId 拿正文做审核。',
    schema: readArticlesSchema,
  },
);

const readKnowledgeSchema = z.object({
  projectId: projectIdSchema,
  limit: z.number().int().min(1).max(100).optional().describe('返回条数，默认 50'),
});

export const readKnowledgeTool = tool(
  ({projectId, limit = 50}) => {
    return runReadQuery(
      `SELECT id, title, source_type, source_file_path, status, created_at
       FROM knowledge_entries WHERE project_id = ? ORDER BY created_at DESC LIMIT ?`,
      [projectId, limit],
    );
  },
  {
    name: 'read_knowledge',
    description:
      '列出项目的知识库条目（用户上传的资料）。fact_extractor / article_writer 共享调用。',
    schema: readKnowledgeSchema,
  },
);

// ── 2. 状态写入类（4 个）──────────────────────────────────────────────────────

const upsertBrandProfileSchema = z.object({
  projectId: projectIdSchema,
  brandProfile: z
    .record(z.string(), z.unknown())
    .describe('品牌配置字段（domain / industry / coreKeywords 等），UPSERT brand_config 行'),
});

export const upsertBrandProfileTool = tool(
  ({projectId, brandProfile}) => {
    // updateBrandConfig 是 upsert：未传入字段保留原值，传入字段覆盖。直接 patch 即可。
    updateBrandConfig(projectId, brandProfile as Partial<Omit<BrandConfig, 'projectId'>>);
    return JSON.stringify({ok: true, projectId, updatedFields: Object.keys(brandProfile)}, null, 2);
  },
  {
    name: 'upsert_brand_profile',
    description:
      "UPSERT 项目品牌配置（brand_config 行）。用户说'我们公司主要做 XX 行业'时调本工具更新 brandProfile。",
    schema: upsertBrandProfileSchema,
  },
);

const createProjectSchema = z.object({
  name: z.string().min(1).describe('项目名称，通常为企业名称'),
  description: z.string().optional().describe('项目描述'),
  industry: z.string().optional().describe('所属行业'),
  region: z.string().optional().describe('地区'),
});

export const createProjectTool = tool(
  ({name, description, industry, region}) => {
    const project = createProject({name, description, industry, region});
    return JSON.stringify({ok: true, projectId: project.id, name: project.name}, null, 2);
  },
  {
    name: 'create_project',
    description: '创建新项目。CEO 唯一非 HITL 写入类工具——创建项目是低风险操作。',
    schema: createProjectSchema,
  },
);

const applyReviewDecisionSchema = z.object({
  artifactId: artifactIdSchema.describe('文章 artifact ID'),
  stage: z
    .enum(['claim', 'geo'])
    .describe('审核阶段：claim=事实核查 / geo=GEO 维度'),
  passed: z.boolean().describe('是否通过'),
  note: z.string().optional().describe('审核备注'),
  /**
   * 是否为终审（CEO 显式拍板进 approved/rejected 终态）。
   *
   * 两阶段语义（#197 / Phase C4 修复 apply_review_decision 状态扁平化 bug）：
   *   - final=false（默认，阶段审核）：claim → claim_reviewed/claim_rejected；
   *     geo → geo_reviewed/geo_rejected。对齐 ALLOWED_TRANSITIONS 的中间态——
   *     `transitionArticle` 在事务内写 article_reviews 审计行（review_type 按目标态
   *     前缀 claim/geo 自动分类）。
   *   - final=true（终审）：passed ? 'approved' : 'rejected'——仅 geo_reviewed 态可
   *     进 approved（ALLOWED_TRANSITIONS `draft|geo_reviewed → approved`），人工也可
   *     在任意审核态推 rejected（打回）。终审不写额外审计行（transitionArticle 已写
   *     review_type='manual' 的 article_reviews）。
   *
   * 不传 final（旧调用方）按阶段审核处理——与 v1 服务写入的中间态一致，不破坏状态机。
   */
  final: z.boolean().optional().describe('终审标志：true 进 approved/rejected 终态（CEO 拍板），默认 false（阶段审核写中间态）'),
});

/**
 * apply_review_decision ⚡HITL——写审核决策。
 *
 * 走 `transitionArticle` 状态机入口（ADR-0001 不变量）。两阶段语义（#197）：
 *   - final=false：claim → claim_reviewed/claim_rejected；geo → geo_reviewed/geo_rejected
 *     （对齐 ALLOWED_TRANSITIONS 的中间态，跳过扁平 approved/rejected bug）
 *   - final=true：passed ? 'approved' : 'rejected'（CEO 终审，仅 geo_reviewed 可进 approved）
 *
 * Phase C 起 claim_extractor / claim_reviewer / geo_reviewer subagent 已就位——
 * CEO 串行派这三段拿 ReviewResult / GeoReviewResult 后调本工具（HITL）落阶段审核决策；
 * 用户在 UI 全部 approve 后，CEO 视情况再调本工具 final=true 收尾 approved（或用户在
 * Dashboard 手动推 approved，走 manual_review trigger）。
 *
 * applyPassedFlag 兼容性：transitionArticle 内部 applyPassedFlag 会把
 * {reviewStatus:'claim_reviewed', passed:false} 重写为 claim_rejected、
 * {reviewStatus:'geo_reviewed', passed:false} 重写为 geo_rejected。本工具已直接计算
 * 对应的 *_rejected 目标态，故 applyPassedFlag 对 passed=false 是 no-op（不双重触发，
 * 结果一致）；passed=true 时 applyPassedFlag 不动目标态。这是有意保留的双保险——
 * 防止未来调用方忘传 passed 时状态机仍能落到正确的 *_rejected。
 */
export const applyReviewDecisionTool = tool(
  ({artifactId, stage, passed, note, final: isFinal}) => {
    const db = getDb();
    // 两阶段语义：final=true 才进 approved/rejected 终态，否则按 stage 写中间态。
    const reviewStatus = isFinal
      ? passed
        ? 'approved'
        : 'rejected'
      : stage === 'claim'
        ? passed
          ? 'claim_reviewed'
          : 'claim_rejected'
        : passed
          ? 'geo_reviewed'
          : 'geo_rejected';
    transitionArticle(
      artifactId,
      {reviewStatus},
      {
        trigger: isFinal ? `ceo_${stage}_review_final` : `ceo_${stage}_review`,
        reviewer: 'human',
        reviewNote: note ?? `${stage} ${passed ? 'approved' : 'rejected'} by CEO HITL${isFinal ? ' (final)' : ''}`,
        passed,
      },
      db,
    );
    // 阶段审核写 article_reviews 阶段审计行（best-effort，table schema 见迁移）。
    // final=true 时 transitionArticle 已写 review_type='manual' 审计行，不重复写。
    if (!isFinal) {
      try {
        db.prepare(
          `INSERT INTO article_reviews (artifact_id, project_id, review_type, reviewer, passed, notes, created_at)
           SELECT ?, project_id, ?, 'human', ?, ?, datetime('now')
           FROM agent_artifacts WHERE id = ?`,
        ).run(artifactId, stage, passed ? 1 : 0, note ?? null, artifactId);
      } catch (auditErr) {
        console.warn('[applyReviewDecisionTool] article_reviews insert failed:', auditErr);
      }
    }
    return JSON.stringify({ok: true, artifactId, stage, passed, final: isFinal ?? false, reviewStatus}, null, 2);
  },
  {
    name: 'apply_review_decision',
    description:
      '⚡需用户审批 写文章审核决策（claim / geo 阶段通过/拒绝，或终审）。两阶段语义：final 不传/默认 false 时按 stage 写中间态（claim→claim_reviewed/claim_rejected；geo→geo_reviewed/geo_rejected，对齐 ALLOWED_TRANSITIONS）；final=true 时进终态 approved/rejected（CEO 终审，仅 geo_reviewed 可进 approved）。内部调 transitionArticle 写 review_status 列。CEO 串行派 claim_extractor → claim_reviewer → geo_reviewer 拿 ReviewResult/GeoReviewResult 后调本工具（HITL）落阶段审核；用户 approve 后可再调本工具 final=true 收尾 approved。',
    schema: applyReviewDecisionSchema,
  },
);

// update_workflow_state 已存在（updateWorkflowState.ts）

// ── 3. 事实/信源采纳类（2 个，HITL）──────────────────────────────────────────

const reviewFactSchema = z.object({
  factId: z.number().int().positive().describe('待审核的事实 ID'),
  decision: z.enum(['confirmed', 'rejected']).describe('审核决策'),
  note: z.string().optional().describe('审核备注'),
});

export const reviewFactTool = tool(
  ({factId, decision, note}) => {
    const db = getDb();
    const result = db
      .prepare(
        `UPDATE enterprise_facts SET status = ?, updated_at = datetime('now') WHERE id = ?`,
      )
      .run(decision, factId);
    if (Number(result.changes) === 0) {
      return JSON.stringify({error: `事实 ${factId} 不存在`}, null, 2);
    }
    return JSON.stringify({ok: true, factId, status: decision, note: note ?? null}, null, 2);
  },
  {
    name: 'review_fact',
    description:
      '⚡需用户审批 确认 / 拒绝事实。CEO 派 fact_extractor 拿候选 Fact[] 后调本工具（HITL）让用户确认。UPDATE enterprise_facts.status 列。',
    schema: reviewFactSchema,
  },
);

const adoptSourceSchema = z.object({
  sourceDecisionId: z.number().int().positive().describe('信源决策 ID'),
  adopted: z.boolean().describe('是否采纳'),
  reason: z.string().optional().describe('采纳/拒绝理由'),
});

export const adoptSourceTool = tool(
  ({sourceDecisionId, adopted, reason}) => {
    const db = getDb();
    const status = adopted ? 'adopted' : 'rejected';
    const result = db
      .prepare(
        `UPDATE source_decisions SET status = ?, reason = ?, updated_at = datetime('now') WHERE id = ?`,
      )
      .run(status, reason ?? null, sourceDecisionId);
    if (Number(result.changes) === 0) {
      return JSON.stringify({error: `信源 ${sourceDecisionId} 不存在`}, null, 2);
    }
    return JSON.stringify(
      {ok: true, sourceDecisionId, status, reason: reason ?? null},
      null,
      2,
    );
  },
  {
    name: 'adopt_source',
    description:
      '⚡需用户审批 采纳 / 拒绝信源。CEO 派 source_discoverer 拿 SourceCandidate[] 后调本工具（HITL）让用户采纳。UPDATE source_decisions.status 列。',
    schema: adoptSourceSchema,
  },
);

// ── 4. 问题池落盘类（1 个，HITL，🆕 T3 §6.2）─────────────────────────────────

const selectQuestionSchema = z.object({
  projectId: projectIdSchema,
  questionIds: z
    .array(z.number().int().positive())
    .min(1)
    .describe('选中的问题 ID 列表'),
});

export const selectQuestionTool = tool(
  ({projectId, questionIds}) => {
    const db = getDb();
    const placeholders = questionIds.map(() => '?').join(',');
    const result = db.prepare(
      `UPDATE question_pools
         SET status = 'selected', updated_at = datetime('now')
       WHERE project_id = ? AND id IN (${placeholders})`,
    ).run(projectId, ...questionIds);
    return JSON.stringify(
      {
        ok: true,
        projectId,
        selectedCount: Number(result.changes),
        questionIds,
      },
      null,
      2,
    );
  },
  {
    name: 'select_question',
    description:
      '⚡需用户审批 选中问题池中的问题。CEO 派 question_generator 拿 Question[] 后调本工具（HITL）让用户选中。UPDATE question_pools.status = selected。',
    schema: selectQuestionSchema,
  },
);

// ── 5. 文章 freehand 类（4 个）────────────────────────────────────────────────
//
// commit_article 已存在（commitArticle.ts）。其余 3 个本节定义。

const updateArticleSchema = z.object({
  artifactId: artifactIdSchema,
  content: z.string().min(1).optional().describe('新文章正文（markdown）'),
  title: z.string().min(1).optional().describe('新标题'),
});

/**
 * update_article——更新文章 content / title（非 HITL）。
 *
 * 不碰 status 列（ADR-0001：状态机不可绕过）。用户说"我手动改了文章"或 rewrite_section
 * 拿到新 content 后由 CEO 调本工具落盘。
 */
export const updateArticleTool = tool(
  ({artifactId, content, title}) => {
    const db = getDb();
    const sets: string[] = [];
    const params: (string | number)[] = [];
    if (content) {
      sets.push('content = ?');
      params.push(content);
    }
    if (title) {
      sets.push('title = ?');
      params.push(title);
    }
    if (sets.length === 0) {
      return JSON.stringify({error: '需提供 content 或 title 至少一项'}, null, 2);
    }
    sets.push("updated_at = datetime('now')");
    params.push(artifactId);
    const result = db
      .prepare(`UPDATE agent_artifacts SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params);
    return JSON.stringify({ok: true, artifactId, updatedFields: sets.slice(0, -1)}, null, 2);
  },
  {
    name: 'update_article',
    description:
      "更新文章 content / title（不碰 status——status 走 transitionArticle）。用户说'我改了第 3 段'或 rewrite_section 拿到新 content 后调本工具落盘。",
    schema: updateArticleSchema,
  },
);

const deleteArticleSchema = z.object({
  artifactId: artifactIdSchema,
});

/**
 * delete_article ⚡HITL——软删 + 翻 failed。
 *
 * 软删（保留行）+ transitionArticle 翻 status='failed'（ADR-0001：状态机不可绕过）。
 * 用户说"这篇不要了"时调本工具（HITL 让用户确认——删除不可恢复）。
 */
export const deleteArticleTool = tool(
  ({artifactId}) => {
    const db = getDb();
    transitionArticle(
      artifactId,
      {status: 'failed'},
      {trigger: 'ceo_delete', reviewer: 'human', reviewNote: 'soft delete by CEO HITL'},
      db,
    );
    return JSON.stringify({ok: true, artifactId, status: 'failed', deleted: true}, null, 2);
  },
  {
    name: 'delete_article',
    description:
      '⚡需用户审批 软删文章（status→failed，保留行）。不可恢复——必须 HITL 确认。',
    schema: deleteArticleSchema,
  },
);

const rewriteSectionSchema = z.object({
  artifactId: artifactIdSchema,
  locator: z
    .object({
      paragraph: z.number().int().min(1).optional().describe('段落序号（1-based）'),
      heading: z.string().optional().describe('按 heading 文本定位'),
    })
    .describe('段落定位器（paragraph 或 heading 二选一）'),
  instruction: z.string().min(1).describe('改写指令（如"把语气从宣传改为客观"）'),
});

/**
 * rewrite_section——段落改写（非 HITL）。
 *
 * Phase B 结构化占位：返回提示让 CEO 告诉用户"section-rewriter skill 待 Phase C 接通"。
 * 接通后内部调 `callSkillLlm({skillDir: 'section-rewriter'})` 拿新 content（不自动落盘）。
 */
export const rewriteSectionTool = tool(
  ({artifactId, locator, instruction}) => {
    return JSON.stringify(
      {
        ok: false,
        artifactId,
        locator,
        instruction,
        message:
          'section-rewriter skill 待 Phase C 接通。当前请用户在「文章管理」中手动编辑，或派 article_writer 重写全文。',
        phase: 'B3-stub',
      },
      null,
      2,
    );
  },
  {
    name: 'rewrite_section',
    description:
      '重写文章指定段落。Phase B3 结构化占位——完整 LLM 改写在 Phase C 接通（section-rewriter skill）。当前返回提示让 CEO 引导用户手动编辑。',
    schema: rewriteSectionSchema,
  },
);

// ── 6. 跨 artifact 类（2 个）──────────────────────────────────────────────────

const transferTitleSchema = z.object({
  fromArtifactId: artifactIdSchema.describe('源文章 ID'),
  toArtifactId: artifactIdSchema.describe('目标文章 ID'),
});

export const transferTitleTool = tool(
  ({fromArtifactId, toArtifactId}) => {
    const db = getDb();
    const from = getArtifactById(fromArtifactId);
    const to = getArtifactById(toArtifactId);
    if (!from || !to) {
      return JSON.stringify(
        {error: `源或目标文章不存在 (from=${fromArtifactId}, to=${toArtifactId})`},
        null,
        2,
      );
    }
    db.prepare(
      `UPDATE agent_artifacts SET title = ?, updated_at = datetime('now') WHERE id = ?`,
    ).run(from.title, toArtifactId);
    return JSON.stringify(
      {ok: true, fromArtifactId, toArtifactId, newTitle: from.title},
      null,
      2,
    );
  },
  {
    name: 'transfer_title',
    description: '把一篇文章的标题转移到另一篇。两篇 artifact 必须存在。',
    schema: transferTitleSchema,
  },
);

const swapSectionSchema = z.object({
  fromArtifactId: artifactIdSchema,
  toArtifactId: artifactIdSchema,
  sectionLocator: z
    .object({
      heading: z.string().describe('按 heading 文本定位段落'),
    })
    .describe('段落定位'),
});

/**
 * swap_section——跨文章段落互换（非 HITL）。
 *
 * Phase B3 结构化占位——完整段落互换需要 markdown 解析 + 重写，待 Phase C 接通。
 */
export const swapSectionTool = tool(
  ({fromArtifactId, toArtifactId, sectionLocator}) => {
    return JSON.stringify(
      {
        ok: false,
        fromArtifactId,
        toArtifactId,
        sectionLocator,
        message:
          '段落互换待 Phase C 接通（需 markdown 解析支持）。当前请用户手动编辑。',
        phase: 'B3-stub',
      },
      null,
      2,
    );
  },
  {
    name: 'swap_section',
    description:
      '跨文章互换指定段落。Phase B3 结构化占位——Phase C 接通完整 markdown 解析。',
    schema: swapSectionSchema,
  },
);

// ── 7. 发布/可见性触发类（3 个）───────────────────────────────────────────────

const executePublishSchema = z.object({
  artifactId: artifactIdSchema,
  channels: z
    .array(
      z.object({
        name: z.string().min(1).describe('渠道名称'),
        platform: z.string().min(1).describe('平台标识（chaojimeijie / wechat / ...）'),
        channelType: z.string().optional().describe('渠道类型'),
      }),
    )
    .min(1)
    .describe('发布渠道列表'),
  publishPlanId: z.number().int().positive().optional().describe('关联的 publish_plan ID（若有）'),
});

/**
 * execute_publish ⚡HITL——执行发布。
 *
 * Phase B3 结构化占位——完整 publisher 流程（chaojimeijie API 调用、poller、visibility
 * kick-off）在 Phase D 接通。当前调 planPublish 建 pending 行（写 publish_records）+
 * 立即返回，让 CEO 收到"已入队，Phase D 执行"的提示。
 */
export const executePublishTool = tool(
  ({artifactId, channels}) => {
    const db = getDb();
    const artifact = getArtifactById(artifactId);
    if (!artifact) {
      return JSON.stringify({error: `文章 ${artifactId} 不存在`}, null, 2);
    }
    // 建 pending publish_records（planPublish 是纯 CRUD，与 v1 共享）
    const recordIds = planPublish(artifactId, artifact.project_id, channels as PublishChannel[], db);
    return JSON.stringify(
      {
        ok: true,
        artifactId,
        projectId: artifact.project_id,
        recordIds,
        message:
          'publish_records 已建（pending）。Phase D 接通完整 publisher（chaojimeijie API 调用、poller、visibility kick-off）。',
        phase: 'B3-partial',
      },
      null,
      2,
    );
  },
  {
    name: 'execute_publish',
    description:
      '⚡需用户审批 执行发布。Phase B3 部分接通——建 pending publish_records；完整 publisher 流程（API 调用、poller、visibility）在 Phase D 接通。',
    schema: executePublishSchema,
  },
);

const addPlannedRecordsSchema = z.object({
  artifactId: artifactIdSchema,
  channels: z
    .array(
      z.object({
        name: z.string().min(1),
        platform: z.string().min(1),
        channelType: z.string().optional(),
      }),
    )
    .min(1)
    .describe('计划发布的渠道列表'),
});

/**
 * add_planned_records ⚡HITL 🆕——创建 publish_records（不立即执行）。
 *
 * T3 §6.2 新增的 HITL tool——把"规划"和"执行"分开。planPublish 是纯 CRUD（T3 §6.1
 * 验证），所以本工具直接调它写 publish_records 行（status='pending'）。
 */
export const addPlannedRecordsTool = tool(
  ({artifactId, channels}) => {
    const db = getDb();
    const artifact = getArtifactById(artifactId);
    if (!artifact) {
      return JSON.stringify({error: `文章 ${artifactId} 不存在`}, null, 2);
    }
    const recordIds = planPublish(artifactId, artifact.project_id, channels as PublishChannel[], db);
    return JSON.stringify(
      {ok: true, artifactId, recordIds, count: recordIds.length, status: 'pending'},
      null,
      2,
    );
  },
  {
    name: 'add_planned_records',
    description:
      '⚡需用户审批 🆕 创建 publish_records（不立即执行）。T3 §6.2 新增 HITL——把规划与执行分开。后续调 execute_publish 才真正发布。',
    schema: addPlannedRecordsSchema,
  },
);

const triggerVisibilityCheckSchema = z.object({
  projectId: projectIdSchema,
  keywords: z.array(z.string()).optional().describe('自定义关键词（不传用 brandConfig.coreKeywords）'),
  artifactIds: z.array(z.number().int().positive()).optional().describe('指定文章 IDs'),
});

/**
 * trigger_visibility_check——fire-and-forget 触发豆包可见性检测。
 *
 * 复用 v1 的 createPendingCheck + executeCheck（90s 豆包流式）。立即返回 checkId 让
 * CEO 继续编排——不阻塞。executeCheck 内部 catch 写 status='failed'，不抛错。
 */
export const triggerVisibilityCheckTool = tool(
  ({projectId, keywords, artifactIds}) => {
    const db = getDb();
    // 若未指定 artifactIds，取项目最近一篇 published 文章
    const targetArtifactIds =
      artifactIds ??
      (db
        .prepare(
          `SELECT id FROM agent_artifacts
             WHERE project_id = ? AND artifact_type = 'article' AND status = 'published'
             ORDER BY updated_at DESC LIMIT 1`,
        )
        .all(projectId) as Array<{id: number}>)
          .map((r) => r.id);
    if (targetArtifactIds.length === 0) {
      return JSON.stringify(
        {error: '项目无已发布文章——先 execute_publish 再触发可见性检测'},
        null,
        2,
      );
    }
    // 拿 published_url（从 publish_records 找）。
    // #183 code-review fix：Phase B3 的 execute_publish 只建 pending 行（无 published_url），
    // 完整 publisher（chaojimeijie API 调用 + published_url 回写）在 Phase D 接通。
    // 本工具因此 Phase B3 阶段大概率返回"未发布"错误——这是预期，待 Phase D 接通。
    const record = db
      .prepare(
        `SELECT id, published_url FROM publish_records
           WHERE artifact_id = ? AND status = 'published' AND published_url IS NOT NULL
           ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(targetArtifactIds[0]) as {id: number; published_url: string} | undefined;
    if (!record) {
      return JSON.stringify(
        {
          error:
            '文章未发布（无 published_url）——Phase B3 的 execute_publish 仅建 pending 行，' +
            '完整 publisher 在 Phase D 接通后才产出 published_url',
          phase: 'B3-partial',
        },
        null,
        2,
      );
    }
    const opts: VisibilityCheckOptions = {
      projectId,
      artifactId: targetArtifactIds[0],
      publishRecordId: record.id,
      publishedUrl: record.published_url,
      // keywords 数组拼成 query 字符串（VisibilityCheckOptions 不直接收 keywords）
      query: keywords && keywords.length > 0 ? keywords.join(' ') : undefined,
    };
    const checkId = createPendingCheck(opts, db);
    // fire-and-forget——立即返回 checkId 让 CEO 继续编排
    void executeCheck(checkId, opts, db).catch((err) => {
      console.warn(`[triggerVisibilityCheck] check ${checkId} failed:`, err);
    });
    return JSON.stringify(
      {ok: true, checkId, artifactId: targetArtifactIds[0], status: 'checking'},
      null,
      2,
    );
  },
  {
    name: 'trigger_visibility_check',
    description:
      'fire-and-forget 触发豆包可见性检测（90s 异步流式）。立即返回 checkId 不阻塞编排。完成 status=done 后派 visibility_diagnoser 做 4 维 LLM 评分。',
    schema: triggerVisibilityCheckSchema,
  },
);

// ── 汇总导出（22 个工具）──────────────────────────────────────────────────────

/**
 * v2 CEO 全量工具列表（22 个）。
 *
 * 按 T3 §6.2 表组织：
 *   - 状态读取（5）：read_project_state / read_facts / read_articles / read_claims /
 *     read_knowledge
 *   - 状态写入（4）：upsert_brand_profile / create_project / apply_review_decision⚡ /
 *     update_workflow_state
 *   - claim 落盘（1）：persist_claims⚡（#199——审核链断点修复，先删后插 idempotent）
 *   - 事实/信源采纳（2）：review_fact⚡ / adopt_source⚡
 *   - 问题池落盘（1）：select_question⚡
 *   - 文章 freehand（4）：commit_article⚡ / update_article / delete_article⚡ / rewrite_section
 *   - 跨 artifact（2）：transfer_title / swap_section
 *   - 发布/可见性触发（3）：execute_publish⚡ / add_planned_records⚡ / trigger_visibility_check
 *
 * ⚡ = HITL tool（runtime 顶层 interruptOn Map 配 InterruptOnConfig，调时自动 interrupt）。
 */
export const CEO_TOOLS_V2: StructuredTool[] = [
  // 状态读取（5）
  readProjectStateTool,
  readFactsTool,
  readArticlesTool,
  readClaimsTool,
  readKnowledgeTool,
  // 状态写入（4）
  upsertBrandProfileTool,
  createProjectTool,
  applyReviewDecisionTool,
  persistClaimsTool,
  updateWorkflowStateTool,
  // 事实/信源采纳（2）
  reviewFactTool,
  adoptSourceTool,
  // 问题池落盘（1）
  selectQuestionTool,
  // 文章 freehand（4）
  commitArticleTool,
  updateArticleTool,
  deleteArticleTool,
  rewriteSectionTool,
  // 跨 artifact（2）
  transferTitleTool,
  swapSectionTool,
  // 发布/可见性触发（3）
  executePublishTool,
  addPlannedRecordsTool,
  triggerVisibilityCheckTool,
];
