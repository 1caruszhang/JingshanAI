/**
 * hybridRetrieval.test.ts — 混合评分 + 冲突仲裁测试。
 *
 * 重点：权重加和、metadata 治理分计算、effective_date 新鲜度、
 * 冲突主题归并、权威性比较元组顺序、composeEvidenceContext 字符预算。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {
  scoreCandidate,
  computeMetadataScore,
  rankAndResolve,
  composeEvidenceContext,
  WEIGHT_VECTOR,
  WEIGHT_LEXICAL,
  WEIGHT_TITLE,
  WEIGHT_METADATA,
  type ScoreInput,
} from '../retrieval/hybridRetrieval.ts';
import {
  shouldExcludeByGovernance,
  resolveEvidenceConflicts,
  type EvidenceCandidate,
} from '../retrieval/conflictResolution.ts';
import {tokenize} from '../risk/tokenizer.ts';

const baseInput = (over: Partial<ScoreInput> = {}): ScoreInput => ({
  chunkId: 1,
  chunkIndex: 0,
  content: '云开发支持多种数据库',
  title: '云开发数据库',
  vectorScore: 0.8,
  ...over,
});

describe('权重常量', () => {
  it('权重和为 1.0', () => {
    assert.equal(WEIGHT_VECTOR + WEIGHT_LEXICAL + WEIGHT_TITLE + WEIGHT_METADATA, 1.0);
  });
});

describe('computeMetadataScore — 治理分', () => {
  it('全空元数据 → 仅 effectiveDate 默认 0.02', () => {
    const s = computeMetadataScore(baseInput({effectiveDate: null}));
    assert.equal(s, 0.02);
  });

  it('reviewed → +0.42', () => {
    const s = computeMetadataScore(baseInput({reviewStatus: 'reviewed', effectiveDate: null}));
    assert.equal(s, 0.42 + 0.02);
  });

  it('approved → +0.42', () => {
    const s = computeMetadataScore(baseInput({reviewStatus: 'approved', effectiveDate: null}));
    assert.equal(s, 0.44);
  });

  it('未审核 → 不加分', () => {
    const s = computeMetadataScore(baseInput({reviewStatus: 'pending', effectiveDate: null}));
    assert.equal(s, 0.02);
  });

  it('sourceName 非空 → +0.18', () => {
    const s = computeMetadataScore(baseInput({sourceName: '官网', effectiveDate: null}));
    assert.equal(s, 0.18 + 0.02);
  });

  it('businessLine 非空 → +0.12', () => {
    const s = computeMetadataScore(baseInput({businessLine: '云开发', effectiveDate: null}));
    assert.equal(s, 0.12 + 0.02);
  });

  it('effectiveDate 近 1 年 → +0.20', () => {
    const recent = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000).toISOString();
    const s = computeMetadataScore(baseInput({effectiveDate: recent}));
    assert.ok(s >= 0.20);
  });

  it('effectiveDate 1-3 年 → +0.10', () => {
    const mid = new Date(Date.now() - 700 * 24 * 60 * 60 * 1000).toISOString();
    const s = computeMetadataScore(baseInput({effectiveDate: mid}));
    assert.ok(Math.abs(s - 0.10) < 0.001);
  });

  it('effectiveDate 超 3 年 → +0.02', () => {
    const old = new Date(Date.now() - 1500 * 24 * 60 * 60 * 1000).toISOString();
    const s = computeMetadataScore(baseInput({effectiveDate: old}));
    assert.equal(s, 0.02);
  });

  it('riskLevel=low → +0.08', () => {
    const s = computeMetadataScore(baseInput({riskLevel: 'low', effectiveDate: null}));
    assert.equal(s, 0.08 + 0.02);
  });

  it('riskLevel=high → -0.12（clamp 到 0）', () => {
    const s = computeMetadataScore(baseInput({riskLevel: 'high', effectiveDate: null}));
    assert.equal(s, 0); // -0.12 + 0.02 = -0.10 → clamp 0
  });

  it('全满 → clamp 到 1.0', () => {
    const recent = new Date().toISOString();
    const s = computeMetadataScore(
      baseInput({
        reviewStatus: 'approved',
        sourceName: '官网',
        businessLine: '云开发',
        effectiveDate: recent,
        riskLevel: 'low',
      }),
    );
    // 0.42+0.18+0.12+0.20+0.08 因浮点累加为 0.9999...，clamp 到 [0,1] 后仍 < 1。
    // 用 Math.round 验证语义"接近上限"。
    assert.ok(Math.abs(s - 1.0) < 1e-9, `expected ~1.0, got ${s}`);
  });
});

describe('scoreCandidate — 混合评分', () => {
  it('query 完全命中 title+content → lexical=1, title=1', () => {
    const c = scoreCandidate(
      baseInput({title: '云开发', content: '云开发'}),
      tokenize('云开发'),
    );
    assert.ok(c.score > 0);
    assert.equal(c.keywordScore, 1);
    assert.equal(c.titleScore, 1);
  });

  it('score = vector*0.45 + lexical*0.35 + title*0.12 + metadata*0.08', () => {
    const c = scoreCandidate(
      baseInput({vectorScore: 0.5, effectiveDate: null}),
      tokenize('云开发'),
    );
    const expected =
      0.5 * WEIGHT_VECTOR +
      c.keywordScore * WEIGHT_LEXICAL +
      c.titleScore * WEIGHT_TITLE +
      c.metadataScore * WEIGHT_METADATA;
    assert.ok(Math.abs(c.score - expected) < 1e-9);
  });
});

// tokenize 直接从 risk/tokenizer 导入（上方 import），保证与 hybridRetrieval 内部一致。

describe('shouldExcludeByGovernance', () => {
  it('high + pending → true', () => {
    const c: EvidenceCandidate = {
      chunkId: 1, chunkIndex: 0, content: '', title: '', score: 0,
      vectorScore: 0, keywordScore: 0, titleScore: 0, metadataScore: 0,
      riskLevel: 'high', reviewStatus: 'pending',
    };
    assert.equal(shouldExcludeByGovernance(c), true);
  });

  it('high + reviewed → false（已审核的 high 不排除）', () => {
    const c: EvidenceCandidate = {
      chunkId: 1, chunkIndex: 0, content: '', title: '', score: 0,
      vectorScore: 0, keywordScore: 0, titleScore: 0, metadataScore: 0,
      riskLevel: 'high', reviewStatus: 'reviewed',
    };
    assert.equal(shouldExcludeByGovernance(c), false);
  });

  it('low + 未审核 → false（low 不排除）', () => {
    const c: EvidenceCandidate = {
      chunkId: 1, chunkIndex: 0, content: '', title: '', score: 0,
      vectorScore: 0, keywordScore: 0, titleScore: 0, metadataScore: 0,
      riskLevel: 'low', reviewStatus: 'pending',
    };
    assert.equal(shouldExcludeByGovernance(c), false);
  });
});

describe('resolveEvidenceConflicts — 冲突仲裁', () => {
  const mkCandidate = (over: Partial<EvidenceCandidate>): EvidenceCandidate => ({
    chunkId: 1, chunkIndex: 0, content: '', title: '同主题',
    score: 0.5, vectorScore: 0, keywordScore: 0, titleScore: 0, metadataScore: 0,
    ...over,
  });

  it('单候选 → 原样通过，conflictMergedCount=0', () => {
    const r = resolveEvidenceConflicts([mkCandidate({})]);
    assert.equal(r.length, 1);
    assert.equal(r[0].conflictMergedCount, 0);
  });

  it('多候选同主题无日期分歧 → 全部保留', () => {
    const r = resolveEvidenceConflicts([
      mkCandidate({chunkId: 1, effectiveDate: null}),
      mkCandidate({chunkId: 2, effectiveDate: null}),
    ]);
    assert.equal(r.length, 2);
  });

  it('多候选同主题有日期分歧 → 挑胜者，淘汰其余', () => {
    const r = resolveEvidenceConflicts([
      mkCandidate({chunkId: 1, effectiveDate: '2020-01-01', reviewStatus: 'pending'}),
      mkCandidate({chunkId: 2, effectiveDate: '2025-01-01', reviewStatus: 'reviewed'}),
    ]);
    assert.equal(r.length, 1);
    assert.equal(r[0].chunkId, 2); // 新 + reviewed 胜
    assert.equal(r[0].conflictMergedCount, 1);
  });

  it('权威性元组：reviewed > pending（需有日期分歧才触发仲裁）', () => {
    // GEOFlow 语义：hasVersionConflictSignal 要求 ≥2 个不同 effective_date。
    // 同日期 + 不同 reviewStatus 不触发仲裁（视为同篇不同章节）。
    // 这里给不同日期让冲突信号成立，再验证 reviewed 胜。
    const r = resolveEvidenceConflicts([
      mkCandidate({chunkId: 1, effectiveDate: '2025-01-01', reviewStatus: 'pending'}),
      mkCandidate({chunkId: 2, effectiveDate: '2025-01-02', reviewStatus: 'reviewed'}),
    ]);
    assert.equal(r.length, 1);
    assert.equal(r[0].chunkId, 2); // 更新 + reviewed 胜
  });

  it('同日期不同 reviewStatus → 不触发仲裁（无版本冲突信号）', () => {
    const r = resolveEvidenceConflicts([
      mkCandidate({chunkId: 1, effectiveDate: '2025-01-01', reviewStatus: 'pending'}),
      mkCandidate({chunkId: 2, effectiveDate: '2025-01-01', reviewStatus: 'reviewed'}),
    ]);
    assert.equal(r.length, 2); // 同主题无日期分歧 → 全部保留
  });

  it('不同主题 → 各自独立保留', () => {
    const r = resolveEvidenceConflicts([
      mkCandidate({chunkId: 1, title: '主题A', effectiveDate: '2025-01-01'}),
      mkCandidate({chunkId: 2, title: '主题B', effectiveDate: '2025-01-01'}),
    ]);
    assert.equal(r.length, 2);
  });
});

describe('rankAndResolve — 组合入口', () => {
  it('按 score 降序排列', () => {
    const inputs: ScoreInput[] = [
      baseInput({chunkId: 1, vectorScore: 0.3, content: 'a', title: 'a'}),
      baseInput({chunkId: 2, vectorScore: 0.9, content: 'a', title: 'a'}),
      baseInput({chunkId: 3, vectorScore: 0.6, content: 'a', title: 'a'}),
    ];
    const r = rankAndResolve(inputs, 'a', 10);
    assert.equal(r[0].chunkId, 2);
    assert.equal(r[1].chunkId, 3);
    assert.equal(r[2].chunkId, 1);
  });

  it('candidateLimit 截断', () => {
    const inputs: ScoreInput[] = [
      baseInput({chunkId: 1, content: 'a', title: 'a'}),
      baseInput({chunkId: 2, content: 'a', title: 'a'}),
      baseInput({chunkId: 3, content: 'a', title: 'a'}),
    ];
    const r = rankAndResolve(inputs, 'a', 2);
    assert.equal(r.length, 2);
  });
});

describe('composeEvidenceContext — 引用上下文', () => {
  it('空列表 → 空串', () => {
    assert.equal(composeEvidenceContext([], 5, 1000), '');
  });

  it('生成 K1/K2 编号 + 字段', () => {
    const evidence = [
      {
        chunkId: 1, chunkIndex: 0, content: '内容A', title: '标题A',
        sourceName: '官网', score: 0.9, vectorScore: 0, keywordScore: 0,
        titleScore: 0, metadataScore: 0, conflictMergedCount: 0,
      },
    ];
    const out = composeEvidenceContext(evidence as EvidenceCandidate[], 5, 1000);
    assert.ok(out.includes('【证据 K1】'));
    assert.ok(out.includes('标题：标题A'));
    assert.ok(out.includes('来源：官网'));
    assert.ok(out.includes('内容：'));
    assert.ok(out.includes('内容A'));
  });

  it('maxChars 预算截断', () => {
    const evidence = Array.from({length: 10}, (_, i) => ({
      chunkId: i + 1, chunkIndex: i, content: 'X'.repeat(100),
      title: `T${i}`, score: 0.9, vectorScore: 0, keywordScore: 0,
      titleScore: 0, metadataScore: 0, conflictMergedCount: 0,
    }));
    const out = composeEvidenceContext(evidence as EvidenceCandidate[], 10, 250);
    // 第一块约 130 字符，第二块超出预算 → 只保留 1 块
    assert.ok(out.includes('K1'));
    assert.ok(!out.includes('K3'));
  });

  it('conflictMergedCount > 0 → 输出冲突处理行', () => {
    const evidence = [
      {
        chunkId: 1, chunkIndex: 0, content: '内容', title: '标题',
        score: 0.9, vectorScore: 0, keywordScore: 0, titleScore: 0,
        metadataScore: 0, conflictMergedCount: 2,
      },
    ];
    const out = composeEvidenceContext(evidence as EvidenceCandidate[], 5, 1000);
    assert.ok(out.includes('冲突处理：合并 2 条同主题旧证据'));
  });
});
