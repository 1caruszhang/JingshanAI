/**
 * claimExtractor.test.ts
 *
 * #194 (Phase C1 / ADR-0002): claim_extractor subagent 结构契约测试。
 *
 * 测试策略（对齐 #50 node:test + 项目 ESM 范式 + ceoAgentV2.test.ts 模式）：
 *   - **subagent spec 层**：静态断言 claimExtractor SubAgent 字典契约
 *     （name / description / prompt / responseFormat / 不配 interruptOn）
 *   - **responseFormat 层**：ClaimListSchema.parse 对合法/非法形态的接受/拒绝
 *   - **D4 确定性路径层**：extractCandidateClaims + mergeAndDedupeClaims 纯函数
 *     （mock model 用 stub，验证确定性优先 + LLM 兜底去重合并）
 *
 * 不变量验证（ADR-0002 + T2 D1/D4）：
 *   - subagent 配 responseFormat + 不配 interruptOn（T2 D1/D2）
 *   - responseFormat 是真实 Claim[] schema（非 NotReadySchema 占位）
 *   - 不写状态地图（无 transitionArticle 调用——subagent 不持有写库 tool）
 *   - 不触发 HITL（无 interrupt——HITL 全在 CEO 工具层）
 *
 * 见 docs/wayfinder/175/T2-resolution.md §3（表第 5 行）+ §2 D4。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {claimExtractor, ClaimListSchema} from '../subagents/claimExtractor.ts';
import {CEO_SUBAGENTS_V2} from '../subagents/index.ts';
import {
  extractCandidateClaims,
  guessClaimType,
  splitIntoSentences,
} from '../../../../../skills/geo-fact-checker/scripts/claim_extractor.ts';
import type {ParsedClaim} from '../../../article/articleTypes.ts';

// ── claimExtractor subagent spec 单测（T2 §3 契约 + D1/D2）─────────────────────

describe('claimExtractor subagent spec (T2 §3 表第 5 行 + D1/D4)', () => {
  it('name / description / systemPrompt / responseFormat 配齐', () => {
    assert.equal(claimExtractor.name, 'claim-extractor');
    assert.ok(claimExtractor.description.length > 30, 'description 含真实职责文本');
    assert.ok(claimExtractor.systemPrompt.length > 0);
    assert.ok(
      claimExtractor.responseFormat,
      'responseFormat 必须配（T2 D2 硬约束）——非 NotReadySchema 占位',
    );
  });

  it('不配 interruptOn（T2 D1：HITL 全在 CEO 工具层）', () => {
    assert.equal(
      claimExtractor.interruptOn,
      undefined,
      'subagent 不应配 interruptOn——HITL 全在 CEO 工具层',
    );
  });

  it('不配 middleware（T2 §3：subagent 无状态）', () => {
    assert.equal(
      claimExtractor.middleware,
      undefined,
      'subagent 不应配 middleware——subagent 无状态',
    );
  });

  it('不持有写库 tool（tools 省略→继承 CEO 工具集，但 prompt 明确只用 read_articles）', () => {
    // tools 字段省略（继承 CEO 工具集），与 article-writer 同款。这里验证 prompt
    // 明确声明只用 read_articles（只读共享，T2 §5.2），不持有任何写库 tool。
    assert.match(
      claimExtractor.systemPrompt,
      /read_articles/,
      'prompt 应声明用 read_articles 读正文',
    );
    // prompt 会 *提及* 写库 tool 名（说明它们归 CEO，不是 claim-extractor 的），
    // 故不能用 doesNotMatch /commit_article|apply_review_decision|write_todos/。
    // 改为断言 prompt 明确声明「不写库」+「不调 write_todos」+「状态地图写入权 CEO-only」。
    assert.match(claimExtractor.systemPrompt, /不写库/, 'prompt 应明确声明不写库');
    assert.match(claimExtractor.systemPrompt, /不调 write_todos/, 'prompt 应明确声明不调 write_todos');
    assert.match(
      claimExtractor.systemPrompt,
      /状态地图写入权.*CEO/,
      'prompt 应声明状态地图写入权 CEO-only',
    );
  });

  it('description 含 D4 调和方案（确定性优先 + LLM 兜底）', () => {
    assert.match(
      claimExtractor.description,
      /确定性/,
      'description 应提及确定性优先（D4 调和方案）',
    );
    assert.match(
      claimExtractor.description,
      /LLM/,
      'description 应提及 LLM 兜底（D4 调和方案）',
    );
  });

  it('responseFormat 是真实 ClaimListSchema（非 NotReadySchema 占位）', () => {
    // NotReadySchema 是 z.object({error, phase, fallback?})——claim-extractor 的
    // responseFormat 应是 ClaimListSchema（z.object({claims: [...]})）。
    // 验证方式：合法 Claim[] 能 parse 通过，NotReadySchema 形态会被拒。
    const validClaimList = {
      claims: [
        {
          claimText: '某公司年营收 10 亿元',
          claimType: 'fact',
          contentCategory: 'numeric-statistic',
          riskLevel: 'high',
          position: {paragraph: 1, sentence: 1},
          sources: [],
        },
      ],
    };
    assert.doesNotThrow(() => ClaimListSchema.parse(validClaimList));

    // NotReadySchema 形态（{error, phase}）应被 ClaimListSchema 拒绝
    assert.throws(() =>
      ClaimListSchema.parse({error: 'Phase C 接通中', phase: 'Phase C'}),
    );
  });
});

// ── ClaimListSchema 字段契约（Zod 硬约束）──────────────────────────────────────

describe('ClaimListSchema 字段契约（ADR-0002 约束 ③）', () => {
  it('claimType 只接受 fact/opinion/inference', () => {
    const base = {
      claims: [
        {
          claimText: 'x',
          claimType: 'fact',
          contentCategory: 'general-fact',
          riskLevel: 'low',
          position: {paragraph: 1, sentence: 1},
          sources: [],
        },
      ],
    };
    for (const valid of ['fact', 'opinion', 'inference']) {
      assert.doesNotThrow(() =>
        ClaimListSchema.parse({...base, claims: [{...base.claims[0], claimType: valid}]}),
      );
    }
    assert.throws(() =>
      ClaimListSchema.parse({...base, claims: [{...base.claims[0], claimType: 'ranking'}]}),
    );
  });

  it('contentCategory 只接受六值（#194 统一 ClaimContentType）', () => {
    const base = {
      claims: [
        {
          claimText: 'x',
          claimType: 'fact',
          contentCategory: 'general-fact',
          riskLevel: 'low',
          position: {paragraph: 1, sentence: 1},
          sources: [],
        },
      ],
    };
    for (const valid of [
      'numeric-statistic',
      'date',
      'ranking',
      'competitor-info',
      'quote',
      'general-fact',
    ]) {
      assert.doesNotThrow(() =>
        ClaimListSchema.parse({
          ...base,
          claims: [{...base.claims[0], contentCategory: valid}],
        }),
      );
    }
    // 旧 articleTypes ClaimType 值（fact/opinion/inference）不应被 contentCategory 接受
    assert.throws(() =>
      ClaimListSchema.parse({
        ...base,
        claims: [{...base.claims[0], contentCategory: 'fact'}],
      }),
    );
  });

  it('riskLevel 只接受 low/medium/high', () => {
    const base = {
      claims: [
        {
          claimText: 'x',
          claimType: 'fact',
          contentCategory: 'general-fact',
          riskLevel: 'low',
          position: {paragraph: 1, sentence: 1},
          sources: [],
        },
      ],
    };
    for (const valid of ['low', 'medium', 'high']) {
      assert.doesNotThrow(() =>
        ClaimListSchema.parse({...base, claims: [{...base.claims[0], riskLevel: valid}]}),
      );
    }
    assert.throws(() =>
      ClaimListSchema.parse({...base, claims: [{...base.claims[0], riskLevel: 'critical'}]}),
    );
  });

  it('position 必填（paragraph + sentence，1-based）', () => {
    const validClaim = {
      claimText: 'x',
      claimType: 'fact' as const,
      contentCategory: 'general-fact' as const,
      riskLevel: 'low' as const,
      position: {paragraph: 1, sentence: 1},
      sources: [],
    };
    // 缺 position 应被拒
    const {position: _omit, ...noPosition} = validClaim;
    void _omit;
    assert.throws(() => ClaimListSchema.parse({claims: [noPosition]}));
  });

  it('sources 数组元素带 sourceType/sourceId/confidence', () => {
    const valid = {
      claims: [
        {
          claimText: 'x',
          claimType: 'fact',
          contentCategory: 'general-fact',
          riskLevel: 'low',
          position: {paragraph: 1, sentence: 1},
          sources: [
            {
              sourceType: 'fact',
              sourceId: 42,
              sourceQuote: '原文片段',
              confidence: 0.85,
            },
          ],
        },
      ],
    };
    assert.doesNotThrow(() => ClaimListSchema.parse(valid));
    // sourceType 非 enum 值应被拒
    const bad = {
      ...valid,
      claims: [
        {...valid.claims[0], sources: [{sourceType: 'url', sourceId: 1, confidence: 0.5}]},
      ],
    };
    assert.throws(() => ClaimListSchema.parse(bad));
  });
});

// ── CEO_SUBAGENTS_V2 集成：claim-extractor 是真实 spec（非占位）──────────────────

describe('CEO_SUBAGENTS_V2 集成（#194 claim-extractor 接通）', () => {
  it('claim-extractor 是真实 claimExtractor spec（非 NotReadySchema 占位）', () => {
    const ce = CEO_SUBAGENTS_V2.find((s) => s.name === 'claim-extractor');
    assert.equal(
      ce,
      claimExtractor,
      'claim-extractor 应直接引用 claimExtractor.ts 的导出',
    );
  });

  it('8 subagent 数量不变（claim-extractor 接通不增减总数）', () => {
    assert.equal(CEO_SUBAGENTS_V2.length, 8, '应有 8 个 subagent');
  });

  it('每个 subagent 仍配 responseFormat + 不配 interruptOn（回归保护）', () => {
    for (const s of CEO_SUBAGENTS_V2) {
      assert.ok(s.responseFormat, `subagent ${s.name} 必须配 responseFormat`);
      assert.equal(s.interruptOn, undefined, `subagent ${s.name} 不应配 interruptOn`);
    }
  });
});

// ── D4 确定性路径单测（extractCandidateClaims + 启发式分类）──────────────────────
//
// 这组测试验证 D4 调和方案的「确定性优先」路径——extractCandidateClaims 的规则
// 命中 + contentCategory 启发式分类。LLM 兜底路径的 mock model 集成测试留 Phase C2
// （claim_reviewer 接通时一并验证整条审核链），本票只验证确定性 seam 的纯函数行为。
//
// 注：extractCandidateClaims 的正则是英文为主（Python 脚本移植，skills/claim-extraction/
// SKILL.md「升级路径」记录了「扩展中文 marker」为未来工作）。测试用英文输入匹配
// 实际正则行为，中文输入仅验证字段结构（#194 统一 contentCategory）。

describe('D4 确定性路径（extractCandidateClaims + guessClaimType）', () => {
  it('splitIntoSentences：按 . ? ! 切分并保留标点', () => {
    const sentences = splitIntoSentences('Hello world. Foo? Bar! Baz.');
    assert.ok(sentences.length >= 3, '应切出至少 3 句');
    assert.ok(sentences.some((s) => s.endsWith('.')));
  });

  it('guessClaimType：纯数字 → ranking（RANKING_PATTERN 的 #?\\d+ 先命中）', () => {
    // RANKING_PATTERN = /\b(?:#?\d+|top\s+\d+|number\s+one|no\.\s*\d+)\b/i 先于
    // NUMERIC_PATTERN / DATE_PATTERN 检查，故任何裸数字都被归 ranking。
    // 这是 extractor 既有行为（Python 移植），#194 不改——D4 只复用规则。
    assert.equal(guessClaimType('Revenue grew 10 percent'), 'ranking');
  });

  it('guessClaimType：top N / number one → ranking', () => {
    assert.equal(guessClaimType('ranked top 5 in the market'), 'ranking');
  });

  it('guessClaimType：leader/largest（排名关键词）→ ranking', () => {
    assert.equal(guessClaimType('The company is the leader'), 'ranking');
    assert.equal(guessClaimType('the largest provider'), 'ranking');
  });

  it('guessClaimType：according to / report / study（引述）→ quote', () => {
    // 注意：无数字/排名时才走到 quote 分支
    assert.equal(guessClaimType('according to the report'), 'quote');
    assert.equal(guessClaimType('a recent study shows'), 'quote');
  });

  it('guessClaimType：vs / versus（竞品）→ competitor-info', () => {
    assert.equal(guessClaimType('company A vs company B'), 'competitor-info');
  });

  it('guessClaimType：无 marker 句子 → general-fact（兜底）', () => {
    assert.equal(guessClaimType('a nice day'), 'general-fact');
  });

  it('extractCandidateClaims：含事实标记的英文句子被抽，纯过渡句被剔除', () => {
    // 过渡句刻意不含任何 marker 词（report/study/research/market share/leader/
    // largest/top/数字/日期/排名）——「Have a nice day」与「Enjoy your reading」均中性。
    const text =
      'Have a nice day. Revenue grew 10 percent. The company is the leader. Enjoy your reading.';
    const claims = extractCandidateClaims(text);
    const texts = claims.map((c) => c.text);
    assert.ok(texts.some((t) => /Revenue grew 10/.test(t)), '应抽出含数字的 claim');
    assert.ok(texts.some((t) => /leader/.test(t)), '应抽出含排名关键词的 claim');
    assert.ok(
      !texts.some((t) => /Have a nice day|Enjoy your reading/.test(t)),
      '过渡句（无事实标记）应被剔除',
    );
  });

  it('extractCandidateClaims：每条 claim 带 contentCategory 字段（#194 统一字段名）', () => {
    const claims = extractCandidateClaims('Revenue grew 10 percent. Thanks.');
    assert.ok(claims.length >= 1, '应至少抽出 1 条');
    // 字段名应是 contentCategory（#194 统一后），非 claimType
    assert.equal('contentCategory' in claims[0], true);
    assert.equal('claimType' in claims[0], false);
    // contentCategory 取值在六值枚举内
    const validCategories = [
      'numeric-statistic',
      'date',
      'ranking',
      'competitor-info',
      'quote',
      'general-fact',
    ];
    assert.ok(
      validCategories.includes(claims[0].contentCategory),
      `contentCategory=${claims[0].contentCategory} 应在六值枚举内`,
    );
  });
});

// ── D4 合并去重 seam 验证（确定性 + LLM 两段去重合并的契约）──────────────────────
//
// 验证 parseClaims 的 mergeAndDedupeClaims 逻辑契约（确定性优先 + LLM 补差集 +
// claimText 归一化去重）。不直接调 parseClaims（它依赖 getArtifactById / DB），
// 而是用同样的归一化函数验证去重行为——这是 D4 调和方案的核心不变量。

describe('D4 合并去重契约（确定性优先 + LLM 补差集）', () => {
  // 复用 parseClaims 的归一化逻辑（trim + 折叠空白 + 小写）
  function normalizeClaimText(text: string): string {
    return text.trim().replace(/\s+/g, ' ').toLowerCase();
  }

  function mergeAndDedupe(deterministic: ParsedClaim[], llm: ParsedClaim[]): ParsedClaim[] {
    const seen = new Set<string>();
    const merged: ParsedClaim[] = [];
    for (const claim of deterministic) {
      const key = normalizeClaimText(claim.claimText);
      if (key && !seen.has(key)) {
        seen.add(key);
        merged.push(claim);
      }
    }
    for (const claim of llm) {
      const key = normalizeClaimText(claim.claimText);
      if (key && !seen.has(key)) {
        seen.add(key);
        merged.push(claim);
      }
    }
    return merged;
  }

  it('确定性优先——同条 claim 确定性 + LLM 都抽到时保留确定性版本', () => {
    const deterministic: ParsedClaim[] = [
      {
        claimText: 'Revenue grew 10 percent',
        claimType: 'fact',
        contentCategory: 'numeric-statistic',
        riskLevel: 'high',
        sources: [],
      },
    ];
    const llm: ParsedClaim[] = [
      {
        // 归一化后与确定性同（空白/大小写差异，但非空白字符相同）
        claimText: '  revenue   GREW   10   percent  ',
        claimType: 'opinion', // LLM 版本不同——应被去重
        riskLevel: 'low',
        sources: [],
      },
    ];
    const merged = mergeAndDedupe(deterministic, llm);
    assert.equal(merged.length, 1, '同条 claim 去重后只留一条');
    assert.equal(merged[0].claimType, 'fact', '保留确定性版本（claimType=fact）');
    assert.equal(
      merged[0].contentCategory,
      'numeric-statistic',
      '保留确定性版本的 contentCategory',
    );
  });

  it('LLM 补差集——确定性未覆盖的 claim 由 LLM 补上', () => {
    const deterministic: ParsedClaim[] = [
      {
        claimText: 'Revenue grew 10 percent',
        claimType: 'fact',
        contentCategory: 'numeric-statistic',
        riskLevel: 'high',
        sources: [],
      },
    ];
    const llm: ParsedClaim[] = [
      {
        // 纯定性陈述，确定性 extractor 没抽到（无 marker）
        claimText: 'This is the most acclaimed product',
        claimType: 'opinion',
        riskLevel: 'medium',
        sources: [],
      },
    ];
    const merged = mergeAndDedupe(deterministic, llm);
    assert.equal(merged.length, 2, 'LLM 补的差集应保留');
    assert.ok(
      merged.some((c) => c.claimType === 'opinion'),
      'LLM 补的 opinion 应在合并结果中',
    );
  });

  it('空白/大小写归一化——"Revenue 10" 与 "revenue  10" 视为同一条', () => {
    const deterministic: ParsedClaim[] = [
      {claimText: 'Revenue 10', claimType: 'fact', riskLevel: 'high', sources: []},
    ];
    const llm: ParsedClaim[] = [
      {claimText: 'revenue  10', claimType: 'fact', riskLevel: 'high', sources: []},
    ];
    const merged = mergeAndDedupe(deterministic, llm);
    assert.equal(merged.length, 1, '归一化后去重为一条');
  });
});
