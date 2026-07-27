/**
 * claimReviewer.test.ts
 *
 * #195 (Phase C2 / ADR-0002): claim_reviewer subagent 结构契约测试。
 *
 * 测试策略（对齐 #50 node:test + 项目 ESM 范式 + claimExtractor.test.ts 骨架）：
 *   - **subagent spec 层**：静态断言 claimReviewer SubAgent 字典契约
 *     （name / description / prompt / responseFormat / 不配 interruptOn / 不配 middleware）
 *   - **responseFormat 层**：ReviewResultSchema.parse 对合法/非法形态的接受/拒绝
 *   - **internal skills 接入层**：验证 prompt 声明 geo-fact-checker + claim-source-mapping
 *     两个 LLM skill 的接入 + verdict 映射规则
 *   - **read-only allowlist 层**：验证 prompt 声明 read_articles + read_facts（T2 §5.2），
 *     不持有任何写库 tool
 *
 * 不变量验证（ADR-0002 + T2 D1）：
 *   - subagent 配 responseFormat + 不配 interruptOn（T2 D1/D2）
 *   - responseFormat 是真实 ReviewResult schema（非 NotReadySchema 占位）
 *   - 不写状态地图（无 transitionArticle 调用——subagent 不持有写库 tool）
 *   - 不触发 HITL（无 interrupt——HITL 全在 CEO 工具层）
 *
 * 见 docs/wayfinder/175/T2-resolution.md §3（表第 6 行）+ §2 D1。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {claimReviewer, ReviewResultSchema} from '../subagents/claimReviewer.ts';
import {CEO_SUBAGENTS_V2} from '../subagents/index.ts';

// ── claimReviewer subagent spec 单测（T2 §3 契约 + D1/D2）─────────────────────

describe('claimReviewer subagent spec (T2 §3 表第 6 行 + D1)', () => {
  it('name / description / systemPrompt / responseFormat 配齐', () => {
    assert.equal(claimReviewer.name, 'claim-reviewer');
    assert.ok(claimReviewer.description.length > 30, 'description 含真实职责文本');
    assert.ok(claimReviewer.systemPrompt.length > 0);
    assert.ok(
      claimReviewer.responseFormat,
      'responseFormat 必须配（T2 D2 硬约束）——非 NotReadySchema 占位',
    );
  });

  it('不配 interruptOn（T2 D1：HITL 全在 CEO 工具层）', () => {
    assert.equal(
      claimReviewer.interruptOn,
      undefined,
      'subagent 不应配 interruptOn——HITL 全在 CEO 工具层',
    );
  });

  it('不配 middleware（T2 §3：subagent 无状态）', () => {
    assert.equal(
      claimReviewer.middleware,
      undefined,
      'subagent 不应配 middleware——subagent 无状态',
    );
  });

  it('不持有写库 tool（tools 省略→继承 CEO 工具集，但 prompt 明确只用 read_articles + read_facts）', () => {
    // tools 字段省略（继承 CEO 工具集），与 article-writer / claim-extractor 同款。
    // 这里验证 prompt 明确声明只用 read_articles + read_facts（只读共享，T2 §5.2），
    // 不持有任何写库 tool。
    assert.match(
      claimReviewer.systemPrompt,
      /read_articles/,
      'prompt 应声明用 read_articles 读正文',
    );
    assert.match(
      claimReviewer.systemPrompt,
      /read_facts/,
      'prompt 应声明用 read_facts 拿已确认事实',
    );
    // prompt 会 *提及* 写库 tool 名（说明它们归 CEO，不是 claim-reviewer 的），
    // 故不能用 doesNotMatch /commit_article|apply_review_decision|write_todos/。
    // 改为断言 prompt 明确声明「不写库」+「不调 write_todos」+「状态地图写入权 CEO-only」。
    assert.match(claimReviewer.systemPrompt, /不写库/, 'prompt 应明确声明不写库');
    assert.match(claimReviewer.systemPrompt, /不调 write_todos/, 'prompt 应明确声明不调 write_todos');
    assert.match(
      claimReviewer.systemPrompt,
      /状态地图写入权.*CEO/,
      'prompt 应声明状态地图写入权 CEO-only',
    );
  });

  it('responseFormat 是真实 ReviewResultSchema（非 NotReadySchema 占位）', () => {
    // NotReadySchema 是 z.object({error, phase, fallback?})——claim-reviewer 的
    // responseFormat 应是 ReviewResultSchema（z.object({claims, passed, score,
    // unsupportedClaimIds, riskWarnings})）。验证方式：合法 ReviewResult 能 parse
    // 通过，NotReadySchema 形态会被拒。
    const validReviewResult = {
      claims: [
        {
          claimId: 1,
          verdict: 'supported',
          confidence: 0.9,
          sourceMatches: [
            {
              sourceType: 'fact',
              sourceId: 42,
              sourceQuote: '原文片段',
              confidence: 0.85,
            },
          ],
          fixSuggestions: [],
        },
      ],
      passed: true,
      score: 90,
      unsupportedClaimIds: [],
      riskWarnings: [],
    };
    assert.doesNotThrow(() => ReviewResultSchema.parse(validReviewResult));

    // NotReadySchema 形态（{error, phase}）应被 ReviewResultSchema 拒绝
    assert.throws(() =>
      ReviewResultSchema.parse({error: 'Phase C 接通中', phase: 'Phase C'}),
    );
  });
});

// ── 内部 skills 接入（geo-fact-checker + claim-source-mapping）──────────────────

describe('内部 skills 接入（geo-fact-checker + claim-source-mapping）', () => {
  it('prompt 声明接入 geo-fact-checker（LLM 事实核查）', () => {
    assert.match(
      claimReviewer.systemPrompt,
      /geo-fact-checker/,
      'prompt 应声明接入 geo-fact-checker 做 LLM 事实核查',
    );
    // geo-fact-checker 的 5 值 status 枚举应在 prompt 中（映射规则依赖）
    assert.match(
      claimReviewer.systemPrompt,
      /verified/,
      'prompt 应含 geo-fact-checker verified status',
    );
    assert.match(
      claimReviewer.systemPrompt,
      /contradicted/,
      'prompt 应含 geo-fact-checker contradicted status',
    );
  });

  it('prompt 声明接入 claim-source-mapping（LLM 来源映射 mapClaimSources）', () => {
    assert.match(
      claimReviewer.systemPrompt,
      /claim-source-mapping/,
      'prompt 应声明接入 claim-source-mapping 做 LLM 来源映射',
    );
    assert.match(
      claimReviewer.systemPrompt,
      /mapClaimSources/,
      'prompt 应引用 mapClaimSources 函数（claim-source-mapping skill 入口）',
    );
  });

  it('prompt 含 verdict 映射规则（geo-fact-checker status → claim_reviewer verdict）', () => {
    // 映射规则：verified → supported / contradicted → unsupported /
    // partially_verified|outdated|uncertain → needs_source
    assert.match(
      claimReviewer.systemPrompt,
      /verified → supported/,
      'prompt 应含 verified → supported 映射',
    );
    assert.match(
      claimReviewer.systemPrompt,
      /contradicted → unsupported/,
      'prompt 应含 contradicted → unsupported 映射',
    );
    assert.match(
      claimReviewer.systemPrompt,
      /needs_source/,
      'prompt 应含 needs_source verdict（partially_verified/outdated/uncertain 映射目标）',
    );
  });

  it('description 含 geo-fact-checker + claim-source-mapping 接入说明', () => {
    assert.match(
      claimReviewer.description,
      /geo-fact-checker/,
      'description 应提及 geo-fact-checker 接入',
    );
    assert.match(
      claimReviewer.description,
      /claim-source-mapping/,
      'description 应提及 claim-source-mapping 接入',
    );
    assert.match(
      claimReviewer.description,
      /ReviewResult/,
      'description 应说明输出 ReviewResult',
    );
  });
});

// ── ReviewResultSchema 字段契约（Zod 硬约束）──────────────────────────────────

describe('ReviewResultSchema 字段契约（ADR-0002 约束 ③）', () => {
  // 复用合法 base（整体通过），逐字段改测边界。
  const baseClaim = {
    claimId: 1,
    verdict: 'supported' as const,
    confidence: 0.9,
    sourceMatches: [] as unknown[],
    fixSuggestions: [] as string[],
  };
  const base = {
    claims: [baseClaim],
    passed: true,
    score: 90,
    unsupportedClaimIds: [] as number[],
    riskWarnings: [] as string[],
  };

  it('verdict 只接受 supported/unsupported/needs_source', () => {
    for (const valid of ['supported', 'unsupported', 'needs_source']) {
      assert.doesNotThrow(() =>
        ReviewResultSchema.parse({
          ...base,
          claims: [{...baseClaim, verdict: valid}],
        }),
      );
    }
    // geo-fact-checker 的原始 status 值不应被 verdict 接受
    assert.throws(() =>
      ReviewResultSchema.parse({
        ...base,
        claims: [{...baseClaim, verdict: 'verified'}],
      }),
    );
    assert.throws(() =>
      ReviewResultSchema.parse({
        ...base,
        claims: [{...baseClaim, verdict: 'contradicted'}],
      }),
    );
  });

  it('confidence 只接受 0-1', () => {
    assert.doesNotThrow(() =>
      ReviewResultSchema.parse({...base, claims: [{...baseClaim, confidence: 0}]}),
    );
    assert.doesNotThrow(() =>
      ReviewResultSchema.parse({...base, claims: [{...baseClaim, confidence: 1}]}),
    );
    assert.throws(() =>
      ReviewResultSchema.parse({...base, claims: [{...baseClaim, confidence: 1.5}]}),
    );
    assert.throws(() =>
      ReviewResultSchema.parse({...base, claims: [{...baseClaim, confidence: -0.1}]}),
    );
  });

  it('score 只接受 0-100 整数', () => {
    assert.doesNotThrow(() => ReviewResultSchema.parse({...base, score: 0}));
    assert.doesNotThrow(() => ReviewResultSchema.parse({...base, score: 100}));
    assert.throws(() => ReviewResultSchema.parse({...base, score: 101}));
    assert.throws(() => ReviewResultSchema.parse({...base, score: -1}));
    // 非整数应被拒（int 约束）
    assert.throws(() => ReviewResultSchema.parse({...base, score: 50.5}));
  });

  it('passed 必填（boolean）', () => {
    const {passed: _omit, ...noPassed} = base;
    void _omit;
    assert.throws(() => ReviewResultSchema.parse(noPassed));
  });

  it('unsupportedClaimIds 与 riskWarnings 必填（数组）', () => {
    const {unsupportedClaimIds: _u, ...noUnsupported} = base;
    void _u;
    assert.throws(() => ReviewResultSchema.parse(noUnsupported));
    const {riskWarnings: _r, ...noRisk} = base;
    void _r;
    assert.throws(() => ReviewResultSchema.parse(noRisk));
  });

  it('sourceMatches 数组元素带 sourceType/sourceId/confidence', () => {
    const valid = {
      ...base,
      claims: [
        {
          ...baseClaim,
          sourceMatches: [
            {
              sourceType: 'chunk',
              sourceId: 7,
              sourceQuote: '知识库片段',
              confidence: 0.7,
            },
          ],
        },
      ],
    };
    assert.doesNotThrow(() => ReviewResultSchema.parse(valid));
    // sourceType 非 enum 值应被拒
    const bad = {
      ...base,
      claims: [
        {...baseClaim, sourceMatches: [{sourceType: 'url', sourceId: 1, confidence: 0.5}]},
      ],
    };
    assert.throws(() => ReviewResultSchema.parse(bad));
  });

  it('claimId 必填（正整数，对应 article_claims.id）', () => {
    const validClaim = {
      claimId: 1,
      verdict: 'supported' as const,
      confidence: 0.9,
      sourceMatches: [],
      fixSuggestions: [],
    };
    const {claimId: _omit, ...noClaimId} = validClaim;
    void _omit;
    assert.throws(() => ReviewResultSchema.parse({...base, claims: [noClaimId]}));
    // 非正整数应被拒
    assert.throws(() =>
      ReviewResultSchema.parse({...base, claims: [{...validClaim, claimId: 0}]}),
    );
  });

  it('fixSuggestions 必填（字符串数组，supported 时可为空）', () => {
    const valid = {
      ...base,
      claims: [
        {
          ...baseClaim,
          fixSuggestions: ['改为「常被称为领先的 AI 内容工具之一」'],
        },
      ],
    };
    assert.doesNotThrow(() => ReviewResultSchema.parse(valid));
    // 空数组合法（supported claim）
    assert.doesNotThrow(() =>
      ReviewResultSchema.parse({
        ...base,
        claims: [{...baseClaim, fixSuggestions: []}],
      }),
    );
  });
});

// ── CEO_SUBAGENTS_V2 集成：claim-reviewer 是真实 spec（非占位）──────────────────

describe('CEO_SUBAGENTS_V2 集成（#195 claim-reviewer 接通）', () => {
  it('claim-reviewer 是真实 claimReviewer spec（非 NotReadySchema 占位）', () => {
    const cr = CEO_SUBAGENTS_V2.find((s) => s.name === 'claim-reviewer');
    assert.equal(
      cr,
      claimReviewer,
      'claim-reviewer 应直接引用 claimReviewer.ts 的导出',
    );
  });

  it('8 subagent 数量不变（claim-reviewer 接通不增减总数）', () => {
    assert.equal(CEO_SUBAGENTS_V2.length, 8, '应有 8 个 subagent');
  });

  it('每个 subagent 仍配 responseFormat + 不配 interruptOn（回归保护）', () => {
    for (const s of CEO_SUBAGENTS_V2) {
      assert.ok(s.responseFormat, `subagent ${s.name} 必须配 responseFormat`);
      assert.equal(s.interruptOn, undefined, `subagent ${s.name} 不应配 interruptOn`);
    }
  });
});
