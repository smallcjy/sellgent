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

// ── v0.2.1 平台二选一 + Shopify 配置段（实现计划 §4.6 / 验收 7 / NF-7.4）──

test('platform 默认 mock（PLATFORM 缺省 → mock）', () => {
  withEnv({ ...BASE, PLATFORM: undefined }, () => {
    assert.equal(loadConfig().platform, 'mock');
  });
});

test('platform 可经 PLATFORM 选 shopify', () => {
  withEnv({ ...BASE, PLATFORM: 'shopify' }, () => {
    assert.equal(loadConfig().platform, 'shopify');
  });
});

test('platform 非法值安全回退 mock（NF-2.6）', () => {
  withEnv({ ...BASE, PLATFORM: 'aliexpress' }, () => {
    assert.equal(loadConfig().platform, 'mock');
  });
  withEnv({ ...BASE, PLATFORM: '' }, () => {
    assert.equal(loadConfig().platform, 'mock');
  });
});

test('shopify：凭证缺失不退出，各字段取默认值（区别于 LLM required）', () => {
  withEnv(
    {
      ...BASE,
      SHOPIFY_SHOP: undefined,
      SHOPIFY_ACCESS_TOKEN: undefined,
      SHOPIFY_API_VERSION: undefined,
      SHOPIFY_TIMEOUT_MS: undefined,
      SHOPIFY_WRITE_TIMEOUT_MS: undefined,
    },
    () => {
      const s = loadConfig().shopify;
      assert.equal(s.shop, '');
      assert.equal(s.accessToken, '');
      assert.equal(s.apiVersion, '2026-04'); // 2026 版默认（§10-4）
      assert.equal(s.timeoutMs, 10000);
      assert.equal(s.writeTimeoutMs, 8000);
      assert.deepEqual(s.retry, { maxRetries: 2, baseDelayMs: 500, maxDelayMs: 8000 });
    },
  );
});

test('shopify：凭证 / 版本可经环境变量注入', () => {
  withEnv(
    {
      ...BASE,
      SHOPIFY_SHOP: 'demo.myshopify.com',
      SHOPIFY_ACCESS_TOKEN: 'shpat_xyz',
      SHOPIFY_API_VERSION: '2026-07',
      SHOPIFY_TIMEOUT_MS: '5000',
      SHOPIFY_WRITE_TIMEOUT_MS: '3000',
    },
    () => {
      const s = loadConfig().shopify;
      assert.equal(s.shop, 'demo.myshopify.com');
      assert.equal(s.accessToken, 'shpat_xyz');
      assert.equal(s.apiVersion, '2026-07');
      assert.equal(s.timeoutMs, 5000);
      assert.equal(s.writeTimeoutMs, 3000);
    },
  );
});

test('shopify 段无任何禁用硬门字段（NF-7.4 / 不变量结构守护）', () => {
  withEnv(
    { ...BASE, SHOPIFY_SHOP: 'demo.myshopify.com', SHOPIFY_ACCESS_TOKEN: 'shpat_xyz' },
    () => {
      const s = loadConfig().shopify;
      // shopify 段只含连接 / 退避 / 限流 / 分页配置——穷举键名，无任何门控削弱开关。
      assert.deepEqual(
        Object.keys(s).sort(),
        [
          'accessToken',
          'accessTokenTimeoutTimestampMs',
          'apiVersion',
          'client_id',
          'client_secret',
          'pagination',
          'rateLimit',
          'retry',
          'shop',
          'timeoutMs',
          'writeTimeoutMs',
        ].sort(),
      );
      const serialized = JSON.stringify(s).toLowerCase();
      for (const forbidden of [
        'disablegate',
        'skipconfirm',
        'bypassgate',
        'allowwrite',
        'forcewrite',
        'autoapprove',
      ]) {
        assert.ok(!serialized.includes(forbidden), `shopify must not contain: ${forbidden}`);
      }
    },
  );
});

test('shopify：rateLimit / pagination 默认值（v0.2.2，§4.7）', () => {
  withEnv(
    {
      ...BASE,
      SHOPIFY_RATE_LIMIT_ESTIMATED_LIST_PAGE_COST: undefined,
      SHOPIFY_RATE_LIMIT_MAX_READ_CONCURRENCY: undefined,
      SHOPIFY_RATE_LIMIT_MAX_BACKOFF_MS: undefined,
      SHOPIFY_PAGE_SIZE: undefined,
    },
    () => {
      const s = loadConfig().shopify;
      assert.deepEqual(s.rateLimit, {
        estimatedListPageCost: 50,
        maxReadConcurrency: 3,
        maxBackoffMs: 30_000,
      });
      assert.deepEqual(s.pagination, { defaultPageSize: 50, variantsFirst: 50, levelsFirst: 20 });
    },
  );
});

test('shopify：rateLimit / pagination 可经环境变量注入；非法值回退默认', () => {
  withEnv(
    {
      ...BASE,
      SHOPIFY_RATE_LIMIT_ESTIMATED_LIST_PAGE_COST: '80',
      SHOPIFY_RATE_LIMIT_MAX_READ_CONCURRENCY: '5',
      SHOPIFY_RATE_LIMIT_MAX_BACKOFF_MS: 'not-a-number', // 非法 → 回退默认
      SHOPIFY_PAGE_SIZE: '100',
    },
    () => {
      const s = loadConfig().shopify;
      assert.equal(s.rateLimit.estimatedListPageCost, 80);
      assert.equal(s.rateLimit.maxReadConcurrency, 5);
      assert.equal(s.rateLimit.maxBackoffMs, 30_000); // 非法回退
      assert.equal(s.pagination.defaultPageSize, 100);
    },
  );
});

// ── v0.3.2 订单线运行参数（实现计划 §4.6 / NF-7.4）──

test('order：默认值（ORDER_* 缺省 → pageSize 50 / window 30 天）', () => {
  withEnv(
    { ...BASE, ORDER_PAGE_SIZE: undefined, ORDER_DEFAULT_FILTER_WINDOW_DAYS: undefined },
    () => {
      const o = loadConfig().order;
      assert.equal(o.defaultPageSize, 50);
      assert.equal(o.defaultFilterWindowDays, 30);
    },
  );
});

test('order：可经环境变量注入；非法值回退默认', () => {
  withEnv(
    { ...BASE, ORDER_PAGE_SIZE: '25', ORDER_DEFAULT_FILTER_WINDOW_DAYS: 'nope' },
    () => {
      const o = loadConfig().order;
      assert.equal(o.defaultPageSize, 25);
      assert.equal(o.defaultFilterWindowDays, 30); // 非法回退
    },
  );
});

test('order 段无任何禁用硬门 / 履约免确认字段（NF-7.4 / 不变量结构守护）', () => {
  withEnv({ ...BASE }, () => {
    const o = loadConfig().order;
    // 订单段只含只读分页 / 筛选窗——穷举键名，无任何门控削弱 / 履约免确认开关。
    assert.deepEqual(Object.keys(o).sort(), ['defaultFilterWindowDays', 'defaultPageSize'].sort());
    const serialized = JSON.stringify(o).toLowerCase();
    for (const forbidden of [
      'disablegate',
      'skipconfirm',
      'bypassgate',
      'autofulfill',
      'fulfillwithoutconfirm',
      'autoapprove',
    ]) {
      assert.ok(!serialized.includes(forbidden), `order must not contain: ${forbidden}`);
    }
  });
});
