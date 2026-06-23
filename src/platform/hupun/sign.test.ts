import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signParams, buildSignedFields } from './sign.js';

/**
 * 签名器单测（验收 3 / NF-5.1）：无凭证、无网络即可稳定复现。
 *
 * 对拍向量来源（§10-8 定档）：本版未取到万里牛官方文档示例向量，故先用
 * 「自洽固定向量」（固定参数 + 本实现算出的 _sign 锁为回归基线）占位，
 * 显式标注「待真实文档 / SDK 输出核实」——冒烟期用官方向量替换。
 * 它保证 CI 可跑且回归可锁：任何排序 / 编码 / 拼接改动都会打破基线。
 */

test('signParams：自洽固定向量对拍（待真实文档核实）', () => {
  const params = {
    _app: 'app123',
    _t: '1700000000',
    _s: '',
    item_code: 'SKU-1',
    limit: '1',
    page: '1',
  };
  // 锁定基线：secret-xyz + 上述参数 → 固定 _sign。
  assert.equal(
    signParams(params, 'secret-xyz'),
    '7D8403AC0A9166025E63B8EA21B30C27',
  );
});

test('signParams：确定性——同入参签名稳定', () => {
  const p = { a: '1', b: '2' };
  assert.equal(signParams(p, 's'), signParams(p, 's'));
});

test('signParams：键名升序无关传入顺序', () => {
  const a = signParams({ b: '2', a: '1', c: '3' }, 's');
  const b = signParams({ c: '3', a: '1', b: '2' }, 's');
  assert.equal(a, b);
});

test('signParams：值 URL 编码（中文 / 特殊字符）', () => {
  // 含空格 / & / = / 中文 —— 全部经 encodeURIComponent 编码后参与拼接。
  assert.equal(
    signParams({ name: '红色 T恤&特价', code: 'A=1' }, 's'),
    'BC028964F50AF46C776B5820C4203949',
  );
});

test('signParams：MD5 输出为 32 位大写十六进制', () => {
  const sig = signParams({ a: '1' }, 's');
  assert.match(sig, /^[0-9A-F]{32}$/);
});

test('signParams：返回值不含 Secret（不变量 4）', () => {
  const secret = 'super-secret-value';
  const sig = signParams({ a: '1' }, secret);
  assert.ok(!sig.includes(secret));
});

test('buildSignedFields：合并系统 + 业务参数并附 _sign', () => {
  const fields = buildSignedFields(
    { item_code: 'SKU-1' },
    { _app: 'app123', _t: '1700000000', _s: '' },
    'secret-xyz',
  );
  assert.equal(fields.item_code, 'SKU-1');
  assert.equal(fields._app, 'app123');
  assert.equal(fields._t, '1700000000');
  assert.equal(fields._s, '');
  assert.ok(typeof fields._sign === 'string' && fields._sign.length === 32);
});

test('buildSignedFields：_sign 自身不参与签名', () => {
  // 对「业务 + 系统」整体签名，应等于 signParams 直接对合并参数算的结果。
  const biz = { item_code: 'SKU-1' };
  const sys = { _app: 'app123', _t: '1700000000', _s: '' };
  const fields = buildSignedFields(biz, sys, 'secret-xyz');
  const expected = signParams({ ...biz, ...sys }, 'secret-xyz');
  assert.equal(fields._sign, expected);
});
