/**
 * dbExecSchema.test.ts — Phase D.3 db:exec SQL 危险关键字拦截测试。
 *
 * 验证 DbExecSchema.refine 黑名单拦截 DROP/ATTACH/DETACH/PRAGMA/VACUUM/REINDEX，
 * 允许正常 INSERT/UPDATE/DELETE/CREATE/ALTER。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {DbExecSchema} from '../schemas.ts';

describe('DbExecSchema — 危险 SQL 拦截', () => {
  it('DROP TABLE 被拦截', () => {
    const r = DbExecSchema.safeParse({sql: 'DROP TABLE agent_tasks'});
    assert.equal(r.success, false);
    assert.match((r as {error: {issues: Array<{message: string}>}}).error.issues[0].message, /DROP/);
  });

  it('DROP INDEX 被拦截', () => {
    const r = DbExecSchema.safeParse({sql: 'DROP INDEX IF EXISTS idx_foo'});
    assert.equal(r.success, false);
  });

  it('ATTACH DATABASE 被拦截', () => {
    const r = DbExecSchema.safeParse({sql: "ATTACH DATABASE '/tmp/evil.db' AS evil"});
    assert.equal(r.success, false);
    assert.match((r as {error: {issues: Array<{message: string}>}}).error.issues[0].message, /ATTACH/);
  });

  it('DETACH DATABASE 被拦截', () => {
    const r = DbExecSchema.safeParse({sql: 'DETACH DATABASE evil'});
    assert.equal(r.success, false);
  });

  it('PRAGMA 被拦截（即使读用法）', () => {
    const r = DbExecSchema.safeParse({sql: 'PRAGMA table_info(agent_tasks)'});
    assert.equal(r.success, false);
    assert.match((r as {error: {issues: Array<{message: string}>}}).error.issues[0].message, /PRAGMA/);
  });

  it('PRAGMA writable_schema（破坏性）被拦截', () => {
    const r = DbExecSchema.safeParse({sql: 'PRAGMA writable_schema = 1'});
    assert.equal(r.success, false);
  });

  it('VACUUM 被拦截', () => {
    const r = DbExecSchema.safeParse({sql: 'VACUUM'});
    assert.equal(r.success, false);
  });

  it('REINDEX 被拦截', () => {
    const r = DbExecSchema.safeParse({sql: 'REINDEX'});
    assert.equal(r.success, false);
  });

  it('大小写不敏感：drop table 被拦截', () => {
    const r = DbExecSchema.safeParse({sql: 'drop table foo'});
    assert.equal(r.success, false);
  });
});

describe('DbExecSchema — 正常 SQL 放行', () => {
  it('INSERT 放行', () => {
    const r = DbExecSchema.safeParse({sql: 'INSERT INTO foo (a) VALUES (?)', params: [1]});
    assert.equal(r.success, true);
  });

  it('UPDATE 放行', () => {
    const r = DbExecSchema.safeParse({sql: 'UPDATE foo SET a = ? WHERE id = ?', params: [1, 2]});
    assert.equal(r.success, true);
  });

  it('DELETE 放行', () => {
    const r = DbExecSchema.safeParse({sql: 'DELETE FROM foo WHERE id = ?', params: [1]});
    assert.equal(r.success, true);
  });

  it('CREATE TABLE 放行（应用启动迁移路径之外，但合法）', () => {
    const r = DbExecSchema.safeParse({sql: 'CREATE TABLE IF NOT EXISTS foo (id INTEGER)'});
    assert.equal(r.success, true);
  });

  it('CREATE INDEX 放行', () => {
    const r = DbExecSchema.safeParse({sql: 'CREATE INDEX IF NOT EXISTS idx_foo ON foo(id)'});
    assert.equal(r.success, true);
  });

  it('ALTER TABLE ADD COLUMN 放行', () => {
    const r = DbExecSchema.safeParse({sql: 'ALTER TABLE foo ADD COLUMN bar TEXT'});
    assert.equal(r.success, true);
  });

  it('事务控制 BEGIN/COMMIT 放行', () => {
    assert.equal(DbExecSchema.safeParse({sql: 'BEGIN'}).success, true);
    assert.equal(DbExecSchema.safeParse({sql: 'COMMIT'}).success, true);
  });

  it('词边界：包含 "drop" 子串但不被误拦（如列名 "dropdown"）', () => {
    // "dropdown" 不应被 \bDROP\s+\b 匹配（要求 DROP 后跟空白）
    const r = DbExecSchema.safeParse({sql: 'UPDATE foo SET dropdown = 1'});
    assert.equal(r.success, true);
  });

  it('params 可选', () => {
    const r = DbExecSchema.safeParse({sql: "INSERT INTO foo DEFAULT VALUES"});
    assert.equal(r.success, true);
  });

  it('空 sql 被拦（min(1)）', () => {
    const r = DbExecSchema.safeParse({sql: ''});
    assert.equal(r.success, false);
  });
});
