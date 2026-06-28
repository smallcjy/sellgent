import 'dotenv/config';
import type { RetryConfig } from '../llm/retry.js';

/**
 * 全局配置：凭证与运行参数全部经环境变量注入（NF-3.1）。
 * 代码不绑定具体 LLM 厂商——切换厂商只需改 .env 的 base_url / model。
 */
export interface Config {
  llm: {
    apiKey: string;
    baseURL: string;
    model: string;
    /** 单次 LLM 请求超时（毫秒）。 */
    timeoutMs: number;
  };
  /** 重试参数（v0.0.2 新增韧性层）。 */
  retry: RetryConfig;
  /** 会话状态 / 上下文管理参数（v0.0.4）。 */
  session: SessionConfig;
  maxRounds: number;
  logFile: string;
  /** Ctrl+C 双击退出窗口（毫秒，v0.0.5）。空闲态窗口内再次 Ctrl+C 视为安全退出。 */
  ctrlCExitWindowMs: number;
  /** 管控契约层配置（v0.0.6，实现计划 §4.7）。硬门无禁用开关（NF-7.2）。 */
  gate: GateConfig;
  /** 只读 trace 旁路配置（v0.1.0，实现计划 §4.6）。 */
  trace: TraceConfig;
  /** 平台适配层 / ERP 接入配置（v0.1.1，实现计划 §4.6）。凭证缺失回退 Mock。 */
  erp: ErpConfig;
  /** 平台三选一（v0.2.1，§4.6）：PLATFORM 环境变量选 mock / hupun / shopify，默认 mock。 */
  platform: PlatformChoice;
  /** Shopify 接入配置（v0.2.1，§4.6）。凭证缺失回退 Mock。 */
  shopify: ShopifyConfig;
}

/**
 * 平台三选一（v0.2.1，§10-3 定档）。单一枚举语义无歧义——区别于 v0.1.2 单一 erp.enabled 布尔，
 * 三平台用双布尔会出现「两个 enabled 同时 true」的二义性。非法 / 缺失值安全回退 'mock'（NF-2.6）。
 */
export type PlatformChoice = 'mock' | 'hupun' | 'shopify';

/**
 * Shopify 接入配置（v0.2.1，NF-2.6 / NF-7.4）。
 *
 * 沿用 ErpConfig 体例：凭证缺失不退出（区别于 LLM required），由装配层据「platform + 凭证齐全」
 * 决定，缺失安全回退 Mock。本段只含连接 / 退避参数——绝不含任何「关闭确认门 / 跳过 gate /
 * 写免确认」开关（NF-7.4，硬门是内核红线，Config 物理上引用不到）。
 */
export interface ShopifyConfig {
  shop: string; // <shop>.myshopify.com（缺失 → 装配回退 Mock）
  accessToken: string; // 缺失 → 回退 Mock；绝不日志化（不变量 4 / NF-3.1）
  apiVersion: string; // 默认 '2026-04'（§10-4 冒烟确认稳定版）
  timeoutMs: number;
  /** 写超时（可独立于读；写不重试，超时即 unknown，宜短）。 */
  writeTimeoutMs: number;
  retry: RetryConfig; // 只用于读路径退避
}

/**
 * 平台适配层 / ERP 接入配置（v0.1.1，NF-2.6 / 不变量 5）。
 *
 * 区别于 LLM 凭证（required 必填、缺失退出）——ERP 是可 Mock 的执行层，凭证缺失不退出、
 * 由装配层回退 Mock，保证 CI / 无凭证环境全链路可跑。
 * 注意：本段只含连接 / 退避配置——绝不含任何「关闭确认门 / 跳过 gate」开关（NF-7.4）。
 */
export interface ErpConfig {
  /** 是否启用真实 ERP（HupunAdapter）；false 或凭证缺失 → 装配层注入 Mock。 */
  enabled: boolean;
  appKey: string; // 缺失则 enabled 视为 false（装配层判定）
  secret: string; // 缺失则 enabled 视为 false；绝不日志化（不变量 4）
  baseURL: string;
  timeoutMs: number;
  /**
   * 写超时（v0.1.2，毫秒）。可独立于读 timeoutMs——写不进自动重试，超时即标 unknown，
   * 宁可早暴露不确定性让用户核对，故写超时可短于读（实现计划 §4.6 / NF-7.4）。
   */
  writeTimeoutMs: number;
  retry: RetryConfig; // 复用既有 RetryConfig 形状（独立于 LLM retry 数值）
}

/**
 * 只读 trace 旁路配置（v0.1.0，NF-7.4 / 不变量 5）。
 * 注意：本段只有「trace 是否开启」一个开关——绝不含任何「禁用硬门 / 关闭确认 / 跳过分级」
 * 字段。硬门覆盖项是内核常量，Config 物理上引用不到它（硬门在统一配置体系下仍打不穿）。
 */
export interface TraceConfig {
  /** trace 是否开启（TRACE_ENABLED，默认 false：生产零开销优先）。关闭时注入 NoopTraceSink。 */
  enabled: boolean;
}

/**
 * 管控契约层配置（v0.0.6，NF-7.1 / NF-7.2）。全经环境变量注入。
 * 注意：这里没有「disableHardGate」之类字段——硬门是内核红线，Config 物理上引用不到它。
 * 可配的只有「一般风险规则阈值 / 硬门红线数值」，红线本身不可关。
 */
export interface GateConfig {
  /** 一般高危：降价跌幅超此 → high（GATE_PRICE_DROP_HIGH_PCT，默认 0.5）。 */
  priceDropHighPct: number;
  /** 硬门红线：降价跌幅超此 → 强制人工（GATE_PRICE_DROP_GATE_PCT，默认 0.7）。 */
  priceDropGatePct: number;
  /** 库存波动超此占比 → high（GATE_STOCK_CHANGE_HIGH_PCT，默认 0.5）。 */
  stockChangeHighPct: number;
  /** 同一意图连续拒绝达此值 → 回退人工（GATE_REJECT_THRESHOLD，默认 2）。 */
  rejectThreshold: number;
  /** low 风险是否免确认（GATE_LOW_AUTO_APPROVE，默认 false，保守）。 */
  lowAutoApprove: boolean;
  /** 选用哪个内置策略（GATE_POLICY，默认 'default'）。 */
  policy: 'default' | 'lenient';
}

/** 会话状态层配置（v0.0.4，实现计划 §4.6）。预算 = 窗口 − 输出安全余量。 */
export interface SessionConfig {
  /** 上下文窗口 token 数。 */
  contextWindowTokens: number;
  /** 输出安全余量 token 数（为本轮模型输出留空间）。 */
  outputReserveTokens: number;
  /** 至少保留的最近回合数（即便单回合超预算也保，避免发空）。 */
  minKeepTurns: number;
  /** 字符折算系数（约 N 字符 / token）。 */
  charsPerToken: number;
  /** 会话落盘文件路径。 */
  sessionFile: string;
}

function required(name: string): string {
  const v = process.env[name];
  if (!v || v.trim() === '') {
    throw new Error(
      `Missing required environment variable ${name}. Copy .env.example to .env and fill in the actual values.`,
    );
  }
  return v.trim();
}

/** 读取可选数值型环境变量，缺省或非法时回退到默认值。 */
function numberEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw == null || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

/** 读取可选布尔型环境变量（'true'/'1' 为真），缺省回退默认值。 */
function boolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw == null || raw.trim() === '') return fallback;
  const v = raw.trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes';
}

/** 平台选择解析（v0.2.1）：仅 'hupun' / 'shopify' 有效，其余（含缺失 / 非法）安全回退 'mock'（NF-2.6）。 */
function parsePlatform(raw: string | undefined): PlatformChoice {
  return raw === 'hupun' || raw === 'shopify' ? raw : 'mock';
}

export function loadConfig(): Config {
  return {
    llm: {
      apiKey: required('LLM_API_KEY'),
      baseURL: required('LLM_BASE_URL'),
      model: required('LLM_MODEL'),
      timeoutMs: numberEnv('LLM_TIMEOUT_MS', 60000),
    },
    retry: {
      maxRetries: numberEnv('RETRY_MAX_RETRIES', 3),
      baseDelayMs: numberEnv('RETRY_BASE_DELAY_MS', 1000),
      maxDelayMs: numberEnv('RETRY_MAX_DELAY_MS', 30000),
    },
    session: {
      contextWindowTokens: numberEnv('SESSION_CONTEXT_WINDOW_TOKENS', 32000),
      outputReserveTokens: numberEnv('SESSION_OUTPUT_RESERVE_TOKENS', 8000),
      minKeepTurns: numberEnv('SESSION_MIN_KEEP_TURNS', 2),
      charsPerToken: numberEnv('SESSION_CHARS_PER_TOKEN', 4),
      sessionFile: process.env.SESSION_FILE ?? 'sessions/last.jsonl',
    },
    maxRounds: numberEnv('MAX_ROUNDS', 10),
    logFile: process.env.LOG_FILE ?? 'logs/operations.jsonl',
    ctrlCExitWindowMs: numberEnv('CTRL_C_EXIT_WINDOW_MS', 1000),
    gate: {
      priceDropHighPct: numberEnv('GATE_PRICE_DROP_HIGH_PCT', 0.5),
      priceDropGatePct: numberEnv('GATE_PRICE_DROP_GATE_PCT', 0.7),
      stockChangeHighPct: numberEnv('GATE_STOCK_CHANGE_HIGH_PCT', 0.5),
      rejectThreshold: numberEnv('GATE_REJECT_THRESHOLD', 2),
      lowAutoApprove: boolEnv('GATE_LOW_AUTO_APPROVE', false),
      policy: process.env.GATE_POLICY === 'lenient' ? 'lenient' : 'default',
    },
    // 本版唯一新增配置位：trace 开关。沿用 boolEnv 缺省回退（非法值回退默认，NF-2.x）。
    // 绝不在此（或别处）新增任何「禁用硬门 / 关闭确认 / 跳过分级」字段（NF-7.4 / 不变量 5）。
    trace: {
      enabled: boolEnv('TRACE_ENABLED', false),
    },
    // v0.1.1 平台适配层：ERP 接入配置。
    // 注意：不用 required()——ERP 凭证缺失不退出（区别于 LLM），装配层据 enabled+凭证齐全决定二选一。
    // 绝不在此新增任何「禁用硬门 / 关闭确认 / 跳过分级」字段（NF-7.4 / 不变量 5）。
    erp: {
      enabled: boolEnv('ERP_ENABLED', false), // 默认关（CI / 无凭证默认 Mock）
      appKey: process.env.ERP_APP_KEY ?? '',
      secret: process.env.ERP_SECRET ?? '',
      baseURL: process.env.ERP_BASE_URL ?? 'https://open-api.hupun.com/api',
      timeoutMs: numberEnv('ERP_TIMEOUT_MS', 10000),
      // 写超时默认短于读（写不重试，超时即 unknown，早暴露更安全，§4.6）。
      writeTimeoutMs: numberEnv('ERP_WRITE_TIMEOUT_MS', 8000),
      retry: {
        maxRetries: numberEnv('ERP_RETRY_MAX_RETRIES', 2), // 读路径退避保守（不放大限流）
        baseDelayMs: numberEnv('ERP_RETRY_BASE_DELAY_MS', 500),
        maxDelayMs: numberEnv('ERP_RETRY_MAX_DELAY_MS', 8000),
      },
    },
    // v0.2.1 平台三选一：PLATFORM 选 mock / hupun / shopify（非法 / 缺失安全回退 mock，NF-2.6）。
    platform: parsePlatform(process.env.PLATFORM),
    // v0.2.1 Shopify 接入：沿用 ErpConfig 体例，凭证缺失不 required()（装配层判齐全回退 Mock）。
    // 绝不在此（或别处）新增任何「禁用硬门 / 关闭确认 / 跳过分级」字段（NF-7.4 / 不变量结构守护）。
    shopify: {
      shop: process.env.SHOPIFY_SHOP ?? '',
      accessToken: process.env.SHOPIFY_ACCESS_TOKEN ?? '', // 缺失回退 Mock；绝不日志化（不变量 4）
      apiVersion: process.env.SHOPIFY_API_VERSION ?? '2026-04',
      timeoutMs: numberEnv('SHOPIFY_TIMEOUT_MS', 10000),
      // 写超时默认短于读（写不重试，超时即 unknown，早暴露更安全，§4.6）。
      writeTimeoutMs: numberEnv('SHOPIFY_WRITE_TIMEOUT_MS', 8000),
      retry: {
        maxRetries: numberEnv('SHOPIFY_RETRY_MAX_RETRIES', 2),
        baseDelayMs: numberEnv('SHOPIFY_RETRY_BASE_DELAY_MS', 500),
        maxDelayMs: numberEnv('SHOPIFY_RETRY_MAX_DELAY_MS', 8000),
      },
    },
  };
}

/** 上下文 token 预算 = max(0, 窗口 − 输出安全余量)（实现计划 §4.6）。 */
export function contextBudget(session: SessionConfig): number {
  return Math.max(0, session.contextWindowTokens - session.outputReserveTokens);
}
