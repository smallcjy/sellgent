import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, checkConfig, checkShopifyConfig } from './config.js';

/**
 * 配置测试：
 * - trace 段：默认值 / 非法值回退。
 * - 硬门打不穿的结构性证明：穷举 Config 可配位无「禁用硬门 / 关闭确认」字段。
 *
 * 注：loadConfig 需 LLM_API_KEY / LLM_BASE_URL / LLM_MODEL；测试前注入再清理。
 */

function withEnv(env: Record<string, string | undefined>, fn: () => void): void;
function withEnv(env: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void>;
function withEnv(
  env: Record<string, string | undefined>,
  fn: () => void | Promise<void>,
): void | Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) saved[k] = process.env[k];
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = (): void => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  // checkConfig 相关测试须 await 异步 fn 完成后才恢复 env（否则 restore 会在
  // 断言/续期逻辑跑完前就把 env 改回去，误判为「未生效」）。同步调用方行为不变。
  let result: void | Promise<void>;
  try {
    result = fn();
  } catch (err) {
    restore();
    throw err;
  }
  if (result instanceof Promise) {
    return result.then(restore, (err) => {
      restore();
      throw err;
    });
  }
  restore();
  return undefined;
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

test('trace.enabled 非法值回退默认 false', () => {
  withEnv({ ...BASE, TRACE_ENABLED: 'maybe' }, () => {
    assert.equal(loadConfig().trace.enabled, false);
  });
});

test('debug.enabled 默认关（DEBUG_ENABLED / SHOPIFY_DEBUG 均缺省 → false）', () => {
  withEnv({ ...BASE, DEBUG_ENABLED: undefined, SHOPIFY_DEBUG: undefined }, () => {
    assert.equal(loadConfig().debug.enabled, false);
  });
});

test('debug.enabled 可经 DEBUG_ENABLED 开启', () => {
  withEnv({ ...BASE, DEBUG_ENABLED: 'true', SHOPIFY_DEBUG: undefined }, () => {
    assert.equal(loadConfig().debug.enabled, true);
  });
  withEnv({ ...BASE, DEBUG_ENABLED: '1', SHOPIFY_DEBUG: undefined }, () => {
    assert.equal(loadConfig().debug.enabled, true);
  });
});

test('debug.enabled 兼容遗留别名 SHOPIFY_DEBUG（任一为真即开）', () => {
  withEnv({ ...BASE, DEBUG_ENABLED: undefined, SHOPIFY_DEBUG: '1' }, () => {
    assert.equal(loadConfig().debug.enabled, true);
  });
});

test('debug.enabled 非法值回退默认 false', () => {
  withEnv({ ...BASE, DEBUG_ENABLED: 'maybe', SHOPIFY_DEBUG: undefined }, () => {
    assert.equal(loadConfig().debug.enabled, false);
  });
});

test('硬门打不穿：Config 无任何「禁用硬门 / 关闭确认 / 跳过分级」字段', () => {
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

// ── 平台二选一 + Shopify 配置段 ──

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

test('platform 非法值安全回退 mock', () => {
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
      assert.equal(s.apiVersion, '2026-04');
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

test('shopify 段无任何禁用硬门字段', () => {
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

test('shopify：rateLimit / pagination 默认值', () => {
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

// ── 订单线运行参数 ──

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

test('order 段无任何禁用硬门 / 履约免确认字段', () => {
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

// fetchShopifyToken 未暴露 fetchFn 注入点给 checkShopifyConfig 的调用路径，
// 故这里桩 global.fetch（checkShopifyConfig → fetchShopifyToken 内部 opts.fetchFn ?? fetch）。

function stubGlobalFetch(handler: () => { access_token: string; expires_in: number }): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    const body = handler();
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ access_token: body.access_token, expires_in: body.expires_in, scope: '' }),
    } as unknown as Response;
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

test('checkConfig(config) 原地更新 main() 持有的同一个 config.shopify', async () => {
  const restore = stubGlobalFetch(() => ({ access_token: 'shpat_renewed_abc', expires_in: 7200 }));
  try {
    await withEnv(
      {
        ...BASE,
        SHOPIFY_SHOP: 'demo.myshopify.com',
        SHOPIFY_CLIENT_ID: 'cid',
        SHOPIFY_CLIENT_SECRET: 'csecret',
        SHOPIFY_ACCESS_TOKEN: '', // 空 → 触发续期
        SHOPIFY_ACCESS_TOKEN_TIMEOUT_TIMESTAMP_MS: '0',
      },
      async () => {
        const config = loadConfig();
        const before = config.shopify.accessToken;
        assert.equal(before, '');
        const returned = checkConfig(config); // 未 await 前应是 Promise
        assert.ok(typeof (returned as Promise<void>).then === 'function');
        await returned;
        // 续期结果写回 main() 实际持有的同一个 config 对象，不是另一份 loadConfig() 副本。
        assert.equal(config.shopify.accessToken, 'shpat_renewed_abc');
        assert.ok(config.shopify.accessTokenTimeoutTimestampMs > Date.now());
      },
    );
  } finally {
    restore();
  }
});

test('续期成功后 process.env.SHOPIFY_ACCESS_TOKEN(_TIMEOUT_TIMESTAMP_MS) 被同步更新', async () => {
  const restore = stubGlobalFetch(() => ({ access_token: 'shpat_env_synced', expires_in: 1800 }));
  try {
    await withEnv(
      {
        ...BASE,
        SHOPIFY_SHOP: 'demo.myshopify.com',
        SHOPIFY_CLIENT_ID: 'cid',
        SHOPIFY_CLIENT_SECRET: 'csecret',
        SHOPIFY_ACCESS_TOKEN: '',
        SHOPIFY_ACCESS_TOKEN_TIMEOUT_TIMESTAMP_MS: '0',
      },
      async () => {
        const config = loadConfig();
        await checkConfig(config);
        // process.env 立即反映新值，不必等待进程重启 / 下次 loadConfig()。
        assert.equal(process.env.SHOPIFY_ACCESS_TOKEN, 'shpat_env_synced');
        assert.ok(Number(process.env.SHOPIFY_ACCESS_TOKEN_TIMEOUT_TIMESTAMP_MS) > Date.now());
        // 同进程内再次 loadConfig() 也应读到新值。
        const reloaded = loadConfig();
        assert.equal(reloaded.shopify.accessToken, 'shpat_env_synced');
      },
    );
  } finally {
    restore();
  }
});

test('checkConfig：token 未过期且非空 → 不触发续期（不误发请求）', async () => {
  let called = false;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    called = true;
    throw new Error('should not be called');
  }) as typeof fetch;
  try {
    await withEnv(
      {
        ...BASE,
        SHOPIFY_SHOP: 'demo.myshopify.com',
        SHOPIFY_ACCESS_TOKEN: 'shpat_still_valid',
        SHOPIFY_ACCESS_TOKEN_TIMEOUT_TIMESTAMP_MS: String(Date.now() + 3600_000),
      },
      async () => {
        const config = loadConfig();
        await checkConfig(config);
        assert.equal(config.shopify.accessToken, 'shpat_still_valid'); // 未被覆盖
      },
    );
    assert.equal(called, false);
  } finally {
    globalThis.fetch = original;
  }
});

test('checkConfig：续期失败（网络断）→ 抛错，供 main() catch → exit', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('simulated network failure');
  }) as typeof fetch;
  try {
    await withEnv(
      {
        ...BASE,
        SHOPIFY_SHOP: 'demo.myshopify.com',
        SHOPIFY_CLIENT_ID: 'cid',
        SHOPIFY_CLIENT_SECRET: 'csecret',
        SHOPIFY_ACCESS_TOKEN: '',
        SHOPIFY_ACCESS_TOKEN_TIMEOUT_TIMESTAMP_MS: '0',
      },
      async () => {
        const config = loadConfig();
        await assert.rejects(checkConfig(config));
      },
    );
  } finally {
    globalThis.fetch = original;
  }
});

test('checkShopifyConfig：续期失败不日志化凭证（错误 message 不含 secret）', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('simulated network failure');
  }) as typeof fetch;
  try {
    const cfg = loadConfig();
    cfg.shopify.shop = 'demo.myshopify.com';
    cfg.shopify.client_secret = 'super-secret-value';
    cfg.shopify.accessToken = '';
    cfg.shopify.accessTokenTimeoutTimestampMs = 0;
    try {
      await checkShopifyConfig(cfg.shopify);
      assert.fail('expected rejection');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      assert.ok(!msg.includes('super-secret-value'));
    }
  } finally {
    globalThis.fetch = original;
  }
});

// ── Browser 配置段 ──

test('browser：无 BROWSER_* 环境变量 → browser 字段 undefined（NF-7.1 tech-neutral）', () => {
  withEnv(
    {
      ...BASE,
      BROWSER_ENGINE: undefined,
      BROWSER_PROFILE_PATH: undefined,
      BROWSER_SESSION_FILE: undefined,
      BROWSER_HEADLESS: undefined,
      BROWSER_COMMAND_TIMEOUT: undefined,
    },
    () => {
      const config = loadConfig();
      assert.equal(config.browser, undefined);
    },
  );
});

test('browser：所有 BROWSER_* 环境变量设置 → browser 对象包含所有字段', () => {
  withEnv(
    {
      ...BASE,
      BROWSER_ENGINE: 'chromium',
      BROWSER_PROFILE_PATH: '/path/to/profile',
      BROWSER_SESSION_FILE: '/custom/session.json',
      BROWSER_HEADLESS: 'true',
      BROWSER_COMMAND_TIMEOUT: '30000',
    },
    () => {
      const config = loadConfig();
      assert.ok(config.browser);
      assert.equal(config.browser.engine, 'chromium');
      assert.equal(config.browser.profilePath, '/path/to/profile');
      assert.equal(config.browser.sessionFile, '/custom/session.json');
      assert.equal(config.browser.headless, true);
      assert.equal(config.browser.commandTimeout, 30000);
    },
  );
});

test('browser：只设置 BROWSER_ENGINE → browser 对象包含 engine + sessionFile 默认值', () => {
  withEnv(
    {
      ...BASE,
      BROWSER_ENGINE: 'firefox',
      BROWSER_PROFILE_PATH: undefined,
      BROWSER_SESSION_FILE: undefined,
      BROWSER_HEADLESS: undefined,
      BROWSER_COMMAND_TIMEOUT: undefined,
    },
    () => {
      const config = loadConfig();
      assert.ok(config.browser);
      assert.equal(config.browser.engine, 'firefox');
      assert.equal(config.browser.sessionFile, '.claude/browser_session.json');
      assert.equal(config.browser.profilePath, undefined);
      assert.equal(config.browser.headless, undefined);
      assert.equal(config.browser.commandTimeout, undefined);
    },
  );
});

test('browser：BROWSER_HEADLESS=true → headless: true', () => {
  withEnv({ ...BASE, BROWSER_HEADLESS: 'true' }, () => {
    const config = loadConfig();
    assert.ok(config.browser);
    assert.equal(config.browser.headless, true);
  });
});

test('browser：BROWSER_HEADLESS=false 或其他值 → headless: undefined', () => {
  withEnv({ ...BASE, BROWSER_HEADLESS: 'false' }, () => {
    const config = loadConfig();
    assert.ok(config.browser);
    assert.equal(config.browser.headless, undefined);
  });
  withEnv({ ...BASE, BROWSER_HEADLESS: '1' }, () => {
    const config = loadConfig();
    assert.ok(config.browser);
    assert.equal(config.browser.headless, undefined);
  });
  withEnv({ ...BASE, BROWSER_HEADLESS: 'yes' }, () => {
    const config = loadConfig();
    assert.ok(config.browser);
    assert.equal(config.browser.headless, undefined);
  });
});

test('browser：BROWSER_COMMAND_TIMEOUT 有效数值 → 正确解析', () => {
  withEnv({ ...BASE, BROWSER_COMMAND_TIMEOUT: '60000' }, () => {
    const config = loadConfig();
    assert.ok(config.browser);
    assert.equal(config.browser.commandTimeout, 60000);
  });
});

test('browser：BROWSER_COMMAND_TIMEOUT 无效值 → undefined', () => {
  withEnv({ ...BASE, BROWSER_COMMAND_TIMEOUT: 'not-a-number' }, () => {
    const config = loadConfig();
    assert.ok(config.browser);
    assert.equal(config.browser.commandTimeout, undefined);
  });
  withEnv({ ...BASE, BROWSER_COMMAND_TIMEOUT: '-1000' }, () => {
    const config = loadConfig();
    assert.ok(config.browser);
    assert.equal(config.browser.commandTimeout, undefined);
  });
  withEnv({ ...BASE, BROWSER_COMMAND_TIMEOUT: '0' }, () => {
    const config = loadConfig();
    assert.ok(config.browser);
    assert.equal(config.browser.commandTimeout, undefined);
  });
});

test('browser：engine 非法值 → engine 字段 undefined', () => {
  withEnv({ ...BASE, BROWSER_ENGINE: 'invalid-engine' }, () => {
    const config = loadConfig();
    assert.ok(config.browser);
    assert.equal(config.browser.engine, undefined);
    // sessionFile 仍应存在（有 BROWSER_ENGINE 环境变量）
    assert.equal(config.browser.sessionFile, '.claude/browser_session.json');
  });
});
