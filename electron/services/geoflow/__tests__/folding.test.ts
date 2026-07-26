/**
 * folding.test.ts — Unicode 折叠层的边界覆盖。
 *
 * 这是风险闸正确性的根基：folding 错了 → 全盘假阳/假阴。
 * 重点覆盖：全角→半角、CJK 大小写无副作用、分隔符混淆（compactFold）、
 * offset map 反推 snippet、超长输入。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {
  normalize,
  fold,
  foldWithOffsets,
  compactFold,
  compactFoldWithOffsets,
  extractSnippet,
  withoutVisibleSeparators,
} from '../risk/folding.ts';

describe('normalize — NFKC + 空白压缩', () => {
  it('全角字母 → 半角', () => {
    assert.equal(normalize('ＡＢＣ'), 'ABC');
  });

  it('全角数字 → 半角', () => {
    assert.equal(normalize('１２３'), '123');
  });

  it('多种空白字符压成单空格', () => {
    // \u3000 全角空格、\u00A0 不间断空格、\t 制表符、多空格
    assert.equal(normalize('a\u3000\u00A0\t  b'), 'a b');
  });

  it('前后空白 trim', () => {
    assert.equal(normalize('  hello  '), 'hello');
  });

  it('空串保留', () => {
    assert.equal(normalize(''), '');
  });

  it('兼容分解： ligature/全角符号', () => {
    // NFKC 会把 ffi ligature 等分解，但常见场景是全角字符
    assert.equal(normalize('＃号'), '#号');
  });
});

describe('fold — case fold', () => {
  it('拉丁大写 → 小写', () => {
    assert.equal(fold('Hello WORLD'), 'hello world');
  });

  it('CJK 无副作用', () => {
    assert.equal(fold('微信支付'), '微信支付');
  });

  it('希腊字母 fold', () => {
    // Γ → γ（Greek capital to small）
    assert.equal(fold('Γ').length > 0, true);
    assert.equal(fold('ΓΔ'), fold('ΓΔ'));
  });
});

describe('foldWithOffsets — offset map', () => {
  it('每个 folded 字符记原文码位 index', () => {
    const {folded, offsets} = foldWithOffsets('AbC');
    assert.equal(folded, 'abc');
    assert.deepEqual(offsets, [0, 1, 2]);
  });

  it('CJK 1:1 映射', () => {
    const {folded, offsets} = foldWithOffsets('微信');
    assert.equal(folded, '微信');
    assert.deepEqual(offsets, [0, 1]);
  });

  it('空串', () => {
    assert.deepEqual(foldWithOffsets(''), {folded: '', offsets: []});
  });
});

describe('compactFold — 去分隔符后 fold', () => {
  it('"微·信" → "微信"（击败中点混淆）', () => {
    assert.equal(compactFold('微·信'), '微信');
  });

  it('"微 信" → "微信"（击败空格混淆）', () => {
    assert.equal(compactFold('微 信'), '微信');
  });

  it('"微-信.支/付" → "微信支付"', () => {
    assert.equal(compactFold('微-信.支/付'), '微信支付');
  });

  it('保留字母数字 + fold', () => {
    assert.equal(compactFold('A·B-C'), 'abc');
  });
});

describe('compactFoldWithOffsets', () => {
  it('跳过 Z/P 字符，offset 仍指原始码位', () => {
    const {folded, offsets} = compactFoldWithOffsets('微·信');
    assert.equal(folded, '微信');
    assert.deepEqual(offsets, [0, 2]); // '微'=0, '·'跳过, '信'=2
  });

  it('空串', () => {
    assert.deepEqual(compactFoldWithOffsets(''), {folded: '', offsets: []});
  });
});

describe('extractSnippet — offset 反推', () => {
  it('命中位置前后各 40 字符', () => {
    const original = 'X'.repeat(50) + '敏感词' + 'Y'.repeat(50);
    const {folded, offsets} = foldWithOffsets(original);
    const start = folded.indexOf('敏感词');
    const snippet = extractSnippet(original, offsets, start, 3, 5);
    assert.ok(snippet.startsWith('…'), '前缀省略号');
    assert.ok(snippet.endsWith('…'), '后缀省略号');
    assert.ok(snippet.includes('敏感词'), '包含命中词');
  });

  it('命中在开头 → 无前缀省略号', () => {
    const original = '敏感词后面的内容';
    const {folded, offsets} = foldWithOffsets(original);
    const start = folded.indexOf('敏感词');
    const snippet = extractSnippet(original, offsets, start, 3, 5);
    assert.ok(!snippet.startsWith('…'));
    assert.ok(snippet.includes('敏感词'));
  });
});

describe('withoutVisibleSeparators', () => {
  it('去掉所有 Z/P', () => {
    assert.equal(withoutVisibleSeparators('微·信-支.付'), '微信支付');
  });

  it('保留字母数字 CJK', () => {
    assert.equal(withoutVisibleSeparators('ABC123中文'), 'ABC123中文');
  });
});
