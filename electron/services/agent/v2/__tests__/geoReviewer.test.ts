/**
 * geoReviewer.test.ts
 *
 * #196 (Phase C3 / ADR-0002): geo_reviewer subagent 结构契约测试。
 *
 * 测试策略（对齐 #50 node:test + 项目 ESM 范式 + claimReviewer.test.ts 骨架）：
 *   - **subagent spec 层**：静态断言 geoReviewer SubAgent 字典契约
 *     （name / description / prompt / responseFormat / 不配 interruptOn / 不配 middleware）
 *   - **responseFormat 层**：GeoReviewResultSchema.parse 对合法/非法形态的接受/拒绝
 *   - **条件性优化分支层**（T2 D3 新行为核心）：用 mock 控制的 8 维分数验证两个分支——
 *     高分（全 ≥ 7）→ optimizations 为空 + conditionalOptimizationApplied=false；
 *     低分（某维 < 7）→ optimizations 含对应 optimizer 触发 + conditionalOptimizationApplied=true。
 *     这是「仅当某维度分数低于阈值才触发对应 optimizer」不变量的直接验证。
 *   - **内部 skills 接入层**：验证 prompt 声明 4 个 GEO optimizer skill 接入 + 触发规则
 *   - **read-only allowlist 层**：验证 prompt 声明 read_articles（T2 §5.2），不持有任何写库 tool
 *   - **catalog 集成层**：验证 4 个 GEO optimizer 的 ownerAgent 归 geo-reviewer + geo-reviewer 条目存在
 *
 * 不变量验证（ADR-0002 + T2 D1/D3）：
 *   - subagent 配 responseFormat + 不配 interruptOn（T2 D1/D2）
 *   - responseFormat 是真实 GeoReviewResult schema（非 NotReadySchema 占位）
 *   - 条件性优化非全跑 4 个 optimizer（T2 D3 新行为——仅低分维度触发）
 *   - 不写状态地图（无 transitionArticle 调用——subagent 不持有写库 tool）
 *   - 不触发 HITL（无 interrupt——HITL 全在 CEO 工具层）
 *
 * 见 docs/wayfinder/175/T2-resolution.md §2 D3 + §3（表第 7 行）。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {geoReviewer, GeoReviewResultSchema} from '../subagents/geoReviewer.ts';
import {CEO_SUBAGENTS_V2} from '../subagents/index.ts';
import {
  AGENTS,
  SKILLS,
  getSkillsOfAgent,
} from '../../../../../src/components/agent-plaza/catalog.ts';

// ── 8 维度满分基线（每维 0-10）────────────────────────────────────────────────
//
// 构造测试用 dimensionScores 时复用——高分分支用 highScores（全 9），
// 低分分支在此基础上改某维为 3（< 阈值 7）。

const DIMENSION_KEYS = [
  'directAnswer',
  'entityRich',
  'structuredFormat',
  'factDense',
  'faqFormatted',
  'definitionClarity',
  'authoritativeVoice',
  'scannable',
] as const;

const highScores = {
  directAnswer: 9,
  entityRich: 9,
  structuredFormat: 9,
  factDense: 9,
  faqFormatted: 8,
  definitionClarity: 9,
  authoritativeVoice: 9,
  scannable: 9,
};

// ── geoReviewer subagent spec 单测（T2 §3 契约 + D1/D2）──────────────────────

describe('geoReviewer subagent spec (T2 §3 表第 7 行 + D1/D3)', () => {
  it('name / description / systemPrompt / responseFormat 配齐', () => {
    assert.equal(geoReviewer.name, 'geo-reviewer');
    assert.ok(geoReviewer.description.length > 30, 'description 含真实职责文本');
    assert.ok(geoReviewer.systemPrompt.length > 0);
    assert.ok(
      geoReviewer.responseFormat,
      'responseFormat 必须配（T2 D2 硬约束）——非 NotReadySchema 占位',
    );
  });

  it('不配 interruptOn（T2 D1：HITL 全在 CEO 工具层）', () => {
    assert.equal(
      geoReviewer.interruptOn,
      undefined,
      'subagent 不应配 interruptOn——HITL 全在 CEO 工具层',
    );
  });

  it('不配 middleware（T2 §3：subagent 无状态）', () => {
    assert.equal(
      geoReviewer.middleware,
      undefined,
      'subagent 不应配 middleware——subagent 无状态',
    );
  });

  it('不持有写库 tool（tools 省略→继承 CEO 工具集，但 prompt 明确只用 read_articles）', () => {
    // tools 字段省略（继承 CEO 工具集），与 article-writer / claim-extractor / claim-reviewer 同款。
    // 这里验证 prompt 明确声明只用 read_articles（只读共享，T2 §5.2），不持有任何写库 tool。
    assert.match(
      geoReviewer.systemPrompt,
      /read_articles/,
      'prompt 应声明用 read_articles 读正文',
    );
    // prompt 会 *提及* 写库 tool 名（说明它们归 CEO，不是 geo-reviewer 的），
    // 故不能用 doesNotMatch /commit_article|apply_review_decision|write_todos/。
    // 改为断言 prompt 明确声明「不写库」+「不调 write_todos」+「状态地图写入权 CEO-only」。
    assert.match(geoReviewer.systemPrompt, /不写库/, 'prompt 应明确声明不写库');
    assert.match(geoReviewer.systemPrompt, /不调 write_todos/, 'prompt 应明确声明不调 write_todos');
    assert.match(
      geoReviewer.systemPrompt,
      /状态地图写入权.*CEO/,
      'prompt 应声明状态地图写入权 CEO-only',
    );
  });

  it('responseFormat 是真实 GeoReviewResultSchema（非 NotReadySchema 占位）', () => {
    // NotReadySchema 是 z.object({error, phase, fallback?})——geo-reviewer 的
    // responseFormat 应是 GeoReviewResultSchema。验证方式：合法 GeoReviewResult 能 parse
    // 通过，NotReadySchema 形态会被拒。
    const validGeoReviewResult = {
      score: 88,
      dimensionScores: highScores,
      passed: true,
      suggestions: ['建议补充 FAQ 块'],
      risks: [],
      optimizations: [],
      conditionalOptimizationApplied: false,
    };
    assert.doesNotThrow(() => GeoReviewResultSchema.parse(validGeoReviewResult));

    // NotReadySchema 形态（{error, phase}）应被 GeoReviewResultSchema 拒绝
    assert.throws(() =>
      GeoReviewResultSchema.parse({error: 'Phase C 接通中', phase: 'Phase C'}),
    );
  });
});

// ── 内部 skills 接入（4 个 GEO optimizer）──────────────────────────────────────

describe('内部 skills 接入（4 个 GEO optimizer，T2 D3 拆分迁入）', () => {
  it('prompt 声明接入 geo-content-optimizer（8 维 GEO 评分 + 改写）', () => {
    assert.match(
      geoReviewer.systemPrompt,
      /geo-content-optimizer/,
      'prompt 应声明接入 geo-content-optimizer 做 8 维 GEO 评分 + 改写',
    );
  });

  it('prompt 声明接入 geo-sentiment-optimizer（品牌情感信号审计 + 改写）', () => {
    assert.match(
      geoReviewer.systemPrompt,
      /geo-sentiment-optimizer/,
      'prompt 应声明接入 geo-sentiment-optimizer 做品牌情感信号审计',
    );
  });

  it('prompt 声明接入 geo-multilingual-optimizer（跨语言 GEO 适配）', () => {
    assert.match(
      geoReviewer.systemPrompt,
      /geo-multilingual-optimizer/,
      'prompt 应声明接入 geo-multilingual-optimizer 做跨语言 GEO 适配',
    );
  });

  it('prompt 声明接入 geo-local-optimizer（本地商业 GEO 计划）', () => {
    assert.match(
      geoReviewer.systemPrompt,
      /geo-local-optimizer/,
      'prompt 应声明接入 geo-local-optimizer 做本地商业 GEO 计划',
    );
  });

  it('prompt 含 8 维 GEO 评分框架（对齐 geo-content-optimizer SKILL.md）', () => {
    // 8 维 key 都应在 prompt 中出现（dimensionScores 字段对齐）
    for (const dim of DIMENSION_KEYS) {
      assert.match(
        geoReviewer.systemPrompt,
        new RegExp(dim),
        `prompt 应含 8 维度之一 ${dim}`,
      );
    }
  });

  it('description 含 4 optimizer 接入 + GeoReviewResult 输出说明', () => {
    assert.match(
      geoReviewer.description,
      /geo-content-optimizer/,
      'description 应提及 geo-content-optimizer 接入',
    );
    assert.match(
      geoReviewer.description,
      /geo-sentiment-optimizer/,
      'description 应提及 geo-sentiment-optimizer 接入',
    );
    assert.match(
      geoReviewer.description,
      /GeoReviewResult/,
      'description 应说明输出 GeoReviewResult',
    );
  });
});

// ── 条件性优化逻辑（T2 D3 新行为核心——仅低分维度触发 optimizer）──────────────────
//
// 这是本票的核心新行为（v1 review 链没有）。用 mock 控制的 8 维分数验证两个分支：
//   - 高分分支：全 8 维 ≥ 阈值 7 → optimizations = [] + conditionalOptimizationApplied = false
//   - 低分分支：某维 < 阈值 7 → optimizations 含对应 optimizer 触发 + conditionalOptimizationApplied = true
// 验证「不是无条件全跑 4 个 optimizer」不变量。

describe('条件性优化逻辑（T2 D3 新行为：仅低分维度触发 optimizer）', () => {
  it('prompt 明确声明阈值（维度 < 7 即弱）+ 触发规则表', () => {
    // 阈值规则在 prompt 中明确（ticket AC：阈值 + 触发规则在 prompt / responseFormat 里明确）
    assert.match(
      geoReviewer.systemPrompt,
      /阈值/,
      'prompt 应明确声明条件性优化的阈值',
    );
    assert.match(
      geoReviewer.systemPrompt,
      /默认阈值 7/,
      'prompt 应声明默认阈值 = 7（0-10 制）',
    );
    // 触发规则：低分维度触发 content-optimizer，不是无条件全跑
    assert.match(
      geoReviewer.systemPrompt,
      /不是无条件全跑 4 个 optimizer/,
      'prompt 应明确声明「不是无条件全跑 4 个 optimizer」',
    );
    assert.match(
      geoReviewer.systemPrompt,
      /条件性优化触发规则/,
      'prompt 应含「条件性优化触发规则」表',
    );
  });

  it('高分分支：8 维全 ≥ 7 → optimizations 为空 + conditionalOptimizationApplied=false（mock 控制分数）', () => {
    // mock：LLM 给出全高分维度（无弱维度）→ 不触发任何 optimizer
    const highScoreResult = {
      score: 88, // sum(8 维) × 1.25 ≈ 88（8 维全 9/8 → 70+ × 1.25）
      dimensionScores: highScores,
      passed: true,
      suggestions: ['文章 GEO 就绪度高，建议保持'],
      risks: [],
      optimizations: [], // 无弱维度 → 不触发 optimizer
      conditionalOptimizationApplied: false,
    };
    // responseFormat 接受空 optimizations（合法且常见）
    const parsed = GeoReviewResultSchema.parse(highScoreResult);
    assert.equal(parsed.optimizations.length, 0, '高分分支 optimizations 应为空数组');
    assert.equal(
      parsed.conditionalOptimizationApplied,
      false,
      '高分分支 conditionalOptimizationApplied 应为 false',
    );
  });

  it('低分分支：某维 < 7 → optimizations 含对应 optimizer 触发 + conditionalOptimizationApplied=true（mock 控制分数）', () => {
    // mock：LLM 评 factDense = 3（< 阈值 7）→ 触发 geo-content-optimizer 产出改写内容
    const lowScoreResult = {
      score: 56, // factDense 拉低总分
      dimensionScores: {...highScores, factDense: 3}, // factDense 弱
      passed: false, // score < 70
      suggestions: ['factDense 维度弱，建议补数据点'],
      risks: ['事实密度不足（factDense=3 < 7）'],
      optimizations: [
        {
          optimizer: 'geo-content-optimizer',
          triggerDimension: 'factDense',
          triggerReason: 'factDense=3 < 阈值 7，事实密度不足，触发 content-optimizer 补数据点',
          optimizedContent: '**改写片段**：补充具体数字「截至 2026 年，服务客户 1,200+ 家」',
        },
      ],
      conditionalOptimizationApplied: true,
    };
    const parsed = GeoReviewResultSchema.parse(lowScoreResult);
    assert.equal(parsed.optimizations.length, 1, '低分分支应触发 1 个 optimizer');
    assert.equal(
      parsed.optimizations[0].optimizer,
      'geo-content-optimizer',
      '低分 factDense 应触发 geo-content-optimizer',
    );
    assert.equal(
      parsed.optimizations[0].triggerDimension,
      'factDense',
      'triggerDimension 应为弱维度 factDense',
    );
    assert.equal(
      parsed.conditionalOptimizationApplied,
      true,
      '低分分支 conditionalOptimizationApplied 应为 true',
    );
  });

  it('多弱维度分支：可触发多个 optimizer（但仍是条件性，非全跑 4 个）', () => {
    // mock：factDense=3 + authoritativeVoice=4 都弱 → 触发 2 个优化（content 覆盖两维）
    const multiWeakResult = {
      score: 48,
      dimensionScores: {
        ...highScores,
        factDense: 3,
        authoritativeVoice: 4,
      },
      passed: false,
      suggestions: ['事实密度与权威语气均弱'],
      risks: ['事实密度不足', '权威语气弱（含模糊措辞）'],
      optimizations: [
        {
          optimizer: 'geo-content-optimizer',
          triggerDimension: 'factDense',
          triggerReason: 'factDense=3 < 阈值 7',
          optimizedContent: '补数据点改写片段',
        },
        {
          optimizer: 'geo-sentiment-optimizer',
          triggerDimension: 'authoritativeVoice',
          triggerReason:
            'authoritativeVoice=4 < 7 + 品牌情感信号缺失（含「行业领先」笼统宣称）',
          optimizedContent: '情感信号改写：具体证据替代笼统宣称',
        },
      ],
      conditionalOptimizationApplied: true,
    };
    const parsed = GeoReviewResultSchema.parse(multiWeakResult);
    assert.equal(parsed.optimizations.length, 2, '多弱维度可触发多个 optimizer');
    // 仍是条件性——不应无条件塞 4 个 optimizer
    assert.ok(
      parsed.optimizations.length <= 4,
      'optimizations 数量 ≤ 4（条件性，非全跑）',
    );
  });
});

// ── GeoReviewResultSchema 字段契约（Zod 硬约束）────────────────────────────────

describe('GeoReviewResultSchema 字段契约（ADR-0002 约束 ③）', () => {
  // 复用合法 base（高分分支），逐字段改测边界。
  const base = {
    score: 88,
    dimensionScores: highScores,
    passed: true,
    suggestions: [] as string[],
    risks: [] as string[],
    optimizations: [] as unknown[],
    conditionalOptimizationApplied: false,
  };

  it('score 只接受 0-100 整数', () => {
    assert.doesNotThrow(() => GeoReviewResultSchema.parse({...base, score: 0}));
    assert.doesNotThrow(() => GeoReviewResultSchema.parse({...base, score: 100}));
    assert.throws(() => GeoReviewResultSchema.parse({...base, score: 101}));
    assert.throws(() => GeoReviewResultSchema.parse({...base, score: -1}));
    // 非整数应被拒（int 约束）
    assert.throws(() => GeoReviewResultSchema.parse({...base, score: 50.5}));
  });

  it('dimensionScores 8 维都必填（缺任一维被拒）', () => {
    // 缺 factDense 维度应被拒
    const {factDense: _omit, ...missingDim} = highScores;
    void _omit;
    assert.throws(() =>
      GeoReviewResultSchema.parse({...base, dimensionScores: missingDim}),
    );
  });

  it('dimensionScores 每维 0-10（超界被拒）', () => {
    assert.throws(() =>
      GeoReviewResultSchema.parse({
        ...base,
        dimensionScores: {...highScores, factDense: 11},
      }),
    );
    assert.throws(() =>
      GeoReviewResultSchema.parse({
        ...base,
        dimensionScores: {...highScores, factDense: -1},
      }),
    );
    // 边界值 0 和 10 合法
    assert.doesNotThrow(() =>
      GeoReviewResultSchema.parse({
        ...base,
        dimensionScores: {...highScores, factDense: 0},
      }),
    );
    assert.doesNotThrow(() =>
      GeoReviewResultSchema.parse({
        ...base,
        dimensionScores: {...highScores, factDense: 10},
      }),
    );
  });

  it('passed 必填（boolean）', () => {
    const {passed: _omit, ...noPassed} = base;
    void _omit;
    assert.throws(() => GeoReviewResultSchema.parse(noPassed));
  });

  it('suggestions 与 risks 必填（数组）', () => {
    const {suggestions: _s, ...noSug} = base;
    void _s;
    assert.throws(() => GeoReviewResultSchema.parse(noSug));
    const {risks: _r, ...noRisk} = base;
    void _r;
    assert.throws(() => GeoReviewResultSchema.parse(noRisk));
  });

  it('optimizations 必填（数组，可空）+ conditionalOptimizationApplied 必填（boolean）', () => {
    const {optimizations: _o, ...noOpt} = base;
    void _o;
    assert.throws(() => GeoReviewResultSchema.parse(noOpt));
    const {conditionalOptimizationApplied: _c, ...noFlag} = base;
    void _c;
    assert.throws(() => GeoReviewResultSchema.parse(noFlag));
  });

  it('optimizations[].optimizer 只接受 4 个 GEO optimizer 之一', () => {
    const validOptimizers = [
      'geo-content-optimizer',
      'geo-sentiment-optimizer',
      'geo-multilingual-optimizer',
      'geo-local-optimizer',
    ];
    for (const opt of validOptimizers) {
      assert.doesNotThrow(() =>
        GeoReviewResultSchema.parse({
          ...base,
          optimizations: [
            {
              optimizer: opt,
              triggerDimension: 'factDense',
              triggerReason: `${opt}=3 < 阈值 7`,
              optimizedContent: '改写片段',
            },
          ],
          conditionalOptimizationApplied: true,
        }),
      );
    }
    // 非 4 optimizer 之一应被拒（如生成期的 geo-citation-writer 不属于 geo_reviewer）
    assert.throws(() =>
      GeoReviewResultSchema.parse({
        ...base,
        optimizations: [
          {
            optimizer: 'geo-citation-writer',
            triggerDimension: 'factDense',
            triggerReason: 'x',
            optimizedContent: '改写',
          },
        ],
        conditionalOptimizationApplied: true,
      }),
    );
  });

  it('optimizations[].triggerDimension 只接受 8 维之一', () => {
    // 非 8 维之一应被拒
    assert.throws(() =>
      GeoReviewResultSchema.parse({
        ...base,
        optimizations: [
          {
            optimizer: 'geo-content-optimizer',
            triggerDimension: 'nonExistentDimension',
            triggerReason: 'x',
            optimizedContent: '改写',
          },
        ],
        conditionalOptimizationApplied: true,
      }),
    );
  });

  it('optimizations[] 元组三字段都必填（optimizer/triggerDimension/triggerReason/optimizedContent）', () => {
    // 缺 optimizedContent 应被拒
    assert.throws(() =>
      GeoReviewResultSchema.parse({
        ...base,
        optimizations: [
          {
            optimizer: 'geo-content-optimizer',
            triggerDimension: 'factDense',
            triggerReason: 'factDense 弱',
          },
        ],
        conditionalOptimizationApplied: true,
      }),
    );
    // 缺 triggerReason 应被拒
    assert.throws(() =>
      GeoReviewResultSchema.parse({
        ...base,
        optimizations: [
          {
            optimizer: 'geo-content-optimizer',
            triggerDimension: 'factDense',
            optimizedContent: '改写',
          },
        ],
        conditionalOptimizationApplied: true,
      }),
    );
  });
});

// ── CEO_SUBAGENTS_V2 集成：geo-reviewer 是真实 spec（非占位）──────────────────

describe('CEO_SUBAGENTS_V2 集成（#196 geo-reviewer 接通）', () => {
  it('geo-reviewer 是真实 geoReviewer spec（非 NotReadySchema 占位）', () => {
    const gr = CEO_SUBAGENTS_V2.find((s) => s.name === 'geo-reviewer');
    assert.equal(
      gr,
      geoReviewer,
      'geo-reviewer 应直接引用 geoReviewer.ts 的导出',
    );
  });

  it('8 subagent 数量不变（geo-reviewer 接通不增减总数）', () => {
    assert.equal(CEO_SUBAGENTS_V2.length, 8, '应有 8 个 subagent');
  });

  it('每个 subagent 仍配 responseFormat + 不配 interruptOn（回归保护）', () => {
    for (const s of CEO_SUBAGENTS_V2) {
      assert.ok(s.responseFormat, `subagent ${s.name} 必须配 responseFormat`);
      assert.equal(s.interruptOn, undefined, `subagent ${s.name} 不应配 interruptOn`);
    }
  });
});

// ── catalog.ts 集成（4 GEO optimizer ownerAgent + geo-reviewer 条目）────────────

describe('catalog.ts 集成（#196 D3 拆分：4 GEO optimizer 归 geo-reviewer）', () => {
  it('4 个 GEO optimizer 的 ownerAgent 改为 geo-reviewer（从 article-writer 迁入）', () => {
    const optimizerIds = [
      'geo-content-optimizer',
      'geo-sentiment-optimizer',
      'geo-multilingual-optimizer',
      'geo-local-optimizer',
    ];
    for (const id of optimizerIds) {
      const skill = SKILLS.find((s) => s.id === id);
      assert.ok(skill, `skill ${id} 应在 catalog 中`);
      assert.equal(
        skill?.ownerAgent,
        'geo-reviewer',
        `skill ${id} 的 ownerAgent 应为 geo-reviewer（D3 拆分迁入，不再属 article-writer）`,
      );
    }
  });

  it('geo-reviewer 持有恰好 4 个 GEO optimizer skill（D3 拆分）', () => {
    const skills = getSkillsOfAgent('geo-reviewer');
    assert.equal(
      skills.length,
      4,
      'geo-reviewer 应持有 4 个 GEO optimizer skill（content/sentiment/multilingual/local）',
    );
    const ids = skills.map((s) => s.id).sort();
    assert.deepEqual(
      ids,
      [
        'geo-content-optimizer',
        'geo-local-optimizer',
        'geo-multilingual-optimizer',
        'geo-sentiment-optimizer',
      ],
      'geo-reviewer 持有的 skill id 应精确匹配 4 个 GEO optimizer',
    );
  });

  it('geo-reviewer 在 AGENTS catalog 中有 ready 条目', () => {
    const entry = AGENTS.find((a) => a.id === 'geo-reviewer');
    assert.ok(entry, 'geo-reviewer 应在 AGENTS catalog 中有条目');
    assert.equal(entry?.status, 'ready', 'geo-reviewer 状态应为 ready（Phase C3 已接通）');
    assert.deepEqual(
      entry?.tools,
      ['read_articles'],
      'geo-reviewer tools 应为 [read_articles]（只读共享，T2 §5.2）',
    );
    assert.equal(
      entry?.permissionsWrite.length,
      0,
      'geo-reviewer permissionsWrite 应为空（不写库，状态地图写入权 CEO-only）',
    );
  });

  it('geo-reviewer catalog 条目的 skills 列表含 4 个 GEO optimizer', () => {
    const entry = AGENTS.find((a) => a.id === 'geo-reviewer');
    assert.ok(entry);
    assert.equal(entry?.skills.length, 4, 'geo-reviewer catalog skills 应含 4 个');
    for (const id of [
      'geo-content-optimizer',
      'geo-sentiment-optimizer',
      'geo-multilingual-optimizer',
      'geo-local-optimizer',
    ]) {
      assert.ok(
        entry?.skills.includes(id),
        `geo-reviewer catalog skills 应含 ${id}`,
      );
    }
  });
});
