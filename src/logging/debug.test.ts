import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDebugEnabled, redactTokens, debugLog } from './debug.js';

/**
 * Debug 开关 + 脱敏收口测试：
 * - DEBUG_ENABLED 主开关 / SHOPIFY_DEBUG 遗留别名 / 缺省关 / 非法值回退关；
 * - 输出前强制脱敏 access token（NF-3.1，凭证绝不入日志）；
 * - 关闭时零写流（debugLog 直接 return）。
 */

function withEnv(env: Record<string, string | undefined>, fn: () => void): void {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) saved[k] = process.env[k];
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** 临时捕获 process.stderr.write 的输出。 */
function captureStderr(fn: () => void): string {
  const original = process.stderr.write.bind(process.stderr);
  let out = '';
  (process.stderr as unknown as { write: (s: string) => boolean }).write = (s: string) => {
    out += s;
    return true;
  };
  try {
    fn();
  } finally {
    (process.stderr as unknown as { write: typeof original }).write = original;
  }
  return out;
}

test('isDebugEnabled：缺省关（DEBUG_ENABLED / SHOPIFY_DEBUG 均缺省 → false）', () => {
  withEnv({ DEBUG_ENABLED: undefined, SHOPIFY_DEBUG: undefined }, () => {
    assert.equal(isDebugEnabled(), false);
  });
});

test('isDebugEnabled：DEBUG_ENABLED 主开关可开（true / 1 / yes）', () => {
  for (const v of ['true', '1', 'yes', 'YES', 'True']) {
    withEnv({ DEBUG_ENABLED: v, SHOPIFY_DEBUG: undefined }, () => {
      assert.equal(isDebugEnabled(), true, `DEBUG_ENABLED=${v} should enable`);
    });
  }
});

test('isDebugEnabled：SHOPIFY_DEBUG 遗留别名仍可开（向后兼容）', () => {
  withEnv({ DEBUG_ENABLED: undefined, SHOPIFY_DEBUG: '1' }, () => {
    assert.equal(isDebugEnabled(), true);
  });
});

test('isDebugEnabled：非法值回退关（false / maybe / 空 → false）', () => {
  for (const v of ['false', 'maybe', '', '0', 'no']) {
    withEnv({ DEBUG_ENABLED: v, SHOPIFY_DEBUG: undefined }, () => {
      assert.equal(isDebugEnabled(), false, `DEBUG_ENABLED=${v} should stay off`);
    });
  }
});

test('redactTokens：抹掉 shpXX_ 前缀 access token（NF-3.1）', () => {
  const redacted = redactTokens('token=shpat_abc123DEF456 rest');
  assert.ok(!redacted.includes('shpat_abc123DEF456'));
  assert.ok(redacted.includes('shp**_REDACTED'));
});

test('debugLog：关闭时零写流', () => {
  withEnv({ DEBUG_ENABLED: undefined, SHOPIFY_DEBUG: undefined }, () => {
    const out = captureStderr(() => debugLog('should not appear'));
    assert.equal(out, '');
  });
});

test('debugLog：开启时写 stderr 且脱敏 token（NF-3.1）', () => {
  withEnv({ DEBUG_ENABLED: 'true', SHOPIFY_DEBUG: undefined }, () => {
    const out = captureStderr(() => debugLog('leaked shpat_secretTOKEN123 here'));
    assert.ok(out.includes('[DEBUG]'));
    assert.ok(!out.includes('shpat_secretTOKEN123'));
    assert.ok(out.includes('shp**_REDACTED'));
  });
});
