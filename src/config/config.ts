import dotenv from 'dotenv';
import { join } from 'node:path';
import type { RetryConfig } from '../llm/retry.js';
import { fetchShopifyToken } from '../platform/shopify/token.js';
import { setEnv } from '../env/writter.js';
import { getBaseDir } from '../env/baseDir.js';
import { isDebugEnabled } from '../logging/debug.js';

// .env 显式以运行时基准目录为准（SEA 打包后为 exe 所在目录，开发态为 cwd）——
// 不再用隐式的 'dotenv/config'（其相对路径解析基于 cwd，双击 exe 时不可靠，打包构建 §资源路径）。
dotenv.config({ path: join(getBaseDir(), '.env') });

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
  /** Debug 诊断日志开关（DEBUG_ENABLED，默认 false）。控制排障 / debug 日志是否输出。 */
  debug: DebugConfig;
  /** 平台二选一（PLATFORM 环境变量选 mock / shopify，默认 mock）。 */
  platform: PlatformChoice;
  /** Shopify 接入配置（v0.2.1，§4.6）。凭证缺失回退 Mock。 */
  shopify: ShopifyConfig;
  /** 订单线运行参数（v0.3.2，§4.6）。只含读侧分页 / 默认筛选窗——绝不含门控削弱开关（NF-7.4）。 */
  order: OrderConfig;
  /** 工作流模板层配置（v0.3.3，§4.3）。只含 compute_response_price 的默认封顶跌幅比例。 */
  workflow: WorkflowConfig;
}

/**
 * 工作流模板层配置（v0.3.3，NF-2.2 / 不变量 3）。
 *
 * responsePriceDropCapPct 是 compute_response_price 的**软建议**封顶跌幅比例，与 gate 的
 * priceDropGatePct（硬门红线）语义不同、物理独立——两条独立生效的红线，谁更严按谁。
 * 本字段绝不影响 gate / 确认门（NF-7.4）：即便这里配得再宽松，gate 硬门仍独立判定实际跌幅。
 */
export interface WorkflowConfig {
  /** compute_response_price 默认封顶跌幅比例（WORKFLOW_RESPONSE_PRICE_DROP_CAP_PCT，默认 0.3）。 */
  responsePriceDropCapPct: number;
}

/**
 * 订单线配置（v0.3.2，NF-7.4）。
 *
 * 只含**只读**侧的初值：列订单游标分页页大小、默认筛选时间窗（天）——都是安全的运行参数。
 * 绝不含任何「关闭确认门 / 跳过 gate / 履约免确认」开关：履约是内核红线（fulfill_order
 * baseRisk 恒 high + 硬门后置改写），Config 物理上引用不到它（NF-7.4 / 不变量 2）。
 */
export interface OrderConfig {
  /** 列订单 query 的分页页大小初值（下推适配器；缺省偏保守）。 */
  defaultPageSize: number;
  /**
   * 订单筛选的默认时间窗（天）：未显式给 since 时的默认回看窗口初值。缺省 30。
   * 只影响只读列举 / 筛选范围，绝不影响写通路 / 确认门。
   */
  defaultFilterWindowDays: number;
}

/**
 * 平台选择（§10-3 定档）。单一枚举语义无歧义。非法 / 缺失值安全回退 'mock'（NF-2.6）。
 */
export type PlatformChoice = 'mock' | 'shopify';

/**
 * Shopify 接入配置（v0.2.1，NF-2.6 / NF-7.4）。
 *
 * 凭证缺失不退出（区别于 LLM required），由装配层据「platform + 凭证齐全」
 * 决定，缺失安全回退 Mock，保证 CI / 无凭证环境全链路可跑。本段只含连接 / 退避参数——
 * 绝不含任何「关闭确认门 / 跳过 gate / 写免确认」开关（NF-7.4，硬门是内核红线，
 * Config 物理上引用不到）。
 */
export interface ShopifyConfig {
  shop: string; // <shop>.myshopify.com（缺失 → 装配回退 Mock）
  client_id: string;
  client_secret: string;
  accessToken: string; // 缺失 → 回退 Mock；绝不日志化（不变量 4 / NF-3.1）
  accessTokenTimeoutTimestampMs: number; // accessToken 过期时间戳（毫秒）
  apiVersion: string; // 默认 '2026-04'（§10-4 冒烟确认稳定版）
  timeoutMs: number;
  /** 写超时（可独立于读；写不重试，超时即 unknown，宜短）。 */
  writeTimeoutMs: number;
  retry: RetryConfig; // 只用于读路径退避
  /**
   * 只读批量 cost 限流参数（v0.2.2，§4.7 / NF-7.4）。只含 cost 预估 / 并发上限 / 退避上限——
   * 绝不含「关闭确认 / 跳过 gate / 写免确认」开关（硬门是内核红线，Config 物理引用不到）。
   * cost 退避 / 动态并发只施只读路径（不变量 1）。
   */
  rateLimit: { estimatedListPageCost: number; maxReadConcurrency: number; maxBackoffMs: number };
  /**
   * 游标分页参数（v0.2.2，§4.7）。defaultPageSize 为 list query 的 first 初值。
   * v0.3.1 加：variantsFirst / levelsFirst 为 variant / location 拉取页大小初值（§1.1 可调，
   * 缺省偏小保守；超大集分页拉全留运行时冒烟）。
   */
  pagination: { defaultPageSize: number; variantsFirst: number; levelsFirst: number };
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
 * Debug 诊断日志配置。只含「是否输出诊断日志」一个开关——绝不含任何门控削弱字段（NF-7.4）。
 * 注意：debug 输出的实际 gating 由 src/logging/debug.ts 直接读 process.env 完成（供无 Config
 * 句柄的深层适配器调用点直接用）；这里的 enabled 只作 Config 层的可见镜像与启动期呈现，
 * 语义与 debugLog 的判定一致（DEBUG_ENABLED，遗留别名 SHOPIFY_DEBUG）。
 */
export interface DebugConfig {
  /** debug 日志是否开启（DEBUG_ENABLED / 遗留别名 SHOPIFY_DEBUG 任一为真即开，默认 false）。 */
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
  /**
   * P1 跨重启输入历史文件路径（v0.4.1，NF-4.2）。只存用户敲的原始指令文本，
   * 独立于会话历史 / 审计日志；强制 .gitignore（不做内容脱敏扫描，见需求 §2.3）。
   * 缺省 'sessions/.input_history'。
   */
  inputHistoryFile: string;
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

/** 平台选择解析：仅 'shopify' 有效，其余（含缺失 / 非法）安全回退 'mock'（NF-2.6）。 */
function parsePlatform(raw: string | undefined): PlatformChoice {
  return raw === 'shopify' ? raw : 'mock';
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
      sessionFile: process.env.SESSION_FILE ?? join(getBaseDir(), 'sessions', 'last.jsonl'),
      inputHistoryFile:
        process.env.INPUT_HISTORY_FILE ?? join(getBaseDir(), 'sessions', '.input_history'),
    },
    maxRounds: numberEnv('MAX_ROUNDS', 10),
    logFile: process.env.LOG_FILE ?? join(getBaseDir(), 'logs', 'operations.jsonl'),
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
    // Debug 诊断日志开关。复用 isDebugEnabled() 作单一事实来源，保证 Config 层的镜像值
    // 与深层 debugLog 的实际 gating 语义完全一致（DEBUG_ENABLED / 遗留别名 SHOPIFY_DEBUG）。
    debug: {
      enabled: isDebugEnabled(),
    },
    // 平台二选一：PLATFORM 选 mock / shopify（非法 / 缺失安全回退 mock，NF-2.6）。
    platform: parsePlatform(process.env.PLATFORM),
    // v0.2.1 Shopify 接入：凭证缺失不 required()（装配层判齐全回退 Mock）。
    // 绝不在此（或别处）新增任何「禁用硬门 / 关闭确认 / 跳过分级」字段（NF-7.4 / 不变量结构守护）。
    shopify: {
      shop: process.env.SHOPIFY_SHOP ?? '',
      client_id: process.env.SHOPIFY_CLIENT_ID ?? '',
      client_secret: process.env.SHOPIFY_CLIENT_SECRET ?? '',
      accessToken: process.env.SHOPIFY_ACCESS_TOKEN ?? '', // 缺失回退 Mock；绝不日志化（不变量 4）
      accessTokenTimeoutTimestampMs: numberEnv('SHOPIFY_ACCESS_TOKEN_TIMEOUT_TIMESTAMP_MS', 0),
      apiVersion: process.env.SHOPIFY_API_VERSION ?? '2026-04',
      timeoutMs: numberEnv('SHOPIFY_TIMEOUT_MS', 10000),
      // 写超时默认短于读（写不重试，超时即 unknown，早暴露更安全，§4.6）。
      writeTimeoutMs: numberEnv('SHOPIFY_WRITE_TIMEOUT_MS', 8000),
      retry: {
        maxRetries: numberEnv('SHOPIFY_RETRY_MAX_RETRIES', 2),
        baseDelayMs: numberEnv('SHOPIFY_RETRY_BASE_DELAY_MS', 500),
        maxDelayMs: numberEnv('SHOPIFY_RETRY_MAX_DELAY_MS', 8000),
      },
      // v0.2.2 只读批量限流 / 分页（§6 定档缺省值，缺失安全回退）。初值偏保守：
      // 并发 3 避免撞限流、单页 cost 估高、退避上限 30s 防死等、page size 50。
      // 绝不在此（或别处）新增任何「禁用硬门 / 关闭确认 / 写免确认」字段（NF-7.4）。
      rateLimit: {
        estimatedListPageCost: numberEnv('SHOPIFY_RATE_LIMIT_ESTIMATED_LIST_PAGE_COST', 50),
        maxReadConcurrency: numberEnv('SHOPIFY_RATE_LIMIT_MAX_READ_CONCURRENCY', 3),
        maxBackoffMs: numberEnv('SHOPIFY_RATE_LIMIT_MAX_BACKOFF_MS', 30_000),
      },
      pagination: {
        defaultPageSize: numberEnv('SHOPIFY_PAGE_SIZE', 50),
        // v0.3.1：variant / location 拉取页大小初值（缺省偏小，可调；超大集分页拉全留冒烟，§1.1）。
        variantsFirst: numberEnv('SHOPIFY_VARIANTS_PAGE_SIZE', 50),
        levelsFirst: numberEnv('SHOPIFY_LOCATIONS_PAGE_SIZE', 20),
      },
    },
    // v0.3.2 订单线运行参数：只读分页页大小 + 默认筛选时间窗。缺省偏保守，非法值回退默认（NF-2.x）。
    // 绝不在此（或别处）新增任何「禁用硬门 / 关闭确认 / 履约免确认」字段（NF-7.4 / 不变量 2）。
    order: {
      defaultPageSize: numberEnv('ORDER_PAGE_SIZE', 50),
      defaultFilterWindowDays: numberEnv('ORDER_DEFAULT_FILTER_WINDOW_DAYS', 30),
    },
    // v0.3.3 工作流模板层：compute_response_price 默认封顶跌幅比例（软建议，与 gate 硬门物理独立）。
    // 绝不在此（或别处）新增任何「禁用硬门 / 关闭确认 / 跳过分级」字段（NF-7.4 / 不变量 3/4）。
    workflow: {
      responsePriceDropCapPct: numberEnv('WORKFLOW_RESPONSE_PRICE_DROP_CAP_PCT', 0.3),
    },
  };
}

/**
 * 启动期配置自愈（v0.4.1，实现计划 §4.3 / NF-x.1~x.3，修复三个复合缺陷）：
 * ① 改 async 且要求被 caller await（不再 fire-and-forget）；
 * ② 直接接收并原地更新 main() 持有的同一个 config 对象（不再内部另开 loadConfig() 产生摸不到的副本）；
 * ③ 续期成功后由 checkShopifyConfig 同步 process.env（同进程内后续 loadConfig() 也能读到新值）。
 * 续期失败时错误向上抛出，由 main() 的 try/catch 统一兜 process.exit(1)（NF-3.1，不允许带无效 token 静默启动）。
 */
export async function checkConfig(config: Config): Promise<void> {
  await checkShopifyConfig(config.shopify);
}

//**                     CHECK FUNTION SET                                                    **/
export async function checkShopifyConfig(cfg: ShopifyConfig): Promise<void> {
  if ( cfg.accessToken=="" || cfg.accessTokenTimeoutTimestampMs <= Date.now()) {
    const tokenResult = await fetchShopifyToken({
      shop: cfg.shop,
      clientId: cfg.client_id,
      clientSecret: cfg.client_secret,
      timeoutMs: cfg.timeoutMs,
    });

    cfg.accessToken = tokenResult.accessToken;
    cfg.accessTokenTimeoutTimestampMs = Date.now() + tokenResult.expiresIn * 1000;

    await setEnv('SHOPIFY_ACCESS_TOKEN', cfg.accessToken);
    await setEnv(
      'SHOPIFY_ACCESS_TOKEN_TIMEOUT_TIMESTAMP_MS',
      cfg.accessTokenTimeoutTimestampMs.toString(),
    );
    // ★缺陷3修复：同步进程内 env——同进程内后续任何 loadConfig() / 直接读 process.env
    // 的调用点都能立即看到新 token，不必等待进程重启。
    process.env.SHOPIFY_ACCESS_TOKEN = cfg.accessToken;
    process.env.SHOPIFY_ACCESS_TOKEN_TIMEOUT_TIMESTAMP_MS = cfg.accessTokenTimeoutTimestampMs.toString();
  }
}

/** 上下文 token 预算 = max(0, 窗口 − 输出安全余量)（实现计划 §4.6）。 */
export function contextBudget(session: SessionConfig): number {
  return Math.max(0, session.contextWindowTokens - session.outputReserveTokens);
}
