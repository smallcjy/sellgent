import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from './config.js';

/**
 * 配置收口测试（v0.1.0，实现计划 §4.6）：
 * - trace 段：默认值 / 非法值回退（验收 9 配套）。
 * - 硬门打不穿的结构性证明：穷举 Config 可配位无「禁用硬门 / 关闭确认」字段（NF-7.4 / 不变量 5）。
 *
 * 注：loadConfig 需 LLM_API_KEY / LLM_BASE_URL / LLM_MODEL；测试前注入再清理。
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

const BASE = {
  LLM_API_KEY: 'test-key',
  LLM_BASE_URL: 'https://example.com',
  LLM_MODEL: 'test-model',
};

test('trace.enabled 默认关（TRACE_ENABLED 缺省 → false）', () => {
  withEnv({ ...BASE, TRACE_ENABLED: undefined }, () => {
    const config = loadConfig();
    assert.equal(config.trace.enabled, false);
  });
});

test('trace.enabled 可经 TRACE_ENABLED 开启', () => {
  withEnv({ ...BASE, TRACE_ENABLED: 'true' }, () => {
    assert.equal(loadConfig().trace.enabled, true);
  });
  withEnv({ ...BASE, TRACE_ENABLED: '1' }, () => {
    assert.equal(loadConfig().trace.enabled, true);
  });
});

test('trace.enabled 非法值回退默认 false（NF-2.x）', () => {
  withEnv({ ...BASE, TRACE_ENABLED: 'maybe' }, () => {
    assert.equal(loadConfig().trace.enabled, false);
  });
});

test('硬门打不穿：Config 无任何「禁用硬门 / 关闭确认 / 跳过分级」字段（NF-7.4 / 不变量 5）', () => {
  withEnv({ ...BASE }, () => {
    const config = loadConfig();
    const serialized = JSON.stringify(config).toLowerCase();
    // 穷举可能的削弱门控字段名——一个都不能出现。
    for (const forbidden of [
      'disablehardgate',
      'disablegate',
      'skipconfirm',
      'skipgate',
      'disableconfirm',
      'bypassgate',
      'autoapproveall',
      'forceapprove',
    ]) {
      assert.ok(
        !serialized.includes(forbidden),
        `Config must not contain a gate-weakening field: ${forbidden}`,
      );
    }
    // gate 段只含阈值数值 + 策略选择，无布尔「禁用」开关。
    const gateKeys = Object.keys(config.gate);
    assert.deepEqual(
      gateKeys.sort(),
      [
        'lowAutoApprove',
        'policy',
        'priceDropGatePct',
        'priceDropHighPct',
        'rejectThreshold',
        'stockChangeHighPct',
      ].sort(),
    );
  });
});
