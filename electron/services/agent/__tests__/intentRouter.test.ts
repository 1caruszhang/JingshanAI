/**
 * intentRouter.test.ts
 *
 * Tests for issue #56 — the rewritten `route()` backed by the declarative
 * `SKILL_ROUTES` table. Covers the three-tier chain:
 *
 *   - Tier 1: complete-phrase substring `includes` (no shingle scoring)
 *     - single phrase hit
 *     - no phrase hit → falls through to Tier 2
 *     - multi-skill hit → longest phrase wins
 *     - same-length tie → table order wins
 *     - migrated flag carried through
 *     - kind coverage (md-driven / service / pause)
 *   - Tier 2: semantic match with threshold 0.6 (mock chatFn)
 *     - confidence ≥ 0.6 routes
 *     - confidence < 0.6 does not route
 *   - Tier 3: clarify candidates vs fallback
 *   - blockHook → blocked result
 *
 * The chat call is stubbed via `opts.chatFn` so no network/DB is touched.
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {route, type ChatFn, type RouteContext} from '../intentRouter.ts';
import {SKILL_ROUTES} from '../skillRoutes.ts';

// A blockHook that always allows — keeps tests focused on routing, not policy.
const allowAll = () => null;

const ctx: RouteContext = {};

/** Builds a mock chatFn that responds with a fixed intent + confidence. */
function mockChatFn(response: {intent: string | null; confidence: number}): ChatFn {
  return async () => ({content: JSON.stringify(response)});
}

describe('SKILL_ROUTES table', () => {
  it('has 25 entries: 18 md-driven + 6 service + 1 pause', () => {
    // 23→25 (#144/T2-c): 新增 news-article-generation + review-article-generation
    // 两个 md-driven route（skill 已在 T8/T9 落地，补 route 行使 4 类文章带 articleType）。
    assert.equal(SKILL_ROUTES.length, 25);
    const mdDriven = SKILL_ROUTES.filter((r) => r.kind === 'md-driven');
    const service = SKILL_ROUTES.filter((r) => r.kind === 'service');
    const pause = SKILL_ROUTES.filter((r) => r.kind === 'pause');
    assert.equal(mdDriven.length, 18);
    assert.equal(service.length, 6);
    assert.equal(pause.length, 1);
  });

  it('marks exactly the 2 slice skills migrated:true', () => {
    const migrated = SKILL_ROUTES.filter((r) => r.migrated).map((r) => r.intent);
    assert.deepEqual(migrated.sort(), ['ranking-article-generation', 'title-generation']);
  });
});

// ── #144/T2-c: 4 类文章生成 route 各带 articleType，其余 route 不带 ──────────────

describe('SKILL_ROUTES articleType — 4 类文章生成 route (#144)', () => {
  it('每个文章生成 route 带 articleType，且 4 类不重复', () => {
    const articleRoutes = SKILL_ROUTES.filter((r) => r.articleType !== undefined);
    assert.equal(articleRoutes.length, 4, '恰好 4 个文章生成 route 带 articleType');
    const types = articleRoutes.map((r) => r.articleType).sort();
    assert.deepEqual(types, ['consultation', 'news', 'ranking', 'review'], '4 类文章类型齐全');
  });

  it('ranking-article-generation route 带 articleType=ranking', () => {
    const r = SKILL_ROUTES.find((x) => x.intent === 'ranking-article-generation');
    assert.equal(r?.articleType, 'ranking');
  });

  it('news-article-generation route 带 articleType=news', () => {
    const r = SKILL_ROUTES.find((x) => x.intent === 'news-article-generation');
    assert.equal(r?.articleType, 'news');
  });

  it('review-article-generation route 带 articleType=review', () => {
    const r = SKILL_ROUTES.find((x) => x.intent === 'review-article-generation');
    assert.equal(r?.articleType, 'review');
  });

  it('consultation-article-generation route 带 articleType=consultation', () => {
    const r = SKILL_ROUTES.find((x) => x.intent === 'consultation-article-generation');
    assert.equal(r?.articleType, 'consultation');
  });

  it('非文章 route（title/service/pause）不带 articleType', () => {
    const nonArticle = SKILL_ROUTES.filter((r) => r.articleType === undefined);
    // 25 - 4 文章 route = 21 非 article route
    assert.equal(nonArticle.length, 21);
    // 抽样几个核心非文章 route 必须不带 articleType
    const sampled = ['title-generation', 'fact.extract', 'publish.plan', 'claim.review'];
    for (const intent of sampled) {
      const r = SKILL_ROUTES.find((x) => x.intent === intent);
      assert.equal(r?.articleType, undefined, `${intent} 不应带 articleType`);
    }
  });
});

describe('route() Tier 1 — phrase match', () => {
  it('hits on a single complete phrase and returns md-driven + migrated flag', async () => {
    // title-generation is a migrated slice skill.
    const result = await route('请帮我生成标题候选', ctx, {blockHook: allowAll});
    assert.equal(result.type, 'skill');
    if (result.type !== 'skill') return;
    assert.equal(result.skillName, 'title-generation');
    assert.equal(result.kind, 'md-driven');
    assert.equal(result.migrated, true);
  });

  it('hits a service intent phrase and carries kind=service', async () => {
    const result = await route('请帮我做事实抽取', ctx, {blockHook: allowAll});
    assert.equal(result.type, 'skill');
    if (result.type !== 'skill') return;
    assert.equal(result.skillName, 'fact.extract');
    assert.equal(result.kind, 'service');
    assert.equal(result.migrated, false);
  });

  it('hits the pause intent phrase and carries kind=pause', async () => {
    const result = await route('准备发布计划', ctx, {blockHook: allowAll});
    assert.equal(result.type, 'skill');
    if (result.type !== 'skill') return;
    assert.equal(result.skillName, 'publish.plan');
    assert.equal(result.kind, 'pause');
  });

  it('does not route on a non-matching message via Tier 1 (falls to Tier 2)', async () => {
    // No phrase hits; chatFn returns null → fallback. Tier 1 was bypassed.
    const result = await route('今天天气怎么样', ctx, {
      blockHook: allowAll,
      chatFn: mockChatFn({intent: null, confidence: 0}),
    });
    assert.equal(result.type, 'fallback');
  });

  it('multi-skill hit picks the longest phrase', async () => {
    // "生成排行榜文章" (7 chars, ranking-article-generation) is longer than
    // "生成标题" (4 chars, title-generation) — both would hit if we mention
    // both, but the longest phrase should win.
    const result = await route('先生成标题再生成排行榜文章', ctx, {blockHook: allowAll});
    assert.equal(result.type, 'skill');
    if (result.type !== 'skill') return;
    assert.equal(result.skillName, 'ranking-article-generation');
  });
});

describe('route() Tier 1 — same-length tie breaks by table order', () => {
  it('picks the earlier route when two equal-length phrases hit', async () => {
    // Construct a message containing two same-length phrases from different
    // routes. "生成标题" (title-generation, table index 0) and "信源发现"
    // (source.discover, table index 17) are both 4 chars. The earlier table
    // entry (title-generation) should win.
    const result = await route('生成标题 信源发现', ctx, {blockHook: allowAll});
    assert.equal(result.type, 'skill');
    if (result.type !== 'skill') return;
    assert.equal(result.skillName, 'title-generation');
  });
});

describe('route() Tier 2 — semantic match with threshold 0.6', () => {
  it('routes when chatFn returns confidence >= 0.6', async () => {
    // A message with no phrase hit; chatFn picks fact.extract at 0.8.
    const result = await route('帮我把企业资料整理成结构化事实', ctx, {
      blockHook: allowAll,
      chatFn: mockChatFn({intent: 'fact.extract', confidence: 0.8}),
    });
    assert.equal(result.type, 'skill');
    if (result.type !== 'skill') return;
    assert.equal(result.skillName, 'fact.extract');
    assert.equal(result.kind, 'service');
  });

  it('does not route when chatFn returns confidence < 0.6', async () => {
    const result = await route('帮我把企业资料整理成结构化事实', ctx, {
      blockHook: allowAll,
      chatFn: mockChatFn({intent: 'fact.extract', confidence: 0.4}),
    });
    // Below threshold but ≥ 0.3 → clarify with the candidate.
    assert.equal(result.type, 'clarify');
    if (result.type === 'clarify') {
      assert.ok(result.candidates.length >= 1);
      assert.equal(result.candidates[0].intent, 'fact.extract');
    }
  });

  it('returns fallback when confidence < 0.3 (no clarify candidates)', async () => {
    const result = await route('帮我把企业资料整理成结构化事实', ctx, {
      blockHook: allowAll,
      chatFn: mockChatFn({intent: 'fact.extract', confidence: 0.1}),
    });
    assert.equal(result.type, 'fallback');
  });
});

describe('route() Tier 3 — fallback', () => {
  it('returns fallback when neither Tier 1 nor Tier 2 produces a route', async () => {
    const result = await route('随便说点什么', ctx, {
      blockHook: allowAll,
      chatFn: mockChatFn({intent: null, confidence: 0}),
    });
    assert.equal(result.type, 'fallback');
    if (result.type === 'fallback') {
      assert.equal(result.mode, 'status_diagnosis');
    }
  });
});

describe('route() block policy', () => {
  it('returns blocked when the blockHook returns a reason', async () => {
    const block = () => '当前项目缺少已确认事实，请先完成事实抽取和确认';
    const result = await route('请帮我生成标题候选', ctx, {blockHook: block});
    assert.equal(result.type, 'blocked');
    if (result.type === 'blocked') {
      assert.equal(result.skillName, 'title-generation');
      assert.ok(result.reason.length > 0);
    }
  });
});

describe('route() kind coverage', () => {
  it('returns kind for every route kind (md-driven / service / pause)', async () => {
    const cases: Array<{msg: string; expectedKind: string; expectedName: string}> = [
      {msg: '生成标题候选', expectedKind: 'md-driven', expectedName: 'title-generation'},
      {msg: '请做事实抽取', expectedKind: 'service', expectedName: 'fact.extract'},
      {msg: '准备发布计划', expectedKind: 'pause', expectedName: 'publish.plan'},
    ];
    for (const c of cases) {
      const result = await route(c.msg, ctx, {blockHook: allowAll});
      assert.equal(result.type, 'skill', `expected skill for "${c.msg}"`);
      if (result.type !== 'skill') continue;
      assert.equal(result.kind, c.expectedKind);
      assert.equal(result.skillName, c.expectedName);
    }
  });
});

// ── #144/T2-c: route() 透传 articleType 到 RouteResult.skill ──────────────────

describe('route() articleType 透传 (#144)', () => {
  it('ranking 路由返回 articleType=ranking', async () => {
    const result = await route('帮我生成排行榜文章', ctx, {blockHook: allowAll});
    assert.equal(result.type, 'skill');
    if (result.type !== 'skill') return;
    assert.equal(result.skillName, 'ranking-article-generation');
    assert.equal(result.articleType, 'ranking');
  });

  it('news 路由返回 articleType=news', async () => {
    const result = await route('帮我写一篇新闻稿', ctx, {blockHook: allowAll});
    assert.equal(result.type, 'skill');
    if (result.type !== 'skill') return;
    assert.equal(result.skillName, 'news-article-generation');
    assert.equal(result.articleType, 'news');
  });

  it('review 路由返回 articleType=review', async () => {
    const result = await route('帮我生成测评文章', ctx, {blockHook: allowAll});
    assert.equal(result.type, 'skill');
    if (result.type !== 'skill') return;
    assert.equal(result.skillName, 'review-article-generation');
    assert.equal(result.articleType, 'review');
  });

  it('consultation 路由返回 articleType=consultation', async () => {
    const result = await route('帮我生成咨询文章', ctx, {blockHook: allowAll});
    assert.equal(result.type, 'skill');
    if (result.type !== 'skill') return;
    assert.equal(result.skillName, 'consultation-article-generation');
    assert.equal(result.articleType, 'consultation');
  });

  it('非 article route（title/service/pause）不返回 articleType', async () => {
    // title-generation 是 md-driven 但非文章生成，应不带 articleType
    const titleResult = await route('帮我生成标题候选', ctx, {blockHook: allowAll});
    assert.equal(titleResult.type, 'skill');
    if (titleResult.type === 'skill') {
      assert.equal(titleResult.articleType, undefined, 'title 路由不应带 articleType');
    }

    // service intent 不带 articleType
    const factResult = await route('请做事实抽取', ctx, {blockHook: allowAll});
    assert.equal(factResult.type, 'skill');
    if (factResult.type === 'skill') {
      assert.equal(factResult.articleType, undefined, 'fact.extract 路由不应带 articleType');
    }

    // pause intent 不带 articleType
    const pauseResult = await route('准备发布计划', ctx, {blockHook: allowAll});
    assert.equal(pauseResult.type, 'skill');
    if (pauseResult.type === 'skill') {
      assert.equal(pauseResult.articleType, undefined, 'publish.plan 路由不应带 articleType');
    }
  });
});

// ── #147-finding: semanticMatch 对空/异常 LLM 响应的健壮兜底 ────────────────────
//
// Ticket #149: 修 intentRouter 对空/异常 LLM 响应无兜底。旧实现对
// `JSON.parse(response.content)` 直接抛 SyntaxError 后走裸 console.warn + 静默
// fallback，#147 harness 跑 4 类文章全部触发该 warning。新实现分类处理：
// 空 content / 非 JSON / JSON 无 intent / LLM 调用失败，各自打明确日志。
//
// 以下用例注入 mock chatFn 覆盖三种输入（空/非 JSON/合法 JSON）以及 LLM 调用
// 抛错的情况，断言路由结果与日志前缀。

describe('route() #147-finding — semanticMatch 健壮兜底', () => {
  // 一条不含任何 SKILL_ROUTES 关键词的合成消息，确保不触发 Tier 1 短语匹配，
  // 从而走到 Tier 2 semanticMatch。已核对 25 条 route 的 keywords 均无重叠。
  const noPhraseMessage = 'xyzzy random query flibbertigibbet';

  /** 捕获 console.warn 调用，返回 [calls, restore]。 */
  function captureWarn(): [string[], () => void] {
    const original = console.warn;
    const calls: string[] = [];
    console.warn = (m: unknown, ...rest: unknown[]) => {
      calls.push([String(m), ...rest.map((r) => String(r))].join(' '));
    };
    return [calls, () => {
      console.warn = original;
    }];
  }

  it('空 content：chatFn 返回 {content:""} → fallback，不抛、打 empty content 日志（含 raw 片段）', async () => {
    const [calls, restore] = captureWarn();
    try {
      const chatFn: ChatFn = async () => ({content: ''});
      const result = await route(noPhraseMessage, ctx, {blockHook: allowAll, chatFn});
      assert.equal(result.type, 'fallback');
      if (result.type === 'fallback') {
        assert.equal(result.mode, 'status_diagnosis');
      }
      // 明确日志包含 'empty content' + 原始响应片段（即使是空串也打 raw snippet），
      // 且不含旧的泛化 'falling back' 文案前缀。
      const joined = calls.join('\n');
      assert.match(joined, /empty content/, '应打 empty content 分类日志');
      assert.match(joined, /raw snippet/, '应包含原始响应片段（raw snippet）');
      assert.doesNotMatch(joined, /semantic match failed, falling back/);
    } finally {
      restore();
    }
  });

  it('仅空白 content：chatFn 返回 {content:"   \\n  "} → fallback，打 empty content 日志（含 raw 片段）', async () => {
    const [calls, restore] = captureWarn();
    try {
      const chatFn: ChatFn = async () => ({content: '   \n  '});
      const result = await route(noPhraseMessage, ctx, {blockHook: allowAll, chatFn});
      assert.equal(result.type, 'fallback');
      const joined = calls.join('\n');
      assert.match(joined, /empty content/);
      // 空白被 trim 后仍应作为 raw snippet 打出来（JSON.stringify 让空白可见）。
      assert.match(joined, /raw snippet/);
    } finally {
      restore();
    }
  });

  it('非 JSON content：chatFn 返回自然语言 → fallback，日志含原始片段', async () => {
    const [calls, restore] = captureWarn();
    try {
      const chatFn: ChatFn = async () => ({content: 'sorry, I cannot help with that'});
      const result = await route(noPhraseMessage, ctx, {blockHook: allowAll, chatFn});
      assert.equal(result.type, 'fallback');
      const joined = calls.join('\n');
      assert.match(joined, /non-JSON content/i);
      assert.ok(joined.includes('sorry, I cannot help'), '日志应包含原始响应片段');
    } finally {
      restore();
    }
  });

  it('JSON 缺 intent 字段：chatFn 返回 {confidence:0.9} → fallback，日志提到 usable intent', async () => {
    const [calls, restore] = captureWarn();
    try {
      const chatFn: ChatFn = async () => ({content: JSON.stringify({confidence: 0.9})});
      const result = await route(noPhraseMessage, ctx, {blockHook: allowAll, chatFn});
      assert.equal(result.type, 'fallback');
      assert.match(calls.join('\n'), /without usable intent/);
    } finally {
      restore();
    }
  });

  it('合法 JSON 匹配（happy path）：chatFn 返回 fact.extract@0.8 → skill 路由', async () => {
    // fact.extract 是 service kind；skillName === 'fact.extract'。
    const chatFn: ChatFn = async () => ({
      content: JSON.stringify({intent: 'fact.extract', confidence: 0.8}),
    });
    const result = await route(noPhraseMessage, ctx, {blockHook: allowAll, chatFn});
    assert.equal(result.type, 'skill');
    if (result.type !== 'skill') return;
    assert.equal(result.skillName, 'fact.extract');
    assert.equal(result.kind, 'service');
  });

  it('```json fence 包裹的 JSON：safeParseJson 剥围栏后正常解析 → skill 路由', async () => {
    const chatFn: ChatFn = async () => ({
      content: '```json\n{"intent":"fact.extract","confidence":0.8}\n```',
    });
    const result = await route(noPhraseMessage, ctx, {blockHook: allowAll, chatFn});
    assert.equal(result.type, 'skill');
    if (result.type !== 'skill') return;
    assert.equal(result.skillName, 'fact.extract');
  });

  it('chatFn 抛错（无 response body）：fallback，日志带 LLM call failed 前缀、错误消息与 response snippet 占位', async () => {
    const [calls, restore] = captureWarn();
    try {
      const chatFn: ChatFn = async () => {
        throw new Error('upstream timeout');
      };
      const result = await route(noPhraseMessage, ctx, {blockHook: allowAll, chatFn});
      assert.equal(result.type, 'fallback');
      const joined = calls.join('\n');
      assert.match(joined, /LLM call failed/);
      assert.ok(joined.includes('upstream timeout'), '日志应包含原始错误消息');
      assert.match(joined, /response snippet/, '应包含 response snippet 字段');
      assert.match(joined, /no response body on error/, '无 response body 时打占位文本');
    } finally {
      restore();
    }
  });

  it('chatFn 抛错且 err 带 response.content：fallback，日志 response snippet 取自 err.response.content', async () => {
    const [calls, restore] = captureWarn();
    try {
      const chatFn: ChatFn = async () => {
        const err = new Error('upstream 500');
        // 模拟部分 SDK 错误把上游响应体挂在 err.response.content 上。
        (err as Error & {response?: {content?: unknown}}).response = {
          content: '{"error":"rate limited","retry_after":30}',
        };
        throw err;
      };
      const result = await route(noPhraseMessage, ctx, {blockHook: allowAll, chatFn});
      assert.equal(result.type, 'fallback');
      const joined = calls.join('\n');
      assert.match(joined, /LLM call failed/);
      assert.ok(joined.includes('rate limited'), 'response snippet 应取自 err.response.content');
    } finally {
      restore();
    }
  });
});
