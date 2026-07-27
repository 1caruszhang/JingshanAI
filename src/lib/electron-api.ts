import type {IpcChannels} from '../../electron/ipc/channels.ts';
import type {CeoEvent, InterruptDecisionV2} from '../types/domain.ts';

/**
 * #127 part 2: dev:web (browser-only, no Electron main process) does not inject
 * `window.electron`, so every IPC call would throw an uncaught TypeError and
 * break the renderer. All IPC is funneled through `api` below, so we guard here
 * once: when the bridge is missing, reject with a clear Error instead of
 * throwing synchronously. Callers (e.g. useDashboardData) already wrap IPC in
 * try/catch and degrade to empty state, so this is the only safety net needed.
 *
 * Production behavior (real Electron, where `window.electron` exists) is
 * unchanged — the call is forwarded verbatim with identical channel names,
 * args, and return shapes.
 */
const ELECTRON_BRIDGE_MISSING =
  'electron bridge unavailable (dev:web mode): window.electron is undefined';

export const api = {
  invoke: <T extends keyof IpcChannels>(
    channel: T,
    ...args: Parameters<IpcChannels[T]>
  ): Promise<ReturnType<IpcChannels[T]>> => {
    if (typeof window === 'undefined' || !window.electron) {
      // Reject (not throw) so callers awaiting the IPC land in their catch
      // block instead of the renderer crashing with an uncaught error.
      return Promise.reject(new Error(ELECTRON_BRIDGE_MISSING));
    }
    return window.electron.invoke(channel, ...args);
  },

  on: (channel: string, callback: (...args: unknown[]) => void) => {
    if (typeof window === 'undefined' || !window.electron) {
      // No-op + return a no-op cleanup. Subscriptions are setup-time side
      // effects; rejecting here would crash callers that wire listeners
      // unconditionally at mount. The cleanup contract (return a function)
      // is preserved.
      return () => {};
    }
    return window.electron.on(channel, callback);
  },
};

export const dbApi = {
  query: (sql: string, params?: unknown[]) => api.invoke('db:query', sql, params),
  exec: (sql: string, params?: unknown[]) => api.invoke('db:exec', sql, params),
  migrate: () => api.invoke('db:migrate'),
  vectorSearch: (table: string, queryVector: number[], limit = 10) =>
    api.invoke('db:vectorSearch', {table, queryVector, limit}),
};

export const dialogApi = {
  openFile: (options?: Parameters<IpcChannels['dialog:openFile']>[0]) =>
    api.invoke('dialog:openFile', options),
};

export const appApi = {
  getPath: (name: Parameters<IpcChannels['app:getPath']>[0]) =>
    api.invoke('app:getPath', name),
};

export const kbApi = {
  ingestText: (projectId: number, title: string, content: string) =>
    api.invoke('kb:ingestText', {projectId, title, content}),
  ingestFile: (projectId: number, title: string, filePath: string) =>
    api.invoke('kb:ingestFile', {projectId, title, filePath}),
  indexEntry: (entryId: number) => api.invoke('kb:indexEntry', {entryId}),
  search: (projectId: number, query: string, limit?: number) =>
    api.invoke('kb:search', {projectId, query, limit}),
  facts: (projectId: number) => api.invoke('kb:facts', projectId),
  factsUpdate: (id: number, status: Parameters<IpcChannels['kb:factsUpdate']>[1]) =>
    api.invoke('kb:factsUpdate', id, status),
};

export const factApi = {
  extract: (params: Parameters<IpcChannels['fact:extract']>[0]) =>
    api.invoke('fact:extract', params),
  list: (params: Parameters<IpcChannels['fact:list']>[0]) =>
    api.invoke('fact:list', params),
  listPending: (params: Parameters<IpcChannels['fact:listPending']>[0]) =>
    api.invoke('fact:listPending', params),
  confirm: (params: Parameters<IpcChannels['fact:confirm']>[0]) =>
    api.invoke('fact:confirm', params),
  reject: (params: Parameters<IpcChannels['fact:reject']>[0]) =>
    api.invoke('fact:reject', params),
  modifyAndConfirm: (params: Parameters<IpcChannels['fact:modifyAndConfirm']>[0]) =>
    api.invoke('fact:modifyAndConfirm', params),
  missingFields: (projectId: number) => api.invoke('fact:missingFields', projectId),
  parseReviewIntent: (params: Parameters<IpcChannels['fact:parseReviewIntent']>[0]) =>
    api.invoke('fact:parseReviewIntent', params),
};

export const ragApi = {
  ask: (projectId: number, query: string, limit?: number) =>
    api.invoke('rag:ask', {projectId, query, limit}),
};

export const projectApi = {
  create: (data: Parameters<IpcChannels['project:create']>[0]) => api.invoke('project:create', data),
  list: () => api.invoke('project:list'),
  get: (id: number) => api.invoke('project:get', id),
  update: (id: number, data: Parameters<IpcChannels['project:update']>[1]) =>
    api.invoke('project:update', id, data),
  delete: (id: number) => api.invoke('project:delete', id),
  artifactCount: (id: number) => api.invoke('project:artifactCount', id),
};

export const assistantApi = {
  streamStart: (params: Parameters<IpcChannels['assistant:streamStart']>[0]) =>
    api.invoke('assistant:streamStart', params),
  streamCancel: (requestId: string) =>
    api.invoke('assistant:streamCancel', requestId),
  history: (sessionId: number, limit?: number) =>
    api.invoke('assistant:history', sessionId, limit),
  queueList: (runId: number) => api.invoke('assistant:queueList', runId),
  queueUpdate: (
    itemId: number,
    status: string,
    metadata?: Record<string, unknown>,
  ) => api.invoke('assistant:queueUpdate', itemId, status, metadata),
};

export const toolApprovalApi = {
  respond: (approvalId: number, approved: boolean, note?: string) =>
    api.invoke('toolApproval:respond', approvalId, approved, note),
  listPending: () => api.invoke('toolApproval:listPending'),
};

export const agentTaskApi = {
  create: (params: Parameters<IpcChannels['agentTask:create']>[0]) =>
    api.invoke('agentTask:create', params),
  run: (params: Parameters<IpcChannels['agentTask:run']>[0]) =>
    api.invoke('agentTask:run', params),
  get: (id: number) => api.invoke('agentTask:get', id),
  list: (filters?: Parameters<IpcChannels['agentTask:list']>[0]) => api.invoke('agentTask:list', filters),
  resume: (id: number, resumeValue?: unknown) => api.invoke('agentTask:resume', id, resumeValue),
  /**
   * #79/#182: Respond to a HITL interrupt with langchain-native decisions
   * (InterruptDecisionV2: {type, note?, editedArgs?}). See T3 §1.3.
   */
  respondInterrupt: (taskId: number, decisions: InterruptDecisionV2[]) =>
    api.invoke('agentTask:respondInterrupt', taskId, decisions),
  pause: (id: number) => api.invoke('agentTask:pause', id),
  cancel: (id: number) => api.invoke('agentTask:cancel', id),
  retry: (id: number) => api.invoke('agentTask:retry', id),
  timeline: (id: number) => api.invoke('agentTask:timeline', id),
  artifacts: (id: number) => api.invoke('agentTask:artifacts', id),
  /**
   * #77: 监听主进程推送的 pending interrupt 事件。
   *
   * callback 接收 { taskId, status, interruptData }。
   * 返回取消监听的 cleanup 函数。
   *
   * @deprecated #81: 使用 onEvent 替代，监听 type === 'interrupted' 事件。
   */
  onInterruptPending: (
    callback: (data: {taskId: number; status: string; interruptData: unknown}) => void,
  ) => api.on('agentTask:interrupt-pending', callback as (...args: unknown[]) => void),

  /**
   * #81: 监听 CEO 事件流（替代 SQLite 轮询 + agentTask:interrupt-pending）。
   *
   * callback 接收 CeoEvent 对象，包含 taskId、type、timestamp、data。
   * 事件类型：plan_created | subagent_dispatched | subagent_step |
   *          subagent_completed | aggregating | completed | interrupted | error
   * 返回取消监听的 cleanup 函数。
   */
  onEvent: (
    callback: (event: CeoEvent) => void,
  ) => api.on('agentTask:event', callback as (...args: unknown[]) => void),
};

export const draftApi = {
  list: (projectId: number) => api.invoke('draft:list', projectId),
  get: (id: number) => api.invoke('draft:get', id),
  update: (id: number, content: string) => api.invoke('draft:update', id, content),
  review: (id: number, approved: boolean, note?: string) =>
    api.invoke('draft:review', id, approved, note),
};

export const publishApi = {
  plan: (params: Parameters<IpcChannels['publish:plan']>[0]) =>
    api.invoke('publish:plan', params),
  approve: (params: Parameters<IpcChannels['publish:approve']>[0]) =>
    api.invoke('publish:approve', params),
  execute: (params: Parameters<IpcChannels['publish:execute']>[0]) =>
    api.invoke('publish:execute', params),
  status: (publishRecordId: number) =>
    api.invoke('publish:status', publishRecordId),
  // #154/T1：单 IPC 批量分发（事务 plan + per-record execute + 结构化结果）
  run: (params: Parameters<IpcChannels['publish:run']>[0]) =>
    api.invoke('publish:run', params),
};

export const chaojimeijieApi = {
  listResources: (opts?: Parameters<IpcChannels['chaojimeijie:listResources']>[0]) =>
    api.invoke('chaojimeijie:listResources', opts),
  // #157/T4：审核后推荐区数据源（服务端硬筛 + 预排，返回推荐资源 id 列表）
  recommendResources: (params: Parameters<IpcChannels['chaojimeijie:recommendResources']>[0]) =>
    api.invoke('chaojimeijie:recommendResources', params),
};

export const visibilityApi = {
  check: (params: Parameters<IpcChannels['visibility:check']>[0]) =>
    api.invoke('visibility:check', params),
  diagnose: (params: Parameters<IpcChannels['visibility:diagnose']>[0]) =>
    api.invoke('visibility:diagnose', params),
};

export const reflectionApi = {
  list: (filters?: Parameters<IpcChannels['reflection:list']>[0]) =>
    api.invoke('reflection:list', filters),
  approve: (id: number) => api.invoke('reflection:approve', id),
  reject: (id: number) => api.invoke('reflection:reject', id),
  archive: (id: number) => api.invoke('reflection:archive', id),
};

export const articleApi = {
  /** @deprecated Phase C：改用 pipelineApi.run。保留待 Phase D 清理。 */
  generate: (params: Parameters<IpcChannels['article:generate']>[0]) =>
    api.invoke('article:generate', params),
  /** @deprecated Phase C：改用 pipelineApi.run。保留待 Phase D 清理。 */
  generateRanking: (params: Parameters<IpcChannels['article:generateRanking']>[0]) =>
    api.invoke('article:generateRanking', params),
  list: (projectId: number) => api.invoke('article:list', projectId),
  get: (artifactId: number) => api.invoke('article:get', artifactId),
  claimReview: (artifactId: number) => api.invoke('article:claimReview', artifactId),
  geoReview: (artifactId: number) => api.invoke('article:geoReview', artifactId),
  updateContent: (artifactId: number, content: string) => api.invoke('article:updateContent', artifactId, content),
};

/**
 * GEOFlow 收敛入口（Phase C）：统一确定性 pipeline。
 * 命中文章意图的聊天框消息 + Dashboard 生成按钮都走这里。
 */
export const pipelineApi = {
  run: (params: Parameters<IpcChannels['pipeline:run']>[0]) =>
    api.invoke('pipeline:run', params),
};

/**
 * GEOFlow 端到端 7 阶段状态聚合（内容生产工作台 Stepper 展示真实 pipeline 进度）。
 * 单一入口返回 7 段聚合状态，前端用条件轮询刷新。
 */
export const geoflowApi = {
  stageStatus: (projectId: number) =>
    api.invoke('geoflow:stageStatus', projectId),
};

export const questionApi = {
  generate: (projectId: number) => api.invoke('question:generate', projectId),
  list: (projectId: number) => api.invoke('question:list', projectId),
  select: (id: number) => api.invoke('question:select', id),
  reject: (id: number) => api.invoke('question:reject', id),
};

export const sourceApi = {
  discover: (projectId: number, targetQuestion: string) =>
    api.invoke('source:discover', projectId, targetQuestion),
  adopt: (
    projectId: number,
    targetQuestion: string,
    source: Parameters<IpcChannels['source:adopt']>[2],
  ) => api.invoke('source:adopt', projectId, targetQuestion, source),
  skip: (
    projectId: number,
    targetQuestion: string,
    source: Parameters<IpcChannels['source:skip']>[2],
  ) => api.invoke('source:skip', projectId, targetQuestion, source),
  listDecisions: (projectId: number, targetQuestion: string) =>
    api.invoke('source:listDecisions', projectId, targetQuestion),
  clearDecisions: (projectId: number, targetQuestion: string) =>
    api.invoke('source:clearDecisions', projectId, targetQuestion),
  removeDecision: (projectId: number, targetQuestion: string, url: string) =>
    api.invoke('source:removeDecision', projectId, targetQuestion, url),
};

export const titleApi = {
  generate: (projectId: number, targetQuestion: string) =>
    api.invoke('title:generate', projectId, targetQuestion),
};

export const settingsApi = {
  get: () => api.invoke('settings:get'),
  set: (patch: Parameters<IpcChannels['settings:set']>[0]) => api.invoke('settings:set', patch),
};

export const brandConfigApi = {
  get: (projectId: number) => api.invoke('brandConfig:get', projectId),
  update: (projectId: number, patch: Parameters<IpcChannels['brandConfig:update']>[1]) =>
    api.invoke('brandConfig:update', projectId, patch),
};
