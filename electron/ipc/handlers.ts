import {app, ipcMain, dialog, BrowserWindow} from 'electron';
import {getDb} from '../db/connection.ts';
import {runMigrations} from '../db/migrations.ts';
import {
  AgentTaskCreateSchema,
  AgentTaskIdSchema,
  AgentTaskListSchema,
  AgentTaskResumeSchema,
  AgentTaskInterruptRespondSchema,
  AgentTaskRunSchema,
  AppPathSchema,
  ArticleGenerateRankingSchema,
  ArticleGenerateSchema,
  ArticleIdSchema,
  ArticleUpdateContentSchema,
  PipelineRunSchema,
  GeoflowStageStatusSchema,
  AssistantHistorySchema,
  AssistantQueueListSchema,
  AssistantQueueUpdateSchema,
  AssistantStreamCancelSchema,
  AssistantStreamStartSchema,
  DbExecSchema,
  DbQuerySchema,
  DraftGetSchema,
  DraftListSchema,
  DraftReviewSchema,
  DraftUpdateSchema,
  FactConfirmSchema,
  QuestionGenerateSchema,
  QuestionListSchema,
  QuestionRejectSchema,
  QuestionSelectSchema,
  SourceDiscoverSchema,
  SourceAdoptSchema,
  SourceSkipSchema,
  SourceListDecisionsSchema,
  SourceClearDecisionsSchema,
  SourceRemoveDecisionSchema,
  TitleGenerateSchema,
  FactExtractSchema,
  FactListPendingSchema,
  FactListSchema,
  FactMissingFieldsSchema,
  FactModifyAndConfirmSchema,
  FactParseReviewIntentSchema,
  FactRejectSchema,
  KbFactsUpdateSchema,
  KbIndexEntrySchema,
  KbIngestFileSchema,
  KbIngestTextSchema,
  KbSearchSchema,
  OpenFileSchema,
  ProjectCreateSchema,
  ProjectIdSchema,
  ProjectUpdateSchema,
  PublishApproveSchema,
  PublishExecuteSchema,
  PublishPlanSchema,
  PublishRunSchema,
  PublishStatusSchema,
  ChaojimeijieListResourcesSchema,
  ChaojimeijieRecommendResourcesSchema,
  RagAskSchema,
  ReflectionIdSchema,
  ReflectionListSchema,
  SettingsUpdateSchema,
  BrandConfigUpdateSchema,
  ToolApprovalRespondSchema,
  VectorSearchSchema,
  VisibilityCheckSchema,
  VisibilityDiagnoseSchema,
} from './schemas.ts';
import {indexEntry} from '../services/indexingService.ts';
import {embedText} from '../services/embedding.ts';
import {searchSimilarChunks} from '../services/vectorStore.ts';
import {
  createProject,
  listProjects,
  getProject,
  updateProject,
  deleteProject,
  countProjectArtifacts,
} from '../services/projectService.ts';
import {askQuestion} from '../services/ragService.ts';
import {
  discoverSources,
  upsertSourceDecision,
  listSourceDecisions,
  clearSourceDecisions,
  removeSourceDecision,
} from '../services/article/sourceDiscoveryService.ts';
import {runMdDrivenSkill} from '../services/agent/mdDrivenRunner.ts';
import {runDeepAgentTask} from '../services/agent/geoAgentDeepAgentRuntime.ts';
import {runCeoAgentV2Task} from '../services/agent/v2/ceoAgentV2.ts';
import {hasPendingInterrupt} from '../services/agent/checkpointer.ts';
// #182/T3 §1.3: HITL resume 适配层——项目本地 {type,note?,editedArgs?} ↔
// langchain {type,message?,editedAction:{name,args}}。纯函数，独立单测。
import {
  parseLastInterrupt,
  buildLangchainResumeValue,
  extractActionRequestIds,
} from './hitlResume.ts';
import {extractFacts} from '../services/facts/factExtractionService.ts';
import {runFactOntologySkill} from '../services/facts/factOntologySkill.ts';
import {confirmFacts, rejectFacts, modifyAndConfirm} from '../services/facts/factReviewService.ts';
import {parseReviewIntent} from '../services/facts/factReviewIntentParser.ts';
import {
  getMissingFieldsAndWarnings,
  getPendingReviewSession,
} from '../services/facts/pendingFactReviewService.ts';
import {listFacts} from '../services/facts/factRepository.ts';
import {generateArticle, generateRankingArticleEntry} from '../services/article/articleGenerationService.ts';
import {executeArticlePipeline} from '../services/article/articlePipelineService.ts';
import {getStageStatuses} from '../services/geoflow/stageStatusService.ts';
import {reviewClaims} from '../services/article/claimReviewService.ts';
import {reviewGeo} from '../services/article/geoReviewService.ts';
import {generateQuestions, selectQuestion, rejectQuestion, listQuestions} from '../services/article/questionPoolService.ts';
import {
  listArticlesByProject,
  getArtifactById,
  getArticleMetaByArtifactId,
  getClaimsWithSources,
  getReviewsByArtifactId,
  updateArticleContent,
} from '../services/article/articleRepository.ts';
import {transitionArticle, updateDraftContent} from '../services/article/articleWorkflowService.ts';
import {transitionPublish, executePublish, planPublish, runPublishBatch} from '../services/publish/publishWorkflowService.ts';
import {createChaojimeijieClient} from '../services/publish/chaojimeijie/client.ts';
import {rankResources} from '../services/publish/chaojimeijie/resourceSelector.ts';
import {createPendingCheck, executeCheck} from '../services/visibilityChecker.ts';
import {diagnoseVisibility} from '../services/visibility/visibilityDiagnosisService.ts';
import {startRun, cancelRun, resolveToolApproval} from '../services/assistant/assistantRuntime.ts';
import {getUserSettings, updateUserSettings} from '../services/settingsService.ts';
import {getBrandConfig, updateBrandConfig} from '../services/brandConfigService.ts';
import type {IpcChannels} from './channels.ts';
import type {
  AgentArtifact,
  AgentTask,
  PublishRecord,
  SourceRecommendation,
  TitleCandidate,
  VisibilityCheck,
} from '@/types/domain';

let mainWindow: BrowserWindow | null = null;

export function setMainWindow(win: BrowserWindow | null) {
  mainWindow = win;
}

/**
 * #182/T4 §3.2: GEO_AGENT_V2 feature flag——控制 agentTask:run/resume/respondInterrupt
 * 走 v1 (runDeepAgentTask) 还是 v2 (runCeoAgentV2Task)。
 *
 * - 未设置 / 'false' / '0'：走 v1（默认，Phase A 不接管真实流量，acceptance #5）
 * - 'true' / '1'：走 v2（Phase B 起按 workflow 切换）
 *
 * 读取时机：每次调用 isV2Runtime() 时现读 env——支持测试通过 process.env 注入切换，
 * 不缓存。
 */
function isV2Runtime(): boolean {
  const v = process.env.GEO_AGENT_V2;
  return v === 'true' || v === '1';
}

function createHandler<T extends keyof IpcChannels>(
  channel: T,
  handler: (
    ...args: Parameters<IpcChannels[T]>
  ) =>
    | Promise<ReturnType<IpcChannels[T]>>
    | ReturnType<IpcChannels[T]>,
) {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      return await handler(...(args as Parameters<IpcChannels[T]>));
    } catch (error) {
      console.error(`IPC error on ${channel}:`, error);
      throw error;
    }
  });
}

export function registerIpcHandlers() {
  const db = getDb();

  createHandler('ping', () => 'pong');

  createHandler('db:query', (sql, params) => {
    const validated = DbQuerySchema.parse({sql, params});
    return db.prepare(validated.sql).all(...(validated.params ?? []));
  });

  createHandler('db:exec', (sql, params) => {
    const validated = DbExecSchema.parse({sql, params});
    return db.prepare(validated.sql).run(...(validated.params ?? []));
  });

  createHandler('db:migrate', () => {
    return runMigrations(db);
  });

  createHandler('db:vectorSearch', (params) => {
    const validated = VectorSearchSchema.parse(params);
    const stmt = db.prepare(
      `SELECT rowid, distance FROM ${validated.table} WHERE embedding MATCH ? ORDER BY distance LIMIT ?`,
    );
    return stmt.all(
      JSON.stringify(validated.queryVector),
      validated.limit,
    ) as Array<{rowid: number; distance: number}>;
  });

  createHandler('dialog:openFile', (options) => {
    const validated = OpenFileSchema.parse(options ?? {});
    const result = dialog.showOpenDialogSync({
      properties: validated.multiple
        ? ['openFile', 'multiSelections']
        : ['openFile'],
      filters: validated.filters as Electron.FileFilter[] | undefined,
    });
    return result ?? [];
  });

  createHandler('app:getPath', (name) => {
    const validated = AppPathSchema.parse(name);
    return app.getPath(validated);
  });

  // 项目
  createHandler('project:create', (data) => {
    const validated = ProjectCreateSchema.parse(data);
    return createProject({ ...validated, status: 'active' } as { name: string; description?: string; industry?: string; region?: string; status?: string });
  });

  createHandler('project:list', () => listProjects());

  createHandler('project:get', (id) => {
    const validated = ProjectIdSchema.parse(id);
    return getProject(validated);
  });

  createHandler('project:update', (id, data) => {
    const validatedId = ProjectIdSchema.parse(id);
    ProjectUpdateSchema.parse({ id: validatedId, data });
    updateProject(validatedId, data);
  });

  createHandler('project:delete', (id) => {
    const validated = ProjectIdSchema.parse(id);
    deleteProject(validated);
  });

  createHandler('project:artifactCount', (projectId) => {
    const validated = ProjectIdSchema.parse(projectId);
    return countProjectArtifacts(validated);
  });

  // 知识库
  createHandler('kb:ingestText', async (params) => {
    const validated = KbIngestTextSchema.parse(params);
    const result = db
      .prepare(
        "INSERT INTO knowledge_entries (project_id, title, content, source_type, source_file_path, status, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))",
      )
      .run(validated.projectId, validated.title, validated.content, 'text', null, 'pending');
    const entryId = Number(result.lastInsertRowid);
    return indexEntry(entryId);
  });

  createHandler('kb:ingestFile', async (params) => {
    const validated = KbIngestFileSchema.parse(params);
    const result = db
      .prepare(
        "INSERT INTO knowledge_entries (project_id, title, content, source_type, source_file_path, status, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))",
      )
      .run(validated.projectId, validated.title, null, 'file', validated.filePath, 'pending');
    const entryId = Number(result.lastInsertRowid);
    return indexEntry(entryId);
  });

  createHandler('kb:indexEntry', async (params) => {
    const validated = KbIndexEntrySchema.parse(params);
    return indexEntry(validated.entryId);
  });

  createHandler('kb:search', async (params) => {
    const validated = KbSearchSchema.parse(params);
    const queryVector = await embedText(validated.query);
    return searchSimilarChunks(
      validated.projectId,
      queryVector,
      validated.limit ?? 5,
    );
  });

  createHandler('kb:facts', (projectId) => {
    const validated = ProjectIdSchema.parse(projectId);
    return db
      .prepare('SELECT * FROM enterprise_facts WHERE project_id = ? ORDER BY created_at DESC')
      .all(validated);
  });

  createHandler('kb:factsUpdate', (id, status) => {
    const validated = KbFactsUpdateSchema.parse({id, status});
    db.prepare('UPDATE enterprise_facts SET status = ? WHERE id = ?').run(
      validated.status,
      validated.id,
    );
  });

  // 事实抽取与审核
  createHandler('fact:extract', async (params) => {
    const validated = FactExtractSchema.parse(params);
    if (validated.mode === 'ontology') {
      if (!validated.formInputs) {
        throw new Error("mode 'ontology' 需要提供 formInputs，但未收到该字段");
      }
      return runFactOntologySkill({
        projectId: validated.projectId,
        formInputs: validated.formInputs,
        entryId: validated.entryId,
        chunkIds: validated.chunkIds,
      });
    }
    // mode === 'free' or undefined — existing behaviour
    return extractFacts({
      projectId: validated.projectId,
      entryId: validated.entryId,
      chunkIds: validated.chunkIds,
    });
  });

  createHandler('fact:list', (params) => {
    const validated = FactListSchema.parse(params);
    return listFacts({
      projectId: validated.projectId,
      status: validated.status,
      factType: validated.factType,
      limit: validated.limit,
      offset: validated.offset,
    });
  });

  createHandler('fact:listPending', (params) => {
    const validated = FactListPendingSchema.parse(params);
    return getPendingReviewSession(validated.projectId).facts;
  });

  createHandler('fact:confirm', (params) => {
    const validated = FactConfirmSchema.parse(params);
    return confirmFacts(validated.factIds, {reviewerNote: validated.reviewerNote});
  });

  createHandler('fact:reject', (params) => {
    const validated = FactRejectSchema.parse(params);
    return rejectFacts(validated.factIds, {reviewerNote: validated.reviewerNote});
  });

  createHandler('fact:modifyAndConfirm', (params) => {
    const validated = FactModifyAndConfirmSchema.parse(params);
    return modifyAndConfirm(validated.factId, validated.newFactValue, {
      newFactType: validated.newFactType,
      reviewMessageId: validated.reviewMessageId,
    }).fact;
  });

  createHandler('fact:missingFields', (projectId) => {
    const validated = FactMissingFieldsSchema.parse(projectId);
    return getMissingFieldsAndWarnings(validated);
  });

  createHandler('fact:parseReviewIntent', (params) => {
    const validated = FactParseReviewIntentSchema.parse(params);
    return parseReviewIntent({
      text: validated.text,
      facts: validated.facts as Array<{
        factId: number;
        displayIndex: number;
        factType: string;
        factValue: string;
      }>,
    });
  });

  createHandler('rag:ask', async (params) => {
    const validated = RagAskSchema.parse(params);
    return askQuestion(validated.projectId, validated.query, validated.limit ?? 5);
  });

  // Assistant Runtime — true streaming via AssistantRuntime
  createHandler('assistant:streamStart', async (params) => {
    const validated = AssistantStreamStartSchema.parse(params);
    return startRun(
      {
        sessionId: validated.sessionId,
        projectId: validated.projectId,
        requestId: validated.requestId,
        runType: validated.runType,
      },
      mainWindow,
    );
  });

  createHandler('assistant:streamCancel', (requestId) => {
    const validated = AssistantStreamCancelSchema.parse(requestId);
    cancelRun(validated);
  });

  createHandler('assistant:history', (sessionId, limit) => {
    const validated = AssistantHistorySchema.parse({sessionId, limit});
    return db
      .prepare(
        'SELECT * FROM chat_messages WHERE session_id = ? ORDER BY created_at DESC LIMIT ?',
      )
      .all(validated.sessionId, validated.limit ?? 50);
  });

  createHandler('assistant:queueList', (runId) => {
    const validated = AssistantQueueListSchema.parse(runId);
    return db
      .prepare('SELECT * FROM assistant_queue_items WHERE run_id = ? ORDER BY order_index ASC')
      .all(validated);
  });

  createHandler('assistant:queueUpdate', (itemId, status, metadata) => {
    const validated = AssistantQueueUpdateSchema.parse({itemId, status, metadata});
    db.prepare(
      'UPDATE assistant_queue_items SET status = ?, metadata_json = ?, updated_at = datetime(\'now\') WHERE id = ?',
    ).run(
      validated.status,
      metadata ? JSON.stringify(metadata) : null,
      validated.itemId,
    );
  });

  // 工具审批
  createHandler('toolApproval:respond', (approvalId, approved, note) => {
    const validated = ToolApprovalRespondSchema.parse({approvalId, approved, note});
    db.prepare(
      "UPDATE tool_approvals SET status = ?, reviewer_note = ?, reviewed_at = datetime('now') WHERE id = ?",
    ).run(
      validated.approved ? 'approved' : 'rejected',
      validated.note ?? null,
      validated.approvalId,
    );
    // Resume the suspended generator in AssistantRuntime (Ticket 3)
    resolveToolApproval(validated.approvalId, validated.approved);
  });

  createHandler('toolApproval:listPending', () => {
    return db
      .prepare("SELECT * FROM tool_approvals WHERE status = 'requested' ORDER BY requested_at DESC")
      .all();
  });

  // Agent Task Runtime（骨架）
  createHandler('agentTask:create', (params) => {
    const validated = AgentTaskCreateSchema.parse(params);
    const result = db
      .prepare(
        `INSERT INTO agent_tasks (
           session_id, project_id, title, user_goal, status,
           risk_level, failure_count, loop_count, max_loop_count,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'created', 'low', 0, 0, 12, datetime('now'), datetime('now'))`,
      )
      .run(
        validated.sessionId ?? null,
        validated.projectId ?? null,
        validated.title ?? null,
        validated.userGoal,
      );
    return db.prepare('SELECT * FROM agent_tasks WHERE id = ?').get(Number(result.lastInsertRowid));
  });

  createHandler('agentTask:run', (params) => {
    const validated = AgentTaskRunSchema.parse(params);
    // #88: fire-and-forget — 先同步创建 task 记录并返回（renderer 立即拿到 taskId
    // 订阅 agentTask:event），再在后台异步执行流式 CEO agent。
    // 这样 reply_delta / plan_created 等事件能在 task 执行期间实时推到 renderer。
    // #182/T3 §2.2: origin 字段——按钮入口传 'ipc-button'，chat 入口默认 'agent'。
    //   不传时回退 'agent'，向后兼容现有调用方（acceptance #5）。
    const origin = validated.origin ?? 'agent';
    const created = db
      .prepare(
        `INSERT INTO agent_tasks (
           session_id, project_id, title, user_goal, status,
           current_objective, last_action, risk_level,
           failure_count, loop_count, max_loop_count, origin,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'running', ?, ?, 'low', 0, 0, 12, ?, datetime('now'), datetime('now'))`,
      )
      .run(
        validated.sessionId ?? null,
        validated.projectId ?? null,
        validated.title ?? validated.userGoal.slice(0, 80),
        validated.userGoal,
        'CEO 分析用户意图',
        null,
        origin,
      );
    const taskId = Number(created.lastInsertRowid);
    const taskRow = db.prepare('SELECT * FROM agent_tasks WHERE id = ?').get(taskId);

    // 后台异步执行（不 await）—— 事件通过 mainWindow.webContents.send 实时推送
    // #182/T4 §3.2: GEO_AGENT_V2 feature flag 切换 v1/v2 runtime。
    if (isV2Runtime()) {
      // v2 强制 projectId（project-scoped thread，T3 §1.5）。缺失时回退 v1 路径
      // 而非抛错——保持与 acceptance #5（v1 默认全绿）一致的稳健性。
      if (validated.projectId !== undefined) {
        void runCeoAgentV2Task(validated.userGoal, {
          sessionId: validated.sessionId,
          projectId: validated.projectId,
          title: validated.title,
          mainWindow,
          taskId,
        }).catch((err) => {
          console.error(`[agentTask:run] v2 background execution failed for task ${taskId}:`, err);
        });
      } else {
        // v2 缺 projectId 兜底走 v1（不应发生——按钮/chat 入口都带 projectId）。
        void runDeepAgentTask(validated.userGoal, {
          sessionId: validated.sessionId,
          projectId: validated.projectId,
          title: validated.title,
          files: validated.files as
            | Array<{name: string; type: string; bytes: number; content?: string}>
            | undefined,
          mainWindow,
          taskId,
        }).catch((err) => {
          console.error(`[agentTask:run] fallback v1 execution failed for task ${taskId}:`, err);
        });
      }
    } else {
      void runDeepAgentTask(validated.userGoal, {
        sessionId: validated.sessionId,
        projectId: validated.projectId,
        title: validated.title,
        files: validated.files as
          | Array<{name: string; type: string; bytes: number; content?: string}>
          | undefined,
        mainWindow,
        taskId,
      }).catch((err) => {
        console.error(`[agentTask:run] background execution failed for task ${taskId}:`, err);
      });
    }

    return taskRow;
  });

  createHandler('agentTask:get', (id) => {
    const validated = AgentTaskIdSchema.parse(id);
    return (
      (db.prepare('SELECT * FROM agent_tasks WHERE id = ?').get(validated) as
        | AgentTask
        | undefined) ?? null
    );
  });

  createHandler('agentTask:list', (filters) => {
    const validated = AgentTaskListSchema.parse(filters ?? {});
    let sql = 'SELECT * FROM agent_tasks WHERE 1=1';
    const params: unknown[] = [];
    if (validated.projectId !== undefined) {
      sql += ' AND project_id = ?';
      params.push(validated.projectId);
    }
    if (validated.status !== undefined) {
      sql += ' AND status = ?';
      params.push(validated.status);
    }
    sql += ' ORDER BY created_at DESC LIMIT ?';
    params.push(validated.limit ?? 50);
    return db.prepare(sql).all(...params);
  });

  // #77: resume 实现 — 传递 resumeValue 给 runDeepAgentTask
  // #88: fire-and-forget（与 agentTask:run 一致），事件实时推送
  // #182/T4 §3.2: GEO_AGENT_V2 feature flag 切换 v1/v2 runtime。
  createHandler('agentTask:resume', (params) => {
    const validated = AgentTaskResumeSchema.parse(params);
    const task = db
      .prepare('SELECT * FROM agent_tasks WHERE id = ?')
      .get(validated.taskId) as AgentTask | undefined;
    if (!task) throw new Error(`Task ${validated.taskId} not found`);

    db.prepare(
      `UPDATE agent_tasks SET status = 'running', updated_at = datetime('now') WHERE id = ?`,
    ).run(validated.taskId);

    if (isV2Runtime() && task.project_id !== null) {
      void runCeoAgentV2Task(task.user_goal, {
        sessionId: task.session_id ?? undefined,
        projectId: task.project_id,
        title: task.title ?? undefined,
        // agentTask:resume 的 resumeValue 是 raw（调用方直接传 langchain shape），
        // 与 respondInterrupt 的适配层翻译不同。这里透传给 v2 runtime。
        resumeValue: validated.resumeValue as {decisions: import('@/types/domain').InterruptDecisionV2[]} | undefined,
        mainWindow,
        taskId: validated.taskId,
      }).catch((err) => {
        console.error(`[agentTask:resume] v2 background execution failed for task ${validated.taskId}:`, err);
      });
    } else {
      void runDeepAgentTask(task.user_goal, {
        sessionId: task.session_id ?? undefined,
        projectId: task.project_id ?? undefined,
        title: task.title ?? undefined,
        resumeValue: validated.resumeValue,
        mainWindow,
        taskId: validated.taskId,
      }).catch((err) => {
        console.error(`[agentTask:resume] background execution failed for task ${validated.taskId}:`, err);
      });
    }

    return task;
  });

  // #79/#182: HITL interrupt response — 用户审批中断工具后恢复执行
  // #88: fire-and-forget（与 agentTask:run 一致），事件实时推送
  // #182/T3 §1.3: resume shape 对齐 langchain 原生——decisions {type,note?,editedArgs?}
  //   经 buildLangchainResumeValue 翻译为 {type,message?,editedAction:{name,args}}。
  // #182/T3 §1.4 bug 1: tool_approvals 用 actionRequests[i].id（真实 tool_call_id）
  //   而非 taskId 定位——对齐 v2 ceoAgentV2.ts:332-345 的修复模式。
  // #182/T4 §3.2: GEO_AGENT_V2 feature flag 切换 v1/v2 runtime。
  createHandler('agentTask:respondInterrupt', (params) => {
    const validated = AgentTaskInterruptRespondSchema.parse(params);
    const task = db
      .prepare('SELECT * FROM agent_tasks WHERE id = ?')
      .get(validated.taskId) as (AgentTask & {interrupt_data_json?: string | null}) | undefined;
    if (!task) throw new Error(`Task ${validated.taskId} not found`);

    // 解析最近一次 interrupt 的 actionRequests（容错：parse 失败返回 null）。
    const lastInterrupt = parseLastInterrupt(task.interrupt_data_json ?? null);
    // 提取 (tool_call_id, tool_name) 对，用于 tool_approvals 审计更新。
    const actionRequestIds = extractActionRequestIds(lastInterrupt, validated.taskId);

    // 更新 tool_approvals 审计表——按 actionRequests[i] 顺序匹配 decisions[i]。
    // 若 interrupt_data_json 解析失败（actionRequestIds 为空数组），跳过审计更新
    // 但不阻塞 resume（T3 §1.3 兜底策略：parse 失败仍让用户继续）。
    for (let i = 0; i < validated.decisions.length; i++) {
      const decision = validated.decisions[i];
      const auditTarget = actionRequestIds[i];
      if (!auditTarget) continue;
      try {
        const newStatus = decision.type === 'approve' || decision.type === 'edit'
          ? 'approved'
          : 'rejected';
        db.prepare(
          `UPDATE tool_approvals SET
             status = ?,
             reviewer_note = ?,
             reviewed_at = datetime('now')
           WHERE tool_call_id = ? AND approval_type = ? AND status = 'requested'`,
        ).run(newStatus, decision.note ?? null, auditTarget.toolCallId, auditTarget.toolName);
      } catch (auditErr) {
        console.warn('[handlers] failed to update tool_approvals:', auditErr);
      }
    }

    db.prepare(
      `UPDATE agent_tasks SET status = 'running', updated_at = datetime('now') WHERE id = ?`,
    ).run(validated.taskId);

    // 翻译项目本地 decisions 为 langchain 原生 resumeValue。
    // lastInterrupt 为 null（parse 失败）时，buildLangchainResumeValue 内部兜底
    // edit→approve（因 actionRequests 为空，editedAction.name='unknown'）——
    // 这是最安全的兜底，不阻塞用户。
    const resumeValue = buildLangchainResumeValue(validated.decisions, lastInterrupt);

    if (isV2Runtime() && task.project_id !== null) {
      void runCeoAgentV2Task(task.user_goal, {
        sessionId: task.session_id ?? undefined,
        projectId: task.project_id,
        title: task.title ?? undefined,
        resumeValue,
        mainWindow,
        taskId: validated.taskId,
      }).catch((err) => {
        console.error(`[agentTask:respondInterrupt] v2 background execution failed for task ${validated.taskId}:`, err);
      });
    } else {
      void runDeepAgentTask(task.user_goal, {
        sessionId: task.session_id ?? undefined,
        projectId: task.project_id ?? undefined,
        title: task.title ?? undefined,
        resumeValue,
        mainWindow,
        taskId: validated.taskId,
      }).catch((err) => {
        console.error(`[agentTask:respondInterrupt] background execution failed for task ${validated.taskId}:`, err);
      });
    }

    return task;
  });

  createHandler('agentTask:pause', (id) => {
    const validated = AgentTaskIdSchema.parse(id);
    db.prepare("UPDATE agent_tasks SET status = 'paused', updated_at = datetime('now') WHERE id = ?").run(validated);
  });

  createHandler('agentTask:cancel', (id) => {
    const validated = AgentTaskIdSchema.parse(id);
    db.prepare("UPDATE agent_tasks SET status = 'cancelled', updated_at = datetime('now') WHERE id = ?").run(validated);
  });

  createHandler('agentTask:retry', async (id) => {
    const validated = AgentTaskIdSchema.parse(id);
    // #124/T4: retry 接成真重派（之前是装饰按钮——只写 retrying 状态从不重派）。
    // 走 transitionTask 状态机入口 + incrementAttemptCount，按 origin 分流重派。
    // 与 reaper 共享 redispatchIpcTask 逻辑（reaper.ts）。
    const {transitionTask, incrementAttemptCount, markTaskFailed} = await import('../services/agent/taskStateManager.ts');
    const {rebuildPipelineInput, redispatchIpcTask} = await import('../services/agent/reaper.ts');
    const {hasPendingInterrupt} = await import('../services/agent/checkpointer.ts');
    const {runDeepAgentTask} = await import('../services/agent/geoAgentDeepAgentRuntime.ts');

    try {
      transitionTask(validated, 'retrying', {trigger: 'manual_retry'});
    } catch (err) {
      // 当前态不允许转 retrying（如已 completed/failed）→ 直接报错，不重派
      throw new Error(`agentTask:retry: ${(err as Error).message}`);
    }
    incrementAttemptCount(validated);

    const task = db.prepare('SELECT origin, project_id, user_goal FROM agent_tasks WHERE id = ?')
      .get(validated) as {origin: string; project_id: number | null; user_goal: string} | undefined;
    if (!task) {
      markTaskFailed(validated, 'retry 时 task 不存在', 'manual_retry');
      throw new Error(`agentTask:retry: task ${validated} 不存在`);
    }

    // fire-and-forget——IPC 立即返回，重派在后台跑
    if (task.origin === 'ipc') {
      const input = rebuildPipelineInput(validated, db);
      if (input) {
        void redispatchIpcTask(input);
      } else {
        markTaskFailed(validated, 'retry 无法重建 pipeline input', 'manual_retry');
      }
    } else {
      // agent / resumed origin：带 thread state resume（若有 pending interrupt）否则 fresh 重跑
      // 不传 resumeValue 时 graph 从当前 checkpoint 续（可能 re-trigger interrupt）；
      // 无 pending interrupt 则视为 fresh 重跑（用原 user_goal 作为新输入）。
      const threadId = `task-${validated}`;
      const isResume = hasPendingInterrupt(threadId);
      void runDeepAgentTask(
        task.user_goal,
        {
          taskId: validated,
          projectId: task.project_id ?? undefined,
          resumeValue: isResume ? {} : undefined,
          mainWindow,
        },
      ).catch((err) => {
        console.error(`[agentTask:retry] runDeepAgentTask 失败 task ${validated}:`, err);
      });
    }
  });

  createHandler('agentTask:timeline', (id) => {
    const validated = AgentTaskIdSchema.parse(id);
    return db
      .prepare('SELECT * FROM agent_task_steps WHERE task_id = ? ORDER BY created_at ASC')
      .all(validated);
  });

  createHandler('agentTask:artifacts', (id) => {
    const validated = AgentTaskIdSchema.parse(id);
    return db
      .prepare('SELECT * FROM agent_artifacts WHERE task_id = ? ORDER BY created_at DESC')
      .all(validated);
  });

  // 草稿 / 产物
  createHandler('draft:list', (projectId) => {
    const validated = DraftListSchema.parse(projectId);
    return db
      .prepare('SELECT * FROM agent_artifacts WHERE project_id = ? ORDER BY created_at DESC')
      .all(validated);
  });

  createHandler('draft:get', (id) => {
    const validated = DraftGetSchema.parse(id);
    return (
      (db.prepare('SELECT * FROM agent_artifacts WHERE id = ?').get(validated) as
        | AgentArtifact
        | undefined) ?? null
    );
  });

  createHandler('draft:update', (id, content) => {
    const validated = DraftUpdateSchema.parse({id, content});
    // 只更 content：状态写点统一走 transitionArticle（draft:review / claim / geo），
    // 不再在此处 COALESCE status——避免绕过状态机的裸 UPDATE（#143/T2-b）。
    updateDraftContent(validated.id, validated.content);
  });

  createHandler('draft:review', (id, approved, note) => {
    const validated = DraftReviewSchema.parse({id, approved, note});
    // 走状态机统一入口：写 review_status 列（之前 bug 是写 status 列），
    // 并由 transitionArticle 在事务内 INSERT article_reviews 行。
    transitionArticle(
      validated.id,
      {reviewStatus: validated.approved ? 'approved' : 'rejected'},
      {trigger: 'manual_review', reviewer: 'human', reviewNote: validated.note},
    );
  });

  // 发布
  // 公开列白名单（spec #153 / #159）：renderer 可见的 publish_records 字段。
  // chaojimeijie 内部字段 order_sn/resource_id/preview_url 刻意不选——它们是
  // publisher/poller/reaper 的实现细节（订单号、资源主键、OSS 预览 URL），不应
  // 通过 IPC 出参泄漏到前端。新增 publish_records 列默认不进白名单——若需要
  // renderer 可见，必须同时扩此列表 + 加 PublishRecord 类型字段（避免无意泄漏）。
  const PUBLISH_RECORD_PUBLIC_COLUMNS =
    'id, artifact_id, project_id, platform, channel_name, channel_type, ' +
    'publish_title, external_id, published_url, status, ' +
    'estimated_price, actual_price, published_at, created_at';
  const PUBLISH_RECORD_SELECT_SQL = `SELECT ${PUBLISH_RECORD_PUBLIC_COLUMNS} FROM publish_records WHERE id = ?`;
  /** 按 id 读单条 PublishRecord，只选公开列（隔离 chaojimeijie 内部字段）。 */
  const getPublishRecord = (id: number): PublishRecord =>
    db.prepare(PUBLISH_RECORD_SELECT_SQL).get(id) as PublishRecord;

  createHandler('publish:plan', (params) => {
    // T7/#130: 去重——改调 service 层 planPublish（T5 留的 TODO），
    // 与 PublishAgent publish_plan 工具共用 INSERT 逻辑，避免双写漂移。
    const validated = PublishPlanSchema.parse(params);
    const recordIds = planPublish(
      validated.artifactId,
      validated.projectId,
      validated.channels.map((c: {name: string; platform: string; channelType?: string}) => ({
        name: c.name,
        platform: c.platform,
        channelType: c.channelType,
      })),
    );
    return recordIds.map((id) => getPublishRecord(id));
  });

  createHandler('publish:approve', (params) => {
    // #125/T5-impl: 修语义反 bug（approved ? 'pending' : 'rejected'，approve 分支
    // no-op、reject 分支枚举非法）。改为 approve→publishing / reject→rejected，
    // 全部走 transitionPublish 状态机（拒绝裸 UPDATE status 列）。
    const validated = PublishApproveSchema.parse(params);
    for (const id of validated.publishRecordIds) {
      if (validated.approved) {
        transitionPublish(id, 'publishing', {trigger: 'manual_approve'});
      } else {
        transitionPublish(id, 'rejected', {trigger: 'manual_reject'});
      }
    }
  });

  createHandler('publish:execute', async (params) => {
    // #125/T5-impl + T7/#130：executePublish 改 async + channel_type 分流。
    // - chaojimeijie 渠道：委托 publisher（pending→publishing，订单创建后等轮询转 published）
    // - legacy 渠道（caller-supplied URL）：transitionPublish('published') 写 4 列 + kickVisibility
    const validated = PublishExecuteSchema.parse(params);
    await executePublish({
      publishRecordId: validated.publishRecordId,
      publishedUrl: validated.publishedUrl,
      externalId: validated.externalId,
      actualPrice: validated.actualPrice,
    });
    return getPublishRecord(validated.publishRecordId);
  });

  createHandler('publish:status', (publishRecordId) => {
    const validated = PublishStatusSchema.parse(publishRecordId);
    return (
      (db.prepare(PUBLISH_RECORD_SELECT_SQL).get(validated) as PublishRecord | undefined) ?? null
    );
  });

  // #154/T1：单 IPC 批量分发（对齐 pipeline:run）。
  // service 层 runPublishBatch 承载核心逻辑：事务 plan + per-record execute +
  // 结构化结果返回。handler 是薄壳，只做 Zod 校验 + 透传。
  createHandler('publish:run', async (params) => {
    const validated = PublishRunSchema.parse(params);
    return runPublishBatch(
      {
        artifactId: validated.artifactId,
        projectId: validated.projectId,
        // 按 kind 重写 channel_type：news（默认）→ 'chaojimeijie'；
        // we-media → 'chaojimeijie-we-media'。publisherRegistry 据此懒注册对应 publisher。
        resources: validated.resources.map((r) => ({
          resourceId: r.resourceId,
          name: r.name,
          channelType: r.kind === 'we-media' ? 'chaojimeijie-we-media' : r.channelType,
          price: r.price,
        })),
      },
      db,
    );
  });

  // 超级媒介：列出可选媒体资源（广场「超级媒介」分区下半区数据源）。
  // 凭据缺失/网络失败时兜底返回空结果，不抛错给前端——前端据空态文案提示。
  // 按 kind 分流：'news'（默认）调 /media/resource；'we-media' 调 /we-media/resource。
  // 两类字段集不同，各自 map 成 ChaojimeijieListResourceItem 联合类型（带 kind 判别）。
  createHandler('chaojimeijie:listResources', async (opts) => {
    const validated = ChaojimeijieListResourcesSchema.parse(opts ?? {});
    const kind = validated?.kind ?? 'news';
    try {
      const client = createChaojimeijieClient();
      if (kind === 'we-media') {
        const data = await client.listWeMediaResources({
          page: validated?.page,
          size: validated?.size,
        });
        return {
          total: data.total,
          items: data.items.map((r) => ({
            kind: 'we-media' as const,
            id: r.id,
            name: r.name,
            price: r.price,
            platform: r.platform ?? null,
            area: r.area ?? null,
            industryCategory: r.industryCategory ?? null,
            fansNumber: r.fansNumber ?? null,
            readNumber: r.readNumber ?? null,
            likeNumber: r.likeNumber ?? null,
            publishDaily: r.publishDaily ?? null,
            isAuthenticated: r.isAuthenticated ?? null,
            isOfficial: r.isOfficial ?? null,
            canVideo: r.canVideo ?? null,
            canTrend: r.canTrend ?? null,
            videoPrice: r.videoPrice ?? null,
            trendPrice: r.trendPrice ?? null,
            publishedRate: r.publishedRate ?? null,
            publishedAvg: r.publishedAvg ?? null,
            canWeekend: r.canWeekend ?? null,
            status: r.status,
            entranceLink: r.entranceLink ?? null,
            caseLink: r.caseLink ?? null,
            remark: r.remark ?? null,
          })),
        };
      }
      // news（默认）
      const data = await client.listResources({
        page: validated?.page,
        size: validated?.size,
      });
      return {
        total: data.total,
        items: data.items.map((r) => ({
          kind: 'news' as const,
          id: r.id,
          name: r.name,
          price: r.price,
          channelType: r.channelType ?? null,
          publishedRate: r.publishedRate ?? null,
          newsSource: r.newsSource ?? null,
          recordSituation: r.recordSituation ?? null,
          status: r.status,
          entranceLink: r.entranceLink ?? null,
          caseLink: r.caseLink ?? null,
          publishSpeed: r.publishSpeed ?? null,
          area: r.area ?? null,
          entranceLevel: r.entranceLevel ?? null,
          comprehensivePortal: r.comprehensivePortal ?? null,
          pcWeight: r.pcWeight ?? null,
          mobileWeight: r.mobileWeight ?? null,
          publishedAvg: r.publishedAvg ?? null,
          canWeekend: r.canWeekend ?? null,
          remark: r.remark ?? null,
        })),
      };
    } catch (err) {
      // 配置缺失（CHAOJIMEIJIE_APPID/SECRET 未设）或远程 API 异常：返回空，
      // 让前端展示 agentPlazaChannelsUnavailable 空态，不阻塞广场渲染。
      // 把真实原因打到终端，便于排查（前端只看到 total=0，区分不出是哪一种）。
      const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      console.error(`[chaojimeijie:listResources kind=${kind}] 返回空列表：`, msg);
      if (msg.includes('CHAOJIMEIJIE_APPID') || msg.includes('CHAOJIMEIJIE_SECRET')) {
        console.error(
          '  → 当前 process.env.CHAOJIMEIJIE_APPID 是否存在：',
          Boolean(process.env.CHAOJIMEIJIE_APPID),
          '（若为 false 说明 .env 没被加载进 main 进程）',
        );
      }
      return {total: 0, items: []};
    }
  });

  // 超级媒介：推荐资源（T4 / #157 审核后推荐区数据源）。
  // 复用 selectResource 的硬筛 + 预排（rankResources），不调 LLM——推荐是列表
  // 曝光场景，避免每次审核页渲染都触发模型调用。读文章标题 + 项目行业作为
  // 硬筛上下文（与 chaojimeijiePublisher.publish 选资源同一数据流）。
  // 凭据缺失/不可用/无候选时兜底返回空数组，前端隐藏推荐区即可。
  createHandler('chaojimeijie:recommendResources', async (params) => {
    const validated = ChaojimeijieRecommendResourcesSchema.parse(params);
    const kind = validated.kind ?? 'news';
    // 自媒体推荐：硬筛维度不同（platform/area/industry/fansNumber），
    // 需独立的 selectWeMediaResource 实现；本轮暂不推荐，返回空让前端隐藏推荐区。
    if (kind === 'we-media') return [];
    try {
      const client = createChaojimeijieClient();
      // 读文章标题（硬筛 ctx.title；软约束，不影响 status/收录/价格 硬规则）
      const artifact = db
        .prepare('SELECT title FROM agent_artifacts WHERE id = ?')
        .get(validated.artifactId) as {title: string | null} | undefined;
      // 读项目行业（软约束；channelTypes 未传故硬筛不限渠道，行业仅作 LLM 参考）
      const brand = db
        .prepare('SELECT industry FROM project_brand_configs WHERE project_id = ?')
        .get(validated.projectId) as {industry: string | null} | undefined;
      const maxPrice = Number(process.env.AUTO_PUBLISH_MAX_PRICE ?? '40');
      const {items} = await client.listResources({page: 1, size: 200});
      const ranked = rankResources(items, {
        title: artifact?.title ?? '',
        industry: brand?.industry ?? undefined,
        maxPrice,
      });
      const limit = validated.limit ?? 5;
      return ranked.slice(0, limit).map((r) => r.id);
    } catch {
      // 配置缺失或远程 API 异常：返回空，让前端隐藏推荐区，不阻塞审核页渲染。
      return [];
    }
  });

  // 可见性
  createHandler('visibility:check', (params) => {
    // #125/T5-impl: 修零调用者 bug——原 handler 只插 4 列占位行（mentioned/cited/
    // answer_text 全 NULL），从不 import runVisibilityCheck。改为两段式：
    // createPendingCheck 立即建 status='checking' 行返回（UI 拿 checkId 轮询），
    // fire-and-forget executeCheck 跑豆包 streaming。手动复检入口。
    const validated = VisibilityCheckSchema.parse(params);
    const publishRecord = db
      .prepare('SELECT project_id, artifact_id, published_url FROM publish_records WHERE id = ?')
      .get(validated.publishRecordId) as
      | {project_id: number; artifact_id: number | null; published_url: string | null}
      | undefined;
    const projectId = publishRecord?.project_id ?? 0;
    const publishedUrl = publishRecord?.published_url ?? '';
    const checkId = createPendingCheck({
      projectId,
      publishRecordId: validated.publishRecordId,
      artifactId: publishRecord?.artifact_id ?? undefined,
      publishedUrl,
      query: validated.query,
    });
    // fire-and-forget：单次检测 90s 超时，同步会冻结 renderer。
    void executeCheck(checkId, {
      projectId,
      publishRecordId: validated.publishRecordId,
      artifactId: publishRecord?.artifact_id ?? undefined,
      publishedUrl,
      query: validated.query,
    }).catch((err) => {
      console.error(
        `[visibility:check] fire-and-forget 失败（checkId=${checkId}）：`,
        err,
      );
    });
    return db
      .prepare('SELECT * FROM visibility_checks WHERE id = ?')
      .get(checkId) as VisibilityCheck;
  });

  // 可见性维度诊断：对一条已完成的 visibility_check 做 4 维 LLM 评分。
  // 读 answer_text + brandConfig.coreKeywords → chat('visibility_check') → 结构化评分。
  // 不写库（诊断是临时解读，每次现算）。报告 skill 通过本 IPC 拿诊断渲染 HTML。
  createHandler('visibility:diagnose', async (params) => {
    const validated = VisibilityDiagnoseSchema.parse(params);
    return diagnoseVisibility(validated.checkId);
  });

  // 反思假设
  createHandler('reflection:list', (filters) => {
    const validated = ReflectionListSchema.parse(filters ?? {});
    let sql = 'SELECT * FROM reflection_hypotheses WHERE 1=1';
    const params: unknown[] = [];
    if (validated.status !== undefined) {
      sql += ' AND status = ?';
      params.push(validated.status);
    }
    if (validated.scope !== undefined) {
      sql += ' AND scope = ?';
      params.push(validated.scope);
    }
    sql += ' ORDER BY created_at DESC';
    return db.prepare(sql).all(...params);
  });

  createHandler('reflection:approve', (id) => {
    const validated = ReflectionIdSchema.parse(id);
    db.prepare(
      "UPDATE reflection_hypotheses SET status = 'active', updated_at = datetime('now') WHERE id = ?",
    ).run(validated);
  });

  createHandler('reflection:reject', (id) => {
    const validated = ReflectionIdSchema.parse(id);
    db.prepare(
      "UPDATE reflection_hypotheses SET status = 'rejected', updated_at = datetime('now') WHERE id = ?",
    ).run(validated);
  });

  createHandler('reflection:archive', (id) => {
    const validated = ReflectionIdSchema.parse(id);
    db.prepare(
      "UPDATE reflection_hypotheses SET status = 'archived', updated_at = datetime('now') WHERE id = ?",
    ).run(validated);
  });

  // 文章生成
  createHandler('article:generate', async (params) => {
    const validated = ArticleGenerateSchema.parse(params);
    return generateArticle({
      projectId: validated.projectId,
      strategy: validated.strategy,
      supportArticleType: validated.supportArticleType as
        | 'enterprise_profile'
        | undefined,
      targetQuestion: validated.targetQuestion,
      title: validated.title,
      adoptedSources: validated.adoptedSources as SourceRecommendation[] | undefined,
    });
  });

  createHandler('article:list', (projectId) => {
    const validated = ArticleIdSchema.parse(projectId);
    return listArticlesByProject(validated);
  });

  createHandler('article:get', (artifactId) => {
    const validated = ArticleIdSchema.parse(artifactId);
    const artifact = getArtifactById(validated);
    const meta = getArticleMetaByArtifactId(validated);
    if (!artifact || !meta) {
      throw new Error(`Article ${validated} not found`);
    }
    return {
      artifact,
      meta,
      claims: getClaimsWithSources(validated),
      reviews: getReviewsByArtifactId(validated),
    };
  });

  createHandler('article:claimReview', async (artifactId) => {
    const validated = ArticleIdSchema.parse(artifactId);
    return reviewClaims(validated);
  });

  createHandler('article:geoReview', async (artifactId) => {
    const validated = ArticleIdSchema.parse(artifactId);
    return reviewGeo(validated);
  });

  createHandler('article:updateContent', (artifactId, content) => {
    const validated = ArticleUpdateContentSchema.parse({artifactId, content});
    updateArticleContent(validated.artifactId, validated.content);
  });

  // Phase 7：问题池、信源发现、标题生成、排行榜文章
  createHandler('question:generate', async (projectId) => {
    const validated = QuestionGenerateSchema.parse(projectId);
    return generateQuestions(validated);
  });

  createHandler('question:list', (projectId) => {
    const validated = QuestionListSchema.parse(projectId);
    return listQuestions(validated);
  });

  createHandler('question:select', (id) => {
    const validated = QuestionSelectSchema.parse(id);
    selectQuestion(validated);
  });

  createHandler('question:reject', (id) => {
    const validated = QuestionRejectSchema.parse(id);
    rejectQuestion(validated);
  });

  createHandler('source:discover', async (projectId, targetQuestion) => {
    const validated = SourceDiscoverSchema.parse({projectId, targetQuestion});
    return discoverSources(validated.projectId, validated.targetQuestion);
  });

  createHandler('source:adopt', (projectId, targetQuestion, source) => {
    const validated = SourceAdoptSchema.parse({projectId, targetQuestion, source});
    upsertSourceDecision(validated.projectId, validated.targetQuestion, validated.source as SourceRecommendation, 'adopted');
  });

  createHandler('source:skip', (projectId, targetQuestion, source) => {
    const validated = SourceSkipSchema.parse({projectId, targetQuestion, source});
    upsertSourceDecision(validated.projectId, validated.targetQuestion, validated.source as SourceRecommendation, 'skipped');
  });

  createHandler('source:listDecisions', (projectId, targetQuestion) => {
    const validated = SourceListDecisionsSchema.parse({projectId, targetQuestion});
    return listSourceDecisions(validated.projectId, validated.targetQuestion);
  });

  createHandler('source:clearDecisions', (projectId, targetQuestion) => {
    const validated = SourceClearDecisionsSchema.parse({projectId, targetQuestion});
    clearSourceDecisions(validated.projectId, validated.targetQuestion);
  });

  createHandler('source:removeDecision', (projectId, targetQuestion, url) => {
    const validated = SourceRemoveDecisionSchema.parse({projectId, targetQuestion, url});
    removeSourceDecision(validated.projectId, validated.targetQuestion, validated.url);
  });

  createHandler('title:generate', async (projectId, targetQuestion) => {
    const validated = TitleGenerateSchema.parse({projectId, targetQuestion});
    const project = getProject(validated.projectId);
    if (!project) throw new Error(`Project ${validated.projectId} not found`);
    // #64: title IPC 迁移到 md-driven 框架。title-generation 无工具，
    // runMdDrivenSkill 单次生成即正确。返回 {ok:true, data:{titles:[...]}}，
    // 这里映射 data.titles → TitleCandidate[]（两者结构一致），保持 IPC 返回契约不变。
    const result = await runMdDrivenSkill('title-generation', {
      projectId: validated.projectId,
      taskArgs: {
        projectName: project.name,
        targetQuestion: validated.targetQuestion,
      },
      userMessage: validated.targetQuestion,
    });
    if (result.ok !== true) {
      throw new Error(`标题生成失败：${result.errors.join('; ')}`);
    }
    const data = result.data as {titles: Array<{titleText: string; score: number; intent: string; notes?: string}>};
    return data.titles as TitleCandidate[];
  });

  createHandler('article:generateRanking', async (params) => {
    const validated = ArticleGenerateRankingSchema.parse(params);
    return generateRankingArticleEntry({
      projectId: validated.projectId,
      competitors: validated.competitors,
      targetQuestion: validated.targetQuestion,
    });
  });

  // GEOFlow 收敛入口（Phase C）：统一确定性 pipeline。
  // 聊天框（轻意图分类命中）+ Dashboard 按钮都走这里。老 article:generate /
  // article:generateRanking 保留不删，标 @deprecated。
  createHandler('pipeline:run', async (params) => {
    const validated = PipelineRunSchema.parse(params);
    return executeArticlePipeline({
      projectId: validated.projectId,
      articleType: validated.articleType,
      targetQuestion: validated.targetQuestion,
      title: validated.title,
      competitors: validated.competitors,
      eventSummary: validated.eventSummary,
      adoptedSources: validated.adoptedSources as SourceRecommendation[] | undefined,
      taskId: validated.taskId,
    });
  });

  // GEOFlow 端到端 7 阶段状态聚合（内容生产工作台 Stepper 展示真实 pipeline 进度）。
  // 前端直接传单 number（projectId），schema 是 z.number()。
  createHandler('geoflow:stageStatus', (projectId) => {
    const validated = GeoflowStageStatusSchema.parse(projectId);
    return getStageStatuses(validated);
  });

  // 窗口
  createHandler('window:minimize', () => {
    mainWindow?.minimize();
  });

  createHandler('window:maximize', () => {
    if (mainWindow?.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow?.maximize();
    }
  });

  createHandler('window:unmaximize', () => {
    mainWindow?.unmaximize();
  });

  createHandler('window:close', () => {
    mainWindow?.close();
  });

  createHandler('window:isMaximized', () => {
    return mainWindow?.isMaximized() ?? false;
  });

  createHandler('window:platform', () => {
    return process.platform;
  });

  // 用户设置（#37 登录信息进设置）
  createHandler('settings:get', () => {
    return getUserSettings();
  });

  createHandler('settings:set', (patch) => {
    const validated = SettingsUpdateSchema.parse(patch);
    return updateUserSettings(validated);
  });

  // #131/T3b: 项目级品牌配置
  createHandler('brandConfig:get', (projectId) => {
    return getBrandConfig(projectId);
  });

  createHandler('brandConfig:update', (projectId, patch) => {
    const validated = BrandConfigUpdateSchema.parse(patch);
    return updateBrandConfig(projectId, validated);
  });
}

/**
 * #77 启动时扫描未完成任务中的 pending interrupt。
 *
 * 遍历 status IN ('running', 'waiting_user_input', 'waiting_approval') 的
 * agent_tasks，通过 thread_id 检查 checkpoints 表中是否存在 __interrupt__ 通道，
 * 若有则通过 IPC 事件推送给 Renderer 以提示用户恢复。
 */
export function scanPendingInterrupts(db: ReturnType<typeof getDb>, win: BrowserWindow | null) {
  if (!win) return;

  // #124/T4: 本函数只做"发现 + 推送 event"，不做 recovery——recovery 归 reaper.ts。
  // reaper scheduler 启动时也会扫一遍 stuck task（含 pending interrupt 的），
  // 那是 stuck 回收路径；本函数是 HITL 中断恢复的 UI 提示路径。两者正交。
  try {
    const tasks = db
      .prepare(
        `SELECT id, user_goal, status, interrupt_data_json
         FROM agent_tasks
         WHERE status IN ('running', 'waiting_user_input')
         ORDER BY created_at DESC`,
      )
      .all() as Array<{
      id: number;
      user_goal: string;
      status: string;
      interrupt_data_json: string | null;
    }>;

    for (const task of tasks) {
      // #124/T4 P0 修复：threadId 必须与 geoAgentDeepAgentRuntime.ts:162 的实际写入
      // 格式 `task-${taskId}` 对齐。原代码用 `task-${user_goal.slice(0,20)...}` 拼接，
      // 与 runtime 永不匹配，启动扫描事实失效。
      const threadId = `task-${task.id}`;
      if (hasPendingInterrupt(threadId)) {
        console.log(
          `[handlers] scanPendingInterrupts: task ${task.id} has pending interrupt (thread: ${threadId})`,
        );
        win.webContents.send('agentTask:interrupt-pending', {
          taskId: task.id,
          status: task.status,
          interruptData: task.interrupt_data_json
            ? JSON.parse(task.interrupt_data_json)
            : null,
        });
      }
    }
  } catch (err) {
    console.error('[handlers] scanPendingInterrupts error:', err);
  }
}
