# agent/ — Agent Task Runtime + Recovery/Reaper

Agent-first task runtime 的核心服务。CEO DeepAgent + SubAgents + HITL 中断恢复 +
recovery/retry/reaper 三层兜底。

## 模块

### 运行时核心

- **`geoAgentDeepAgentRuntime.ts`** — CEO DeepAgent 入口（DeepAgents + LangGraph）。
  stream 循环 + LangGraph interrupt 捕获 + agent_tasks 状态写点。
- **`checkpointer.ts`** — SqliteSaver 单例 + `hasPendingInterrupt(threadId)` 读 seam。
  threadId 格式：`task-${taskId}`（HITL 中断恢复用）。
- **`pendingTasksContext.ts`** — 只读扫项目的未完成 task，注入 CEO context（不自动恢复）。
- **`contentAgent.ts` / `factAgent.ts` / `knowledgeAgent.ts` / `reviewAgent.ts`** —
  DeepAgents SubAgent specs，CEO 通过 task 工具派发。
- **`contextManager.ts`** — 对话上下文装配 + memory preamble + 摘要触发。
- **`skillRegistry.ts` / `skillLlm.ts`** — skill 加载 + LLM 调用共享。
- **`ceoTools.ts`** — CEO 直接工具集（8 个只读查询/CRUD 工具，#165/T4 起不再含 intent_router）。

### #124/T4 Recovery/Retry/Reaper 三层分工

```
┌─────────────────────────────────────────────────────────────────┐
│  Layer 1: LangGraph RetryPolicy（node 级瞬时错误）              │
│    LLM 429 / 超时 / 工具瞬时失败 → 3 次指数退避（500ms × 2）    │
│    配置点：createDeepAgent 的 node defaults 或 graph 级         │
│    （本票只铺 read seam，配置拆 follow-up）                     │
├─────────────────────────────────────────────────────────────────┤
│  Layer 2: LangGraph Checkpointer（task 级崩溃恢复）             │
│    threadId = task-${taskId}，SqliteSaver 持久化 thread state    │
│    resume via Command({resume: value})                          │
│    （本票只铺 read seam，恢复逻辑拆 follow-up）                 │
├─────────────────────────────────────────────────────────────────┤
│  Layer 3: 自建 reaper（兜底 stuck 检测 + 按 origin 分流回收）  │
│    ├─ taskStateManager.ts — transitionTask 状态机入口           │
│    ├─ heartbeat.ts — setInterval 定期 touch last_heartbeat_at  │
│    ├─ reaper.ts — scanStuckTasks + reapTask + runReaperPass    │
│    └─ reaperScheduler.ts — 启动时 + 每 60s 调 runReaperPass    │
└─────────────────────────────────────────────────────────────────┘
```

#### `taskStateManager.ts`

agent_tasks 状态机统一入口（参照 `article/articleWorkflowService.transitionArticle`）。
- **`transitionTask(taskId, target, opts)`** — 事务内校验转换图 + UPDATE
- **`safeTransitionTask(...)`** — 吞错版本（失败分支用）
- **`markTaskFailed(taskId, reason, trigger)`** — failed 终态便捷方法
- **`touchHeartbeat(taskId)`** — 单点 UPDATE last_heartbeat_at
- **`getRetryBudget` / `incrementAttemptCount`** — 重试预算读写

转换图（6 个活跃流转态 + 2 个带外态 created/cancelled）：
```
running → waiting_user_input / paused / retrying / failed / completed
waiting_user_input → running / failed
paused → running / failed
retrying → running / failed
completed（终态）/ failed（终态）：无出边
```

#### `heartbeat.ts`

setInterval 定期 touch last_heartbeat_at。
- **`startHeartbeat(taskId, opts)`** — 启动 interval，返回 stop 函数
- **`runWithHeartbeat(taskId, fn, opts)`** — 包裹模式，finally 强制清 interval

接入点：`runDeepAgentTask`（stream 循环）+ `executeArticlePipeline`（step 4+）。
默认 30s touch，reaper 阈值 5min 远大于此。

#### `reaper.ts`

兜底扫描 + 回收。三层里最关键的"兜底"层。
- **`scanStuckTasks(opts)`** — 扫 stuck task（heartbeat < cutoff 或 NULL fallback updated_at）
- **`reapTask(taskId, opts)`** — 按 origin 分流回收（核心动作，见下）
- **`runReaperPass(opts)`** — 单次 pass：扫 + 回收 + 汇总（单 task 失败不阻断）
- **`rebuildPipelineInput(taskId, db)`** — 从 article_artifacts_meta 重建 pipeline input
- **`redispatchIpcTask(input)`** — fire-and-forget 重派 executeArticlePipeline（reaper + retry IPC 共享）

**回收动作（按 origin 区分）：**
- `origin='ipc'` + 预算未耗尽 → 标 retrying + 终态旧 artifact + incrementAttemptCount + 重派
- `origin='ipc'` + 预算耗尽 → 标 failed + 终态旧 artifact
- `origin='agent' / 'resumed'` → 直接标 failed（非确定性，不自动重派；靠 pendingTasksContext 给 CEO 上下文 + retry IPC 手动）
- input 不可重建（meta 缺字段）→ 降级 failed（不冒险重派）

#### `reaperScheduler.ts`

- **`startReaperScheduler(opts)`** — 启动时立刻跑一次（崩溃恢复）+ 每 60s 兜底
- 在 `main.ts` 的 `app.whenReady()` 内启动；`before-quit` 清 interval

## 与 riskGate 的关系

**正交**。`riskGate.check()` 是 pass-or-kill（clean→pass、warning+override→pass、blocked→throw），
不碰 agent_tasks、不设任何 task 暂停态。reaper 不会因 risk 触发动作——
risk 触发的 failed 是"业务拒绝"不是"卡死"，不在 reaper 范围。

## 设计权威

- T1 文章状态机：[ADR-0001](../../../docs/adr/) + #121
- T2 双路径收敛：[ADR-0001](../../../docs/adr/) + #122
- T4 recovery/retry/reaper：#124（grilling resolution）
