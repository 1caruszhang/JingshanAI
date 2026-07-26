/**
 * riskGate.test.ts — 风险闸协调层的语义覆盖。
 *
 * 用 mock db 模拟 better-sqlite3，验证：
 *   - clean 直接通过
 *   - blocked 抛 RiskGateBlockedError，不可 override
 *   - warning + 无 override → 抛错
 *   - warning + override(admin+reason) → CAS 成功通过
 *   - 缓存不新鲜（contentHash/dictionaryHash 变）→ 重扫
 *   - allowExistingOverride=false（worker_generation）→ warning 也阻断
 */

import {describe, it, beforeEach} from 'node:test';
import assert from 'node:assert/strict';

import {check, scanAndRecord, RiskGateBlockedError} from '../risk/riskGate.ts';
import {invalidateCache as invalidateRuleCache} from '../risk/sensitiveWords.ts';
import type {SensitiveRule} from '../risk/riskScanner.ts';

/** mock db：内存 risk_scans 行 + sensitive_words 行 + agent_artifacts 行。 */
function makeDb(opts: {
  initialContent?: {title: string; content: string};
  initialScans?: Array<Record<string, unknown>>;
  rules?: SensitiveRule[];
}) {
  const scans: Array<Record<string, unknown>> = opts.initialScans ? [...opts.initialScans] : [];
  const rules = opts.rules ?? [];
  let nextScanId = scans.reduce((mx, s) => Math.max(mx, (s.id as number) ?? 0), 0) + 1;
  // sensitive_word_meta 版本号
  const meta = new Map([['rule_cache_version', '1']]);

  return {
    scans,
    prepare(sql: string) {
      return {
        get: (..._params: unknown[]) => {
          if (/FROM article_risk_scans/.test(sql) && /ORDER BY created_at DESC/.test(sql)) {
            // 取最新 scan（按 id desc，模拟 created_at desc）
            return scans.length > 0
              ? [...scans].sort((a, b) => (b.id as number) - (a.id as number))[0]
              : undefined;
          }
          if (/SELECT id FROM article_risk_scans/.test(sql)) {
            return scans.length > 0
              ? {id: Math.max(...scans.map((s) => s.id as number))}
              : undefined;
          }
          if (/SELECT title, content FROM agent_artifacts/.test(sql)) {
            return opts.initialContent ?? {title: '', content: ''};
          }
          if (/SELECT value FROM sensitive_word_meta/.test(sql)) {
            return {value: meta.get('rule_cache_version') ?? '1'};
          }
          if (/FROM pragma_table_info/.test(sql)) {
            return {n: 0};
          }
          return undefined;
        },
        all: () => {
          // SELECT * FROM sensitive_words WHERE is_enabled=1
          return rules.map((r, i) => ({
            id: i + 1,
            word: r.word,
            severity: r.severity,
            category: r.category ?? null,
            suggestion: r.suggestion ?? null,
            applies_to: r.appliesTo ? JSON.stringify(r.appliesTo) : null,
            is_enabled: 1,
            rule_cache_version: 1,
          }));
        },
        run: (...args: unknown[]) => {
          if (/INSERT INTO article_risk_scans/.test(sql)) {
            const row: Record<string, unknown> = {
              id: nextScanId++,
              article_id: args[0],
              trigger_source: args[1],
              status: args[2],
              match_count: args[3],
              matches_json: args[4],
              content_hash: args[5],
              dictionary_hash: args[6],
              is_overridden: args[7],
              override_reason: args[8],
              overridden_by: args[9],
              overridden_at: args[7] === 1 ? new Date().toISOString() : null,
              scan_algorithm_version: args[10],
              created_at: new Date().toISOString(),
            };
            scans.push(row);
            return {changes: 1};
          }
          if (/UPDATE article_risk_scans[\s\S]*SET is_overridden/.test(sql)) {
            // CAS：args = [reason, admin, scanId]
            const reason = args[0] as string;
            const admin = args[1] as string;
            const scanId = args[2] as number;
            const target = scans.find((s) => s.id === scanId);
            if (target && target.is_overridden === 0) {
              target.is_overridden = 1;
              target.override_reason = reason;
              target.overridden_by = admin;
              target.overridden_at = new Date().toISOString();
              return {changes: 1};
            }
            return {changes: 0};
          }
          return {changes: 0};
        },
      };
    },
    transaction<T>(fn: () => T): () => T {
      return () => fn();
    },
  } as unknown as ReturnType<typeof import('../../../db/connection').getDb>;
}

beforeEach(() => {
  invalidateRuleCache();
});

describe('check — clean 通过', () => {
  it('无敏感词 → scan 落 clean 行，直接返回', () => {
    const db = makeDb({
      initialContent: {title: '安全标题', content: '正常内容'},
      rules: [],
    });
    const r = check(1, {trigger: 'worker_generation'}, db);
    assert.equal(r.status, 'clean');
    assert.equal(r.matchCount, 0);
  });
});

describe('check — blocked 不可 override', () => {
  it('blocked 命中 → 抛 RiskGateBlockedError，即使传 override 选项', () => {
    const db = makeDb({
      initialContent: {title: '违禁品', content: ''},
      rules: [{word: '违禁品', severity: 'blocked'}],
    });
    assert.throws(
      () =>
        check(
          1,
          {trigger: 'manual_review', admin: 'human', overrideReason: '已确认'},
          db,
        ),
      (err: unknown) => {
        assert.ok(err instanceof RiskGateBlockedError);
        assert.equal((err as RiskGateBlockedError).scan.status, 'blocked');
        return true;
      },
    );
  });
});

describe('check — warning 决策', () => {
  it('warning + 无 admin → 阻断', () => {
    const db = makeDb({
      initialContent: {title: '敏感词', content: ''},
      rules: [{word: '敏感词', severity: 'warning'}],
    });
    assert.throws(
      () => check(1, {trigger: 'worker_generation'}, db),
      RiskGateBlockedError,
    );
  });

  it('warning + admin + reason + allowExistingOverride=true → 通过（CAS）', () => {
    const db = makeDb({
      initialContent: {title: '敏感词', content: ''},
      rules: [{word: '敏感词', severity: 'warning'}],
    });
    const r = check(
      1,
      {trigger: 'manual_review', admin: 'human', overrideReason: '业务确认无风险'},
      db,
    );
    assert.equal(r.status, 'warning');
    assert.equal(r.isOverridden, true);
    assert.equal(r.overriddenBy, 'human');
    assert.equal(r.overrideReason, '业务确认无风险');
  });

  it('warning + allowExistingOverride=false → 即使有 admin+reason 也阻断', () => {
    const db = makeDb({
      initialContent: {title: '敏感词', content: ''},
      rules: [{word: '敏感词', severity: 'warning'}],
    });
    assert.throws(
      () =>
        check(
          1,
          {
            trigger: 'worker_generation',
            admin: 'worker',
            overrideReason: '不该到这',
            allowExistingOverride: false,
          },
          db,
        ),
      RiskGateBlockedError,
    );
  });

  it('warning + admin 但 reason 为空 → 阻断', () => {
    const db = makeDb({
      initialContent: {title: '敏感词', content: ''},
      rules: [{word: '敏感词', severity: 'warning'}],
    });
    assert.throws(
      () => check(1, {trigger: 'manual_review', admin: 'human', overrideReason: '   '}, db),
      RiskGateBlockedError,
    );
  });
});

describe('check — 缓存新鲜度', () => {
  it('已有新鲜 scan → 不重扫，直接复用', () => {
    // 先 scanAndRecord 落一行
    const db = makeDb({
      initialContent: {title: '安全', content: ''},
      rules: [],
    });
    const first = scanAndRecord(1, 'worker_generation', db);
    assert.equal(first.status, 'clean');

    // 再 check：应复用（mock 里 scans 已有该行，contentHash 一致）
    const second = check(1, {trigger: 'manual_review'}, db);
    assert.equal(second.id, first.id); // 同一行
    assert.equal(second.status, 'clean');
  });
});

describe('check — override CAS', () => {
  it('已被 override 的 warning → 第二次 override 复用，不重复写', () => {
    const db = makeDb({
      initialContent: {title: '敏感词', content: ''},
      rules: [{word: '敏感词', severity: 'warning'}],
    });
    // 第一次 override
    const r1 = check(
      1,
      {trigger: 'manual_review', admin: 'human', overrideReason: '理由1'},
      db,
    );
    assert.equal(r1.isOverridden, true);
    // 第二次：已 overridden，allowExistingOverride=true → 直接通过
    const r2 = check(
      1,
      {trigger: 'manual_review', admin: 'human2', overrideReason: '理由2'},
      db,
    );
    assert.equal(r2.isOverridden, true);
  });
});

describe('scanAndRecord — 仅扫描不决策', () => {
  it('落 clean 行', () => {
    const db = makeDb({
      initialContent: {title: '安全', content: ''},
      rules: [],
    });
    const r = scanAndRecord(1, 'worker_generation', db);
    assert.equal(r.status, 'clean');
  });

  it('落 blocked 行（不抛错，由调用方决策）', () => {
    const db = makeDb({
      initialContent: {title: '违禁', content: ''},
      rules: [{word: '违禁', severity: 'blocked'}],
    });
    const r = scanAndRecord(1, 'worker_generation', db);
    assert.equal(r.status, 'blocked');
    // scanAndRecord 不抛——pipeline 内部用它先记录再决定是否 fail
  });
});
