import {getDb} from '../db/connection.ts';
import {streamResponse} from './models/doubao/doubaoResponsesClient.ts';
import {modelRouter} from './models/modelRouter.ts';
import type {DoubaoProviderStreamEvent} from './models/doubao/types.ts';
import {
  buildDoubaoAppTool,
  getDoubaoAssistantBetaHeader,
  getDoubaoAssistantRoleDescription,
  type DoubaoAppFeature,
} from './models/doubao/doubaoAppTool.ts';

export type VisibilityCheckOptions = {
  projectId: number;
  publishRecordId?: number;
  artifactId?: number;
  publishedUrl: string;
  query?: string;
  deep?: boolean;
};

export type VisibilityCheckResult = {
  visibilityCheckId: number;
  mentioned: boolean;
  cited: boolean;
  answerText: string;
  citationUrls: string[];
};

function getVisibilityFeature(deep?: boolean): DoubaoAppFeature {
  if (deep) {
    const mode = process.env.DOUBAO_VISIBILITY_DEEP_MODE;
    if (mode === 'ai_search' || mode === 'reasoning_search') return mode;
    return 'reasoning_search';
  }
  const mode = process.env.DOUBAO_VISIBILITY_MODE;
  if (mode === 'ai_search' || mode === 'reasoning_search') return mode;
  return 'ai_search';
}

function buildVisibilityQuery(publishedUrl: string, query?: string): string {
  if (query) return query;
  return `请联网搜索并判断以下文章是否被检索、提及或引用：${publishedUrl}`;
}

function extractCitationUrls(raw: unknown): string[] {
  if (typeof raw !== 'object' || raw == null) return [];
  const r = raw as Record<string, unknown>;
  const urls: string[] = [];

  const pushUrl = (value: unknown) => {
    if (typeof value === 'string' && value.startsWith('http')) {
      urls.push(value);
    }
  };

  const scan = (value: unknown) => {
    if (typeof value === 'string') {
      pushUrl(value);
    } else if (Array.isArray(value)) {
      value.forEach(scan);
    } else if (typeof value === 'object' && value != null) {
      Object.values(value).forEach(scan);
    }
  };

  const citations = r.citations ?? r.citation ?? r.search_results ?? r.results;
  if (citations) scan(citations);

  // 有些事件会把结果放在 result 字段
  if (r.result) scan(r.result);

  return [...new Set(urls)];
}

function buildInputMessage(query: string) {
  return {
    type: 'message' as const,
    role: 'user' as const,
    content: [{type: 'input_text' as const, text: query}],
  };
}

/**
 * #125/T5-impl: 流式调用豆包 + 累积结果（两段式的"做 work"部分）。
 *
 * 从原 runVisibilityCheck 抽出来的纯流式逻辑，不改语义。两段式里 executeCheck
 * 调它拿到结果再 UPDATE；兼容签名 runVisibilityCheck 调它后 INSERT。
 */
async function streamAndCompute(options: VisibilityCheckOptions): Promise<{
  feature: DoubaoAppFeature;
  query: string;
  providerResponseId: string;
  answerText: string;
  searchSummary: string;
  uniqueUrls: string[];
  rawEvents: unknown[];
  mentioned: boolean;
  cited: boolean;
  confidence: number;
}> {
  const route = modelRouter('visibility_check');
  const feature = options.deep
    ? getVisibilityFeature(true)
    : (route.doubaoAppFeature ?? getVisibilityFeature(false));
  const roleDescription = getDoubaoAssistantRoleDescription();
  const tool = buildDoubaoAppTool(feature, roleDescription);
  const query = buildVisibilityQuery(options.publishedUrl, options.query);

  const stream = streamResponse({
    model: route.model,
    input: [buildInputMessage(query)],
    stream: true,
    tools: [tool],
    extraHeaders: getDoubaoAssistantBetaHeader(),
  });

  let providerResponseId = '';
  let answerText = '';
  let searchSummary = '';
  const citationUrls: string[] = [];
  const rawEvents: unknown[] = [];

  for await (const event of stream) {
    rawEvents.push(event.rawEvent);
    if (event.responseId) {
      providerResponseId = event.responseId;
    }

    switch (event.providerEventType) {
      case 'response_doubao_app_call_output_text_delta':
        answerText += event.deltaText ?? '';
        break;
      case 'response_doubao_app_call_output_text_done':
        if (!answerText && typeof event.rawEvent === 'object' && event.rawEvent != null) {
          const text = (event.rawEvent as Record<string, unknown>).text;
          if (typeof text === 'string') answerText = text;
        }
        break;
      case 'response_doubao_app_call_search_completed':
      case 'response_doubao_app_call_reasoning_search_completed': {
        const urls = extractCitationUrls(event.rawEvent);
        citationUrls.push(...urls);
        const summary = extractSearchSummary(event.rawEvent);
        if (summary) searchSummary = summary;
        break;
      }
    }
  }

  const uniqueUrls = [...new Set(citationUrls)];
  const mentioned = uniqueUrls.length > 0 || answerText.length > 0;
  const cited = uniqueUrls.length > 0;
  const confidence = cited ? 1.0 : mentioned ? 0.6 : 0.0;

  return {
    feature,
    query,
    providerResponseId,
    answerText,
    searchSummary,
    uniqueUrls,
    rawEvents,
    mentioned,
    cited,
    confidence,
  };
}

/**
 * #125/T5-impl 两段式 step 1：创建 pending 检测行（status='checking'）。
 *
 * UI / published 转换触发后立即建行拿到 checkId，UI 可轮询 status 列观察进度。
 * 返回 checkId 供 {@link executeCheck} 续跑。
 *
 * @param opts 检测参数（projectId / publishRecordId / publishedUrl 等）
 * @param db 可选 db 注入（测试 seam；默认 getDb()）
 */
export function createPendingCheck(
  opts: VisibilityCheckOptions,
  db: ReturnType<typeof getDb> = getDb(),
): number {
  const query = buildVisibilityQuery(opts.publishedUrl, opts.query);
  const result = db
    .prepare(
      `INSERT INTO visibility_checks (
        project_id, artifact_id, publish_record_id, target_engine,
        check_provider, check_api_mode, check_tool_type, check_feature, check_method,
        published_url, query, status, checked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'checking', datetime('now'))`,
    )
    .run(
      opts.projectId,
      opts.artifactId ?? null,
      opts.publishRecordId ?? null,
      'doubao',
      'doubao',
      'responses',
      'doubao_app',
      getVisibilityFeature(opts.deep),
      `doubao_app_${getVisibilityFeature(opts.deep)}`,
      opts.publishedUrl,
      query,
    );
  return Number(result.lastInsertRowid);
}

/**
 * #125/T5-impl 两段式 step 2：执行检测并 UPDATE 结果。
 *
 * 流式调豆包 → UPDATE 全列 + status='done'；catch → UPDATE status='failed'。
 * 失败行 status='failed' 可手动复检（visibility:check IPC 再触发）。
 *
 * fire-and-forget 模式（参照 reaper.redispatchIpcTask）：调用方不 await，
 * published 转换不因 visibility 失败回滚（published 是 DB 真相，visibility 是观测）。
 *
 * @param checkId createPendingCheck 返回的行 ID
 * @param opts 检测参数（需与 createPendingCheck 一致以正确写入列）
 * @param db 可选 db 注入（测试 seam）
 */
export async function executeCheck(
  checkId: number,
  opts: VisibilityCheckOptions,
  db: ReturnType<typeof getDb> = getDb(),
): Promise<VisibilityCheckResult> {
  let computed: Awaited<ReturnType<typeof streamAndCompute>>;
  try {
    computed = await streamAndCompute(opts);
  } catch (err) {
    // 失败：UPDATE status='failed'，不抛（fire-and-forget 友好）
    try {
      db.prepare(
        `UPDATE visibility_checks SET status = 'failed', raw_response_json = ? WHERE id = ?`,
      ).run(JSON.stringify({error: err instanceof Error ? err.message : String(err)}), checkId);
    } catch (updateErr) {
      console.warn(
        `[executeCheck] checkId ${checkId} 标记 failed 失败：`,
        (updateErr as Error).message,
      );
    }
    throw err;
  }

  const update = db.prepare(
    `UPDATE visibility_checks SET
      provider_response_id = ?, mentioned = ?, cited = ?,
      citation_urls_json = ?, answer_text = ?, search_summary = ?,
      matched_snippets_json = ?, confidence = ?, raw_response_json = ?,
      status = 'done', checked_at = datetime('now')
     WHERE id = ?`,
  );
  update.run(
    computed.providerResponseId,
    computed.mentioned ? 1 : 0,
    computed.cited ? 1 : 0,
    JSON.stringify(computed.uniqueUrls),
    computed.answerText,
    computed.searchSummary || computed.answerText,
    JSON.stringify(computed.uniqueUrls),
    computed.confidence,
    JSON.stringify(computed.rawEvents),
    checkId,
  );

  return {
    visibilityCheckId: checkId,
    mentioned: computed.mentioned,
    cited: computed.cited,
    answerText: computed.answerText,
    citationUrls: computed.uniqueUrls,
  };
}

/**
 * 兼容签名（#125/T5-impl 保留）：原子 createPending + await execute + 返回结果。
 *
 * 内部调两段式；向后兼容现有 dead-code 调用方（fire-and-forget 之外的场景）。
 * 新调用方应优先用 createPendingCheck + fire-and-forget executeCheck 的组合
 * （published 转换内触发，不阻塞 IPC）。
 */
export async function runVisibilityCheck(
  options: VisibilityCheckOptions,
): Promise<VisibilityCheckResult> {
  const checkId = createPendingCheck(options);
  return executeCheck(checkId, options);
}

function extractSearchSummary(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw == null) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.summary === 'string') return r.summary;
  if (typeof r.search_summary === 'string') return r.search_summary;
  if (typeof r.answer === 'string') return r.answer;
  return undefined;
}
