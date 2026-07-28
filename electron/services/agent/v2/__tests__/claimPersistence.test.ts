/**
 * claimPersistence.test.ts
 *
 * #199 (Phase C 补丁 / ADR-0002 约束 ① CEO-only writes): persist_claims + read_claims
 * 两个 CEO 工具的结构契约 + 工具体单元测试。
 *
 * 测试策略（对齐 #50 node:test + 项目 ESM 范式 + ceoAgentV2.test.ts 骨架）：
 *   - **executePersistClaims 层**：mock db（控制 DELETE SQL）+ 间接引用 mock
 *     （createClaims / getArtifactById）验证先删后插 + idempotent + position/
 *     contentCategory 被丢 + artifact 不存在抛错
 *   - **executeReadClaims 层**：间接引用 mock（getClaimsWithSources）验证 camelCase
 *     形状 + sources 嵌套
 *   - **结构断言层**：persist_claims 在 HITL_MAP（用 __getHITLMap）、read_claims 不在；
 *     两 tool 都在 CEO_TOOLS_V2
 *   - **schema 字段契约层**：通过 persistClaimsTool.schema / readClaimsTool.schema（Zod）
 *     验证必填 / 枚举 / 边界（schema 不导出——pure-seam 模式，经 tool.schema 间接访问）
 *
 * 间接引用 mock 用 `__setClaimPersistenceRepos` / `__resetClaimPersistenceRepos`
 * （对齐 ceoPromptCache.ts 的 `__setCeoAgentMdReader` 既有 `__set` 命名惯例）。
 *
 * 见 docs/wayfinder/175 + 票 #199。
 */

import {describe, it, afterEach, beforeEach} from 'node:test';
import assert from 'node:assert/strict';

import {
  executePersistClaims,
  executeReadClaims,
  persistClaimsTool,
  readClaimsTool,
  __setClaimPersistenceRepos,
  __resetClaimPersistenceRepos,
} from '../tools/claimPersistence.ts';
import {CEO_TOOLS_V2} from '../tools/ceoToolsV2.ts';
import {__getHITLMap} from '../ceoAgentV2.ts';
import type {getDb} from '../../../../db/connection.ts';

// ── 测试辅助：mock db + 间接引用 ──────────────────────────────────────────────

type Db = ReturnType<typeof getDb>;

/**
 * 最小 mock db——只记录 executePersistClaims 直接发的 DELETE SQL。
 *
 * executePersistClaims 的 dbOverride 只用于 `db.prepare('DELETE FROM article_claims...')`；
 * getArtifactById / createClaims 走间接引用（测试用 __setClaimPersistenceRepos 替换）。
 */
function makeMockDb() {
  const deleteCalls: Array<{sql: string; args: unknown[]}> = [];
  const runCalls: Array<{sql: string; args: unknown[]}> = [];
  const db = {
    prepare(sql: string) {
      return {
        get: (..._args: unknown[]) => undefined,
        all: (..._args: unknown[]) => [],
        run: (...args: unknown[]) => {
          runCalls.push({sql, args});
          if (/DELETE FROM article_claims/i.test(sql)) {
            deleteCalls.push({sql, args});
          }
          return {lastInsertRowid: 0, changes: 1};
        },
      };
    },
    transaction:
      <TArgs extends unknown[], TReturn>(fn: (...a: TArgs) => TReturn) =>
      (...a: TArgs) =>
        fn(...a),
  } as unknown as Db;
  return {db, deleteCalls, runCalls};
}

/** 间接引用 mock 工厂——捕获 createClaims 入参 + 控制 getArtifactById 返回。 */
function makeMockRepos(opts: {
  artifact?: {id: number; project_id: number} | undefined;
  claimsRows?: Array<{
    id: number;
    artifact_id: number;
    claim_text: string;
    claim_type: string;
    risk_level: string;
    review_status: string;
    sources: Array<{
      id: number;
      claim_id: number;
      source_type: string;
      source_id: string;
      source_quote: string | null;
      confidence: number | null;
    }>;
  }>;
} = {}) {
  let createCalls: Array<{
    artifactId: number;
    projectId: number;
    claims: unknown[];
  }> = [];
  const getArtifactByIdCalls: number[] = [];

  const mockRepos = {
    getArtifactById: (artifactId: number) => {
      getArtifactByIdCalls.push(artifactId);
      return opts.artifact;
    },
    createClaims: (
      artifactId: number,
      projectId: number,
      claims: unknown[],
    ) => {
      createCalls.push({artifactId, projectId, claims});
    },
    getClaimsWithSources: (_artifactId: number) => opts.claimsRows ?? [],
    // 测试 mock 返回部分形状（AgentArtifact / ArticleClaim 的子集）——
    // __setClaimPersistenceRepos 的 override 类型严格要求完整 repo 签名，故这里 cast
    // any 注入（mock 只验证调用契约，不需完整 domain 行形状）。
  } as any;
  return {
    mockRepos,
    createCalls: () => createCalls,
    getArtifactByIdCalls: () => getArtifactByIdCalls,
    reset: () => {
      createCalls = [];
    },
  };
}

// ── beforeEach / afterEach：每个 it 后恢复间接引用，防跨用例泄漏 ────────────────

beforeEach(() => {
  // noop——占位让 afterEach 对称（间接引用在每个 it 内显式 set）。
});

afterEach(() => {
  __resetClaimPersistenceRepos();
});

// ── executePersistClaims 单测 ─────────────────────────────────────────────────

describe('executePersistClaims 工具体落盘（#199 先删后插 idempotent）', () => {
  it('先 DELETE FROM article_claims WHERE artifact_id=? 后 createClaims（先删后插）', () => {
    const {db, deleteCalls, runCalls} = makeMockDb();
    const {mockRepos, createCalls} = makeMockRepos({
      artifact: {id: 100, project_id: 7},
    });
    __setClaimPersistenceRepos(mockRepos);

    const claims = [
      {
        claimText: '小鲸 AI 是国产工具',
        claimType: 'fact' as const,
        riskLevel: 'low' as const,
        sources: [
          {sourceType: 'fact' as const, sourceId: 42, confidence: 0.9},
        ],
      },
    ];

    const result = executePersistClaims({artifactId: 100, claims}, db);

    // DELETE SQL 被跑（先删）
    assert.equal(deleteCalls.length, 1, '应跑一次 DELETE FROM article_claims');
    assert.match(
      deleteCalls[0].sql,
      /DELETE FROM article_claims WHERE artifact_id = \?/i,
    );
    assert.equal(deleteCalls[0].args[0], 100, 'DELETE 的 artifactId 参数 = 100');

    // DELETE 在 createClaims 之前（先删后插顺序）——DELETE 的 runCalls 索引应 < 任意后续写
    // （createClaims 走间接引用不进 runCalls，但 DELETE 必是 runCalls[0]）
    assert.equal(runCalls[0].sql, deleteCalls[0].sql, '第一条 run 是 DELETE');

    // createClaims 被调一次（后插）
    assert.equal(createCalls().length, 1, 'createClaims 应被调一次');
    assert.equal(createCalls()[0].artifactId, 100);
    assert.equal(createCalls()[0].projectId, 7);

    // 返回值
    assert.deepEqual(result, {
      artifactId: 100,
      projectId: 7,
      claimCount: 1,
      sourceCount: 1,
    });
  });

  it('idempotent：连续两次都先删后插（第二次也跑 DELETE）', () => {
    const {db, deleteCalls} = makeMockDb();
    const {mockRepos} = makeMockRepos({
      artifact: {id: 200, project_id: 9},
    });
    __setClaimPersistenceRepos(mockRepos);

    const claims = [
      {
        claimText: 'claim A',
        claimType: 'fact' as const,
        riskLevel: 'low' as const,
        sources: [],
      },
    ];

    executePersistClaims({artifactId: 200, claims}, db);
    executePersistClaims({artifactId: 200, claims}, db);

    // 两次都跑 DELETE（idempotent 的关键——不依赖 createClaims 去重）
    assert.equal(deleteCalls.length, 2, '两次 persist 应跑两次 DELETE');
    assert.equal(deleteCalls[0].args[0], 200);
    assert.equal(deleteCalls[1].args[0], 200);
  });

  it('position + contentCategory 被丢（schema 剥离，createClaims 收到的对象无这俩字段）', () => {
    // executePersistClaims 的 ClaimInputSchema 不含 position + contentCategory。
    // tool() wrapper 的 schema 在 LLM 调用路径上校验 + 剥离未知字段（Zod 默认 strip 行为，
    // 非 strict throw——langchain tool() 包装后 schema 也保持 strip）。本测试验证：
    // 经 persistClaimsTool.schema.parse 后，claim 对象只剩 claimText/claimType/
    // riskLevel/sources，position + contentCategory 被剥离（不会落盘——article_claims 无对应列）。
    const claimsWithExtra = [
      {
        claimText: 'claim 带额外字段',
        claimType: 'opinion' as const,
        riskLevel: 'medium' as const,
        sources: [],
        // 这俩是 ParsedClaim 的额外字段，ClaimInputSchema 不收——模拟 claim_extractor 多传
        position: 1,
        contentCategory: 'numeric-statistic' as const,
      },
    ];

    const parsed = persistClaimsTool.schema.parse({
      artifactId: 300,
      claims: claimsWithExtra,
    }) as {artifactId: number; claims: Array<Record<string, unknown>>};

    // position + contentCategory 被剥离（strip）——不进 createClaims
    assert.equal(
      (parsed.claims[0] as Record<string, unknown>).position,
      undefined,
      'position 应被 schema 剥离',
    );
    assert.equal(
      (parsed.claims[0] as Record<string, unknown>).contentCategory,
      undefined,
      'contentCategory 应被 schema 剥离',
    );
    // 契约字段保留
    assert.equal(parsed.claims[0].claimText, 'claim 带额外字段');
    assert.equal(parsed.claims[0].claimType, 'opinion');
    assert.equal(parsed.claims[0].riskLevel, 'medium');
    assert.deepEqual(parsed.claims[0].sources, []);
  });

  it('artifact 不存在（getArtifactById 返回 undefined）抛错', () => {
    const {db} = makeMockDb();
    const {mockRepos} = makeMockRepos({artifact: undefined});
    __setClaimPersistenceRepos(mockRepos);

    assert.throws(
      () =>
        executePersistClaims(
          {artifactId: 999, claims: []},
          db,
        ),
      /artifact 999 不存在/,
      'artifact 不存在应抛错',
    );
  });

  it('sourceCount 正确统计（多 claim 多 source）', () => {
    const {db} = makeMockDb();
    const {mockRepos} = makeMockRepos({
      artifact: {id: 400, project_id: 3},
    });
    __setClaimPersistenceRepos(mockRepos);

    const result = executePersistClaims(
      {
        artifactId: 400,
        claims: [
          {
            claimText: 'c1',
            claimType: 'fact' as const,
            riskLevel: 'low' as const,
            sources: [
              {sourceType: 'fact' as const, sourceId: 1},
              {sourceType: 'chunk' as const, sourceId: 2},
            ],
          },
          {
            claimText: 'c2',
            claimType: 'opinion' as const,
            riskLevel: 'high' as const,
            sources: [{sourceType: 'fact' as const, sourceId: 3}],
          },
        ],
      },
      db,
    );

    assert.equal(result.claimCount, 2);
    assert.equal(result.sourceCount, 3, '2 + 1 = 3 sources');
  });

  it('getArtifactById 拿 projectId 透传给 createClaims', () => {
    const {db} = makeMockDb();
    const {mockRepos, createCalls, getArtifactByIdCalls} = makeMockRepos({
      artifact: {id: 500, project_id: 88},
    });
    __setClaimPersistenceRepos(mockRepos);

    executePersistClaims(
      {artifactId: 500, claims: []},
      db,
    );

    assert.deepEqual(getArtifactByIdCalls(), [500], 'getArtifactById 被 artifactId=500 调一次');
    assert.equal(createCalls()[0].projectId, 88, 'projectId 透传自 artifact.project_id');
  });
});

// ── executeReadClaims 单测 ────────────────────────────────────────────────────

describe('executeReadClaims 工具体读回（#199 camelCase 映射）', () => {
  it('返回 camelCase 形状 + sources 嵌套正确', () => {
    const {mockRepos} = makeMockRepos({
      claimsRows: [
        {
          id: 11,
          artifact_id: 100,
          claim_text: '小鲸是国产',
          claim_type: 'fact',
          risk_level: 'low',
          review_status: 'pending',
          sources: [
            {
              id: 111,
              claim_id: 11,
              source_type: 'fact',
              source_id: '42',
              source_quote: '原文片段',
              confidence: 0.85,
            },
            {
              id: 112,
              claim_id: 11,
              source_type: 'chunk',
              source_id: '7',
              source_quote: null,
              confidence: null,
            },
          ],
        },
      ],
    });
    __setClaimPersistenceRepos(mockRepos);

    const result = executeReadClaims({artifactId: 100});

    assert.equal(result.artifactId, 100);
    assert.equal(result.claims.length, 1);
    const claim = result.claims[0];
    assert.equal(claim.id, 11);
    assert.equal(claim.claimText, '小鲸是国产', 'claim_text → claimText');
    assert.equal(claim.claimType, 'fact', 'claim_type → claimType');
    assert.equal(claim.riskLevel, 'low', 'risk_level → riskLevel');
    assert.equal(claim.reviewStatus, 'pending', 'review_status → reviewStatus');

    assert.equal(claim.sources.length, 2);
    assert.equal(claim.sources[0].sourceType, 'fact', 'source_type → sourceType');
    assert.equal(claim.sources[0].sourceId, 42, 'source_id (TEXT "42") → number 42');
    assert.equal(claim.sources[0].sourceQuote, '原文片段', 'source_quote → sourceQuote');
    assert.equal(claim.sources[0].confidence, 0.85, 'confidence null/number 透传');
    // null → undefined
    assert.equal(claim.sources[1].sourceQuote, undefined, 'source_quote null → undefined');
    assert.equal(claim.sources[1].confidence, undefined, 'confidence null → undefined');
  });

  it('无 claim 返回空数组（非 null）', () => {
    const {mockRepos} = makeMockRepos({claimsRows: []});
    __setClaimPersistenceRepos(mockRepos);

    const result = executeReadClaims({artifactId: 999});
    assert.deepEqual(result, {artifactId: 999, claims: []});
  });
});

// ── 结构契约：HITL_MAP + CEO_TOOLS_V2 ──────────────────────────────────────────

describe('结构契约（#199 persist_claims 进 HITL_MAP / read_claims 不进）', () => {
  it('persist_claims 在 HITL_MAP（allowedDecisions: approve/reject）', () => {
    const map = __getHITLMap();
    const entry = map.persist_claims;
    assert.ok(entry, 'persist_claims 应在 HITL_MAP 内');
    assert.deepEqual(
      entry!.allowedDecisions,
      ['approve', 'reject'],
      'allowedDecisions 应是 approve/reject',
    );
  });

  it('persist_claims 的 description 函数反映 artifactId + claimCount + 先删后插', () => {
    const map = __getHITLMap();
    const desc = map.persist_claims.description({
      artifactId: 777,
      claims: [{}, {}, {}],
    });
    assert.match(desc, /777/, 'description 含 artifactId 777');
    assert.match(desc, /3 条 claim/, 'description 含 claimCount=3');
    assert.match(desc, /先删后插/, 'description 含先删后插语义');
  });

  it('read_claims 不在 HITL_MAP（纯读不 HITL）', () => {
    const map = __getHITLMap();
    assert.equal(
      map.read_claims,
      undefined,
      'read_claims 不应在 HITL_MAP 内（纯读）',
    );
  });

  it('persist_claims + read_claims 都在 CEO_TOOLS_V2', () => {
    const names = new Set(CEO_TOOLS_V2.map((t) => t.name));
    assert.ok(names.has('persist_claims'), 'persist_claims 应在 CEO_TOOLS_V2');
    assert.ok(names.has('read_claims'), 'read_claims 应在 CEO_TOOLS_V2');
  });

  it('CEO_TOOLS_V2 长度 = 22（20 + persist_claims + read_claims）', () => {
    assert.equal(CEO_TOOLS_V2.length, 22, '应有 22 个 tool');
  });

  it('read_claims 紧挨 read_articles（read 类区）', () => {
    const names = CEO_TOOLS_V2.map((t) => t.name);
    const readArticlesIdx = names.indexOf('read_articles');
    const readClaimsIdx = names.indexOf('read_claims');
    assert.notEqual(readArticlesIdx, -1);
    assert.notEqual(readClaimsIdx, -1);
    // read_claims 在 read 类区——与 read_articles 相邻（前后差 1）
    assert.ok(
      Math.abs(readClaimsIdx - readArticlesIdx) === 1,
      `read_claims 应紧挨 read_articles（idx 差 1，实际 read_articles=${readArticlesIdx}, read_claims=${readClaimsIdx}）`,
    );
  });

  it('persist_claims 紧挨 apply_review_decision（写库区）', () => {
    const names = CEO_TOOLS_V2.map((t) => t.name);
    const applyIdx = names.indexOf('apply_review_decision');
    const persistIdx = names.indexOf('persist_claims');
    assert.notEqual(applyIdx, -1);
    assert.notEqual(persistIdx, -1);
    assert.ok(
      Math.abs(persistIdx - applyIdx) === 1,
      `persist_claims 应紧挨 apply_review_decision（idx 差 1，实际 apply=${applyIdx}, persist=${persistIdx}）`,
    );
  });

  it('两 tool 都有 Zod schema（ADR-0002 约束 ③）', () => {
    assert.ok(persistClaimsTool.schema, 'persist_claims 必须有 schema');
    assert.ok(readClaimsTool.schema, 'read_claims 必须有 schema');
  });

  it('persist_claims description 带 ⚡ 标记（HITL）；read_claims 不带（纯读）', () => {
    assert.match(
      persistClaimsTool.description,
      /⚡/,
      'persist_claims description 应带 ⚡ HITL 标记',
    );
    assert.doesNotMatch(
      readClaimsTool.description,
      /⚡/,
      'read_claims description 不应带 ⚡（纯读不 HITL）',
    );
  });
});

// ── schema 字段契约（经 tool.schema Zod 间接访问）──────────────────────────────

describe('persistClaimsSchema 字段契约（Zod 硬约束）', () => {
  // 合法 base claim（整体通过），逐字段改测边界。
  const baseSource = {
    sourceType: 'fact' as const,
    sourceId: 1,
    sourceQuote: '原文',
    confidence: 0.5,
  };
  const baseClaim = {
    claimText: '合法 claim',
    claimType: 'fact' as const,
    riskLevel: 'low' as const,
    sources: [baseSource],
  };
  const base = {artifactId: 1, claims: [baseClaim]};

  it('合法输入通过', () => {
    assert.doesNotThrow(() => persistClaimsTool.schema.parse(base));
  });

  it('artifactId 必填且正整数', () => {
    const {artifactId: _omit, ...noId} = base;
    void _omit;
    assert.throws(() => persistClaimsTool.schema.parse(noId));
    assert.throws(() => persistClaimsTool.schema.parse({...base, artifactId: 0}));
    assert.throws(() => persistClaimsTool.schema.parse({...base, artifactId: -1}));
    assert.throws(() => persistClaimsTool.schema.parse({...base, artifactId: 1.5}));
  });

  it('claims 必填（数组）', () => {
    const {claims: _omit, ...noClaims} = base;
    void _omit;
    assert.throws(() => persistClaimsTool.schema.parse(noClaims));
  });

  it('claimText 必填 min 1', () => {
    assert.throws(() =>
      persistClaimsTool.schema.parse({
        ...base,
        claims: [{...baseClaim, claimText: ''}],
      }),
    );
  });

  it('claimType 只接受 fact/opinion/inference', () => {
    for (const valid of ['fact', 'opinion', 'inference']) {
      assert.doesNotThrow(() =>
        persistClaimsTool.schema.parse({
          ...base,
          claims: [{...baseClaim, claimType: valid}],
        }),
      );
    }
    assert.throws(() =>
      persistClaimsTool.schema.parse({
        ...base,
        claims: [{...baseClaim, claimType: 'verified'}],
      }),
    );
  });

  it('riskLevel 只接受 low/medium/high', () => {
    for (const valid of ['low', 'medium', 'high']) {
      assert.doesNotThrow(() =>
        persistClaimsTool.schema.parse({
          ...base,
          claims: [{...baseClaim, riskLevel: valid}],
        }),
      );
    }
    assert.throws(() =>
      persistClaimsTool.schema.parse({
        ...base,
        claims: [{...baseClaim, riskLevel: 'critical'}],
      }),
    );
  });

  it('sourceType 只接受 fact/chunk', () => {
    assert.doesNotThrow(() =>
      persistClaimsTool.schema.parse({
        ...base,
        claims: [{...baseClaim, sources: [{...baseSource, sourceType: 'chunk'}]}],
      }),
    );
    assert.throws(() =>
      persistClaimsTool.schema.parse({
        ...base,
        claims: [{...baseClaim, sources: [{...baseSource, sourceType: 'url'}]}],
      }),
    );
  });

  it('sourceId 必填正整数', () => {
    assert.throws(() =>
      persistClaimsTool.schema.parse({
        ...base,
        claims: [{...baseClaim, sources: [{...baseSource, sourceId: 0}]}],
      }),
    );
    assert.throws(() =>
      persistClaimsTool.schema.parse({
        ...base,
        claims: [{...baseClaim, sources: [{...baseSource, sourceId: -1}]}],
      }),
    );
  });

  it('confidence 边界 0-1', () => {
    assert.doesNotThrow(() =>
      persistClaimsTool.schema.parse({
        ...base,
        claims: [{...baseClaim, sources: [{...baseSource, confidence: 0}]}],
      }),
    );
    assert.doesNotThrow(() =>
      persistClaimsTool.schema.parse({
        ...base,
        claims: [{...baseClaim, sources: [{...baseSource, confidence: 1}]}],
      }),
    );
    assert.throws(() =>
      persistClaimsTool.schema.parse({
        ...base,
        claims: [{...baseClaim, sources: [{...baseSource, confidence: 1.5}]}],
      }),
    );
    assert.throws(() =>
      persistClaimsTool.schema.parse({
        ...base,
        claims: [{...baseClaim, sources: [{...baseSource, confidence: -0.1}]}],
      }),
    );
  });

  it('claim 剥离 position 字段（article_claims 无对应列——不落盘）', () => {
    // Zod 默认 strip 未知字段（非 strict throw）。position 是 ParsedClaim 不存在的字段，
    // ClaimInputSchema 不收——经 schema 校验后剥离，不进 createClaims 落盘。
    const parsed = persistClaimsTool.schema.parse({
      ...base,
      claims: [{...baseClaim, position: 1}],
    }) as {claims: Array<Record<string, unknown>>};
    assert.equal(
      parsed.claims[0].position,
      undefined,
      'position 应被 schema 剥离（不落盘）',
    );
  });

  it('claim 剥离 contentCategory 字段（article_claims 无对应列——不落盘）', () => {
    // contentCategory 是 ParsedClaim 的次要字段（按内容类型），仅存内存不入库
    // （articleTypes.ts:95 注释）。ClaimInputSchema 不收——schema 校验后剥离。
    const parsed = persistClaimsTool.schema.parse({
      ...base,
      claims: [{...baseClaim, contentCategory: 'numeric-statistic'}],
    }) as {claims: Array<Record<string, unknown>>};
    assert.equal(
      parsed.claims[0].contentCategory,
      undefined,
      'contentCategory 应被 schema 剥离（不落盘）',
    );
  });
});

describe('readClaimsSchema 字段契约（Zod 硬约束）', () => {
  it('合法输入通过', () => {
    assert.doesNotThrow(() => readClaimsTool.schema.parse({artifactId: 1}));
  });

  it('artifactId 必填且正整数', () => {
    assert.throws(() => readClaimsTool.schema.parse({}));
    assert.throws(() => readClaimsTool.schema.parse({artifactId: 0}));
    assert.throws(() => readClaimsTool.schema.parse({artifactId: -1}));
    assert.throws(() => readClaimsTool.schema.parse({artifactId: 1.5}));
  });

  it('剥离 claims 等额外字段（Zod 默认 strip）', () => {
    // readClaimsSchema 只收 artifactId——经 schema 校验后额外字段被剥离。
    const parsed = readClaimsTool.schema.parse({
      artifactId: 1,
      claims: [],
    }) as Record<string, unknown>;
    assert.equal(parsed.artifactId, 1);
    assert.equal(parsed.claims, undefined, 'claims 额外字段应被剥离');
  });
});
