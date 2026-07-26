/**
 * signer.test.ts — HMAC 签名器单测（T7 / #130）。
 *
 * 测试策略：独立真值来源——expected HMAC 由 `openssl dgst -sha256 -hmac` 计算
 * （非 JS 实现），覆盖 PHP `flatten()` 的三种结构：纯字典 / 含列表 / 含嵌套字典。
 * 签名器必须复刻 超级媒介api通用说明.md §签名算法（hash_hmac + flatten）。
 *
 * Seams：
 *   - `flatten(params)`：返回 canonical 字符串（独立断言，便于诊断）
 *   - `sign(params, secret, algorithm?)`：返回 hex signature
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {flatten, sign} from '../signer.ts';

const SECRET = 'test-secret-001';

describe('flatten — canonical 序列化（PHP flatten 对齐）', () => {
  it('纯字典：按 key 升序 → key=value 空分隔拼接', () => {
    const params = {
      appid: 'test-appid-001',
      timestamp: 1700000000,
      algorithm: 'sha256',
    };
    // ksort: algorithm, appid, timestamp
    assert.equal(
      flatten(params),
      'algorithm=sha256appid=test-appid-001timestamp=1700000000',
    );
  });

  it('含列表值：列表元素升序 → 裸值（无 key=）', () => {
    const params = {
      appid: 'test-appid-001',
      timestamp: 1700000000,
      algorithm: 'sha256',
      sn: ['def', 'abc'], // → sort asc → [abc, def] → "abcdef"
    };
    assert.equal(
      flatten(params),
      'algorithm=sha256appid=test-appid-001sn=abcdeftimestamp=1700000000',
    );
  });

  it('含嵌套字典：递归 ksort + key=value', () => {
    const params = {
      appid: 'test-appid-001',
      timestamp: 1700000000,
      algorithm: 'sha256',
      content: 'http://x.com',
      nested: {b: 2, a: 1}, // → a=1b=2
    };
    assert.equal(
      flatten(params),
      'algorithm=sha256appid=test-appid-001content=http://x.comnested=a=1b=2timestamp=1700000000',
    );
  });

  it('signature 键被排除（不参与签名）', () => {
    const params = {
      appid: 'test-appid-001',
      timestamp: 1700000000,
      algorithm: 'sha256',
      signature: 'should-be-ignored',
    };
    assert.equal(
      flatten(params),
      'algorithm=sha256appid=test-appid-001timestamp=1700000000',
    );
  });
});

describe('sign — HMAC-SHA256（openssl 独立验证向量）', () => {
  it('纯字典：与 openssl 输出一致', () => {
    const params = {
      appid: 'test-appid-001',
      timestamp: 1700000000,
      algorithm: 'sha256',
    };
    // $ printf 'algorithm=sha256appid=test-appid-001timestamp=1700000000' \
    //   | openssl dgst -sha256 -hmac "test-secret-001"
    assert.equal(
      sign(params, SECRET),
      '1f617fc22b92b4a0e73fd5f799cf2d9765474f74d8ecd1a9167af532f32c7cfd',
    );
  });

  it('含列表值：与 openssl 输出一致', () => {
    const params = {
      appid: 'test-appid-001',
      timestamp: 1700000000,
      algorithm: 'sha256',
      sn: ['def', 'abc'],
    };
    assert.equal(
      sign(params, SECRET),
      '617a23845f7474ef5d2ff032405191b365c483eeb04c2877930bc42576eda3c3',
    );
  });

  it('含嵌套字典：与 openssl 输出一致', () => {
    const params = {
      appid: 'test-appid-001',
      timestamp: 1700000000,
      algorithm: 'sha256',
      content: 'http://x.com',
      nested: {b: 2, a: 1},
    };
    assert.equal(
      sign(params, SECRET),
      '94ae825d657c7759fa1d64878b2900e76e6bb95e16547d351df71abc5437b910',
    );
  });

  it('signature 已在 params 中时仍正确（被 flatten 排除）', () => {
    const params = {
      appid: 'test-appid-001',
      timestamp: 1700000000,
      algorithm: 'sha256',
      signature: 'stale-value',
    };
    assert.equal(
      sign(params, SECRET),
      '1f617fc22b92b4a0e73fd5f799cf2d9765474f74d8ecd1a9167af532f32c7cfd',
    );
  });

  it('algorithm 省略时默认 sha256', () => {
    const params = {appid: 'test-appid-001', timestamp: 1700000000};
    // 等价于 algorithm=sha256
    assert.equal(
      sign(params, SECRET),
      '1f617fc22b92b4a0e73fd5f799cf2d9765474f74d8ecd1a9167af532f32c7cfd',
    );
  });
});
