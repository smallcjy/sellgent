import dotenv from 'dotenv';
import { join } from 'node:path';
import type { RetryConfig } from '../llm/retry.js';
import { getBaseDir } from '../env/baseDir.js';
import { isDebugEnabled } from '../logging/debug.js';

// .env 显式以运行时基准目录为准（SEA 打包后为 exe 所在目录，开发态为 cwd）——
// 不再用隐式的 'dotenv/config'（其相对路径解析基于 cwd，双击 exe 时不可靠）。
dotenv.config({ path: join(getBaseDir(), '.env') });

/**
 * 全局配置：凭证与运行参数全部经环境变量注入。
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
  /** 可选稠密检索 provider；缺失时只使用本地 BM25。 */
  embedding?: {
    provider: 'openai-compatible' | 'dashscope';
    apiKey: string;
    baseURL: string;
    model: string;
    dimensions: number;
    version: string;
    timeoutMs: number;
  };
  /** 本地混合检索后的可选 cross-encoder 精排配置。 */
  rerank?: {
    provider: 'dashscope';
    apiKey: string;
    baseURL: string;
    model: string;
    version: string;
    candidateLimit: number;
    minScore: number;
    maxResults: number;
    timeoutMs: number;
  };
  /** 重试参数。 */
  retry: RetryConfig;
  /** 会话状态 / 上下文管理参数。 */
  session: SessionConfig;
  maxRounds: number;
  /** 每个 Run 创建时冻结的任务级时间、provider token 与可选费用限额。 */
  runBudget: RunBudgetConfig;
  logFile: string;
  /** 跨会话 Memory、模板和知识文档的根目录。 */
  memoryDir: string;
  /** 旧版跨会话 Memory JSONL，与 Session 和审计日志相互独立。 */
  memoryFile: string;
  /** 可查询的本地 Memory 数据库；JSONL 一次性导入后仅保留为迁移输入。 */
  memoryDbFile: string;
  /** Ctrl+C 双击退出窗口（毫秒）。空闲态窗口内再次 Ctrl+C 视为安全退出。 */
  ctrlCExitWindowMs: number;
  /** 管控契约层配置。硬门无禁用开关。 */
  gate: GateConfig;
  /** 只读 trace 旁路配置。 */
  trace: TraceConfig;
  /** Debug 诊断日志开关（DEBUG_ENABLED，默认 false）。控制排障 / debug 日志是否输出。 */
  debug: DebugConfig;
  /** Workspace 治理显式启用；关闭时保持既有对话路径。 */
  workspace: { enabled: boolean };
  /** 浏览器自动化配置；字段均可选，未绑定特定实现。 */
  browser?: {
    engine?: 'chrome' | 'firefox' | 'webkit';
    profilePath?: string;
    sessionFile?: string;
    headless?: boolean;
    /** 是否显示浏览器窗口，对应 `BROWSER_HEADED=true`。 */
    headed?: boolean;
    commandTimeout?: number;
    /** 追加在内置 stealth 默认值之后的 Chrome 启动参数，由逗号分隔环境变量提供。 */
    chromeArgs?: string[];
    chromePath?: string;
    startupTimeoutMs?: number;
    cleanupTimeoutMs?: number;
  };
}

export interface RunBudgetConfig {
  /** 只累计进程实际工作的毫秒数；人工等待与进程停机不计入。 */
  activeTimeMs: number;
  providerTokens: number;
  money?: {
    limitUsd: number;
    inputUsdPerMillionTokens: number;
    outputUsdPerMillionTokens: number;
  };
}





/**
 * 只读 trace 旁路配置。
 * 本段只有「trace 是否开启」一个开关——绝不含任何「禁用硬门 / 关闭确认 / 跳过分级」
 * 字段。硬门覆盖项是内核常量，Config 物理上引用不到它。
 */
export interface TraceConfig {
  /** trace 是否开启（TRACE_ENABLED，默认 false：生产零开销优先）。关闭时注入 NoopTraceSink。 */
  enabled: boolean;
}

/**
 * Debug 诊断日志配置。只含「是否输出诊断日志」一个开关——绝不含任何门控削弱字段。
 * 注意：debug 输出的实际 gating 由 src/runtime/logging/debug.ts 直接读 process.env 完成（供无 Config
 * 句柄的深层适配器调用点直接用）；这里的 enabled 只作 Config 层的可见镜像与启动期呈现，
 * 语义与 debugLog 的判定一致（DEBUG_ENABLED，遗留别名 SHOPIFY_DEBUG）。
 */
export interface DebugConfig {
  /** debug 日志是否开启（DEBUG_ENABLED / 遗留别名 SHOPIFY_DEBUG 任一为真即开，默认 false）。 */
  enabled: boolean;
}

/**
 * 写入确认频率：default 逐次确认，accept-writes 仅对敏感写强确认，full-access 自动放行。
 * 向更宽松级别切换本身必须确认；自动放行仍告知用户并以 auto 写入审计。
 */
export type PermissionLevel = 'default' | 'accept-writes' | 'full-access';

/**
 * 管控契约层配置。全经环境变量注入。
 * 权限分级是显式的、用户可控的、被审计的 —— 不是静默的降级。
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
  /** 写入确认级别；由环境变量初始化，并可通过 `/permission` 在运行时切换。 */
  permissionLevel: PermissionLevel;
}

/** 会话状态层配置。预算 = 窗口 − 输出安全余量。 */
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
   * 跨重启输入历史文件路径。只存用户敲的原始指令文本，独立于会话历史 / 审计日志；
   * 强制 .gitignore（不做内容脱敏扫描）。缺省 'sessions/.input_history'。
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

function requiredPositiveInteger(name: string): number {
  const value = Number(required(name));
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Environment variable ${name} must be a positive integer.`);
  }
  return value;
}

function positiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw == null || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Environment variable ${name} must be a positive integer.`);
  }
  return value;
}

function requiredNonNegativeNumber(name: string): number {
  const value = Number(required(name));
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Environment variable ${name} must be a non-negative number.`);
  }
  return value;
}

function loadRunBudgetConfig(
  defaults: Pick<RunBudgetConfig, 'activeTimeMs' | 'providerTokens'>,
): RunBudgetConfig {
  const activeTimeMs = positiveIntegerEnv('RUN_ACTIVE_TIME_BUDGET_MS', defaults.activeTimeMs);
  const providerTokens = positiveIntegerEnv(
    'RUN_PROVIDER_TOKEN_BUDGET',
    defaults.providerTokens,
  );
  const moneyRaw = process.env.RUN_MONEY_BUDGET_USD;
  if (moneyRaw == null || moneyRaw.trim() === '') return { activeTimeMs, providerTokens };
  const limitUsd = Number(moneyRaw);
  if (!Number.isFinite(limitUsd) || limitUsd <= 0 || !Number.isFinite(limitUsd * 1_000_000)) {
    throw new Error('Environment variable RUN_MONEY_BUDGET_USD must be a positive number.');
  }
  return {
    activeTimeMs,
    providerTokens,
    money: {
      limitUsd,
      inputUsdPerMillionTokens: requiredNonNegativeNumber(
        'LLM_INPUT_PRICE_USD_PER_MILLION_TOKENS',
      ),
      outputUsdPerMillionTokens: requiredNonNegativeNumber(
        'LLM_OUTPUT_PRICE_USD_PER_MILLION_TOKENS',
      ),
    },
  };
}

function scaledRunBudgetLimit(name: string, maxRounds: number, perRoundLimit: number): number {
  const value = maxRounds * perRoundLimit;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(
      `Derived ${name} must be a positive safe integer; check MAX_ROUNDS and its per-round limit.`,
    );
  }
  return value;
}

/** 启用 embedding 时严格校验向量空间契约；关闭时不要求任何关联凭证。 */
function loadEmbeddingConfig(): Pick<Config, 'embedding'> {
  if (!boolEnv('EMBEDDING_ENABLED', false)) return {};
  const provider = required('EMBEDDING_PROVIDER');
  if (provider !== 'openai-compatible' && provider !== 'dashscope') {
    throw new Error('EMBEDDING_PROVIDER must be openai-compatible or dashscope.');
  }
  const configuredBaseURL = required('EMBEDDING_BASE_URL').replace(/\/$/, '');
  const baseURL = provider === 'dashscope'
    ? configuredBaseURL.replace(/\/compatible-mode\/v1$/, '/api/v1')
    : configuredBaseURL;
  if (provider === 'dashscope' && !baseURL.endsWith('/api/v1')) {
    throw new Error('DashScope EMBEDDING_BASE_URL must end with /api/v1 or /compatible-mode/v1.');
  }
  return {
    embedding: {
      provider,
      apiKey: required('EMBEDDING_API_KEY'),
      baseURL,
      model: required('EMBEDDING_MODEL'),
      dimensions: requiredPositiveInteger('EMBEDDING_DIMENSIONS'),
      version: required('EMBEDDING_VERSION'),
      timeoutMs: numberEnv('EMBEDDING_TIMEOUT_MS', 60000),
    },
  };
}

function requiredScore(name: string): number {
  const value = Number(required(name));
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`Environment variable ${name} must be a number from 0 to 1.`);
  }
  return value;
}

/** 启用 rerank 时校验专用 endpoint、模型和候选上限之间的约束。 */
function loadRerankConfig(): Pick<Config, 'rerank'> {
  if (!boolEnv('RERANK_ENABLED', false)) return {};
  const provider = required('RERANK_PROVIDER');
  if (provider !== 'dashscope') {
    throw new Error('RERANK_PROVIDER must be dashscope.');
  }
  const model = required('RERANK_MODEL');
  if (model !== 'qwen3-rerank') {
    throw new Error('RERANK_MODEL must be qwen3-rerank for the configured DashScope compatible endpoint.');
  }
  const candidateLimit = requiredPositiveInteger('RERANK_CANDIDATE_LIMIT');
  const maxResults = requiredPositiveInteger('RERANK_MAX_RESULTS');
  if (maxResults > candidateLimit) {
    throw new Error('RERANK_MAX_RESULTS cannot exceed RERANK_CANDIDATE_LIMIT.');
  }
  const configuredBaseURL = required('RERANK_BASE_URL').replace(/\/$/, '');
  const baseURL = configuredBaseURL.endsWith('/reranks')
    ? configuredBaseURL.slice(0, -'/reranks'.length)
    : configuredBaseURL;
  if (!baseURL.endsWith('/compatible-api/v1')) {
    throw new Error('RERANK_BASE_URL must end with /compatible-api/v1 or /compatible-api/v1/reranks for qwen3-rerank.');
  }
  return {
    rerank: {
      provider,
      apiKey: required('RERANK_API_KEY'),
      baseURL,
      model,
      version: required('RERANK_VERSION'),
      candidateLimit,
      minScore: requiredScore('RERANK_MIN_SCORE'),
      maxResults,
      timeoutMs: requiredPositiveInteger('RERANK_TIMEOUT_MS'),
    },
  };
}

/**
 * 解析权限级别。未知值安全回退到最严格的 default，既不因配置拼写错误扩大权限，也不中断启动。
 */
export function parsePermissionLevel(raw: string | undefined): PermissionLevel {
  switch (raw?.trim().toLowerCase()) {
    case 'accept-writes':
      return 'accept-writes';
    case 'full-access':
      return 'full-access';
    default:
      return 'default';
  }
}


/**
 * 从环境变量构造一次启动配置。安全关键的 LLM 凭证缺失时抛错；可选功能仅在显式启用时
 * 才读取并严格校验其契约，普通数值型调优项非法时回退到各自默认值。
 */
export function loadConfig(): Config {
  const memoryDir = process.env.MEMORY_DIR ?? join(getBaseDir(), 'memory');
  const llmTimeoutMs = numberEnv('LLM_TIMEOUT_MS', 60000);
  const contextWindowTokens = numberEnv('SESSION_CONTEXT_WINDOW_TOKENS', 32000);
  const maxRounds = numberEnv('MAX_ROUNDS', 10);

  return {
    llm: {
      apiKey: required('LLM_API_KEY'),
      baseURL: required('LLM_BASE_URL'),
      model: required('LLM_MODEL'),
      timeoutMs: llmTimeoutMs,
    },
    ...loadEmbeddingConfig(),
    ...loadRerankConfig(),
    retry: {
      maxRetries: numberEnv('RETRY_MAX_RETRIES', 3),
      baseDelayMs: numberEnv('RETRY_BASE_DELAY_MS', 1000),
      maxDelayMs: numberEnv('RETRY_MAX_DELAY_MS', 30000),
    },
    session: {
      contextWindowTokens,
      outputReserveTokens: numberEnv('SESSION_OUTPUT_RESERVE_TOKENS', 8000),
      minKeepTurns: numberEnv('SESSION_MIN_KEEP_TURNS', 2),
      charsPerToken: numberEnv('SESSION_CHARS_PER_TOKEN', 4),
      sessionFile: process.env.SESSION_FILE ?? join(getBaseDir(), 'sessions', 'last.jsonl'),
      inputHistoryFile:
        process.env.INPUT_HISTORY_FILE ?? join(getBaseDir(), 'sessions', '.input_history'),
    },
    maxRounds,
    runBudget: loadRunBudgetConfig({
      activeTimeMs: scaledRunBudgetLimit(
        'RUN_ACTIVE_TIME_BUDGET_MS',
        maxRounds,
        llmTimeoutMs,
      ),
      providerTokens: scaledRunBudgetLimit(
        'RUN_PROVIDER_TOKEN_BUDGET',
        maxRounds,
        contextWindowTokens,
      ),
    }),
    logFile: process.env.LOG_FILE ?? join(getBaseDir(), 'logs', 'operations.jsonl'),
    memoryDir,
    memoryFile: process.env.MEMORY_FILE ?? join(memoryDir, 'memories.jsonl'),
    memoryDbFile: process.env.MEMORY_DB_FILE ?? join(memoryDir, 'memory.sqlite'),
    ctrlCExitWindowMs: numberEnv('CTRL_C_EXIT_WINDOW_MS', 1000),
    gate: {
      priceDropHighPct: numberEnv('GATE_PRICE_DROP_HIGH_PCT', 0.5),
      priceDropGatePct: numberEnv('GATE_PRICE_DROP_GATE_PCT', 0.7),
      stockChangeHighPct: numberEnv('GATE_STOCK_CHANGE_HIGH_PCT', 0.5),
      rejectThreshold: numberEnv('GATE_REJECT_THRESHOLD', 2),
      lowAutoApprove: boolEnv('GATE_LOW_AUTO_APPROVE', false),
      policy: process.env.GATE_POLICY === 'lenient' ? 'lenient' : 'default',
      permissionLevel: parsePermissionLevel(process.env.PERMISSION_LEVEL),
    },
    trace: {
      enabled: boolEnv('TRACE_ENABLED', false),
    },
    // Debug 诊断日志开关。复用 isDebugEnabled() 作单一事实来源，保证 Config 层的镜像值
    // 与深层 debugLog 的实际 gating 语义完全一致（DEBUG_ENABLED / 遗留别名 SHOPIFY_DEBUG）。
    debug: {
      enabled: isDebugEnabled(),
    },
    workspace: {
      enabled: boolEnv('WORKSPACE_ENABLED', false),
    },
    // 仅存在任一浏览器环境变量时构造配置，避免默认路径绑定具体实现。
    ...loadBrowserConfig(),
  };
}

/** 从浏览器环境变量构造可选配置；全部缺失时不创建 browser 对象。 */
function loadBrowserConfig(): Pick<Config, 'browser'> {
  const engine = process.env.BROWSER_ENGINE;
  const profilePath = process.env.BROWSER_PROFILE_PATH;
  const sessionFile = process.env.BROWSER_SESSION_FILE;
  const headlessRaw = process.env.BROWSER_HEADLESS;
  const headedRaw = process.env.BROWSER_HEADED;
  const commandTimeoutRaw = process.env.BROWSER_COMMAND_TIMEOUT;
  const chromeArgsRaw = process.env.BROWSER_CHROME_ARGS;
  const chromePath = process.env.CHROME_PATH;
  const startupTimeoutRaw = process.env.CHROME_STARTUP_TIMEOUT_MS;
  const cleanupTimeoutRaw = process.env.CHROME_CLEANUP_TIMEOUT_MS;

  // 任一浏览器相关变量存在才进入显式配置模式。
  const hasBrowserConfig = engine || profilePath || sessionFile || headlessRaw || headedRaw || commandTimeoutRaw || chromeArgsRaw || chromePath || startupTimeoutRaw || cleanupTimeoutRaw;
  if (!hasBrowserConfig) return {};

  const browser: NonNullable<Config['browser']> = {};

  // `chromium` 保留为旧配置兼容别名；未知 engine 不进入运行配置。
  if (engine === 'chromium' || engine === 'chrome') {
    browser.engine = 'chrome';
  } else if (engine === 'firefox' || engine === 'webkit') {
    browser.engine = engine;
  }

  if (profilePath) browser.profilePath = profilePath;

  // 显式浏览器配置模式下保留旧 session 文件默认值。
  browser.sessionFile = sessionFile ?? '.claude/browser_session.json';

  // 只接受精确的 true，避免宽松解析意外隐藏或显示窗口。
  if (headlessRaw === 'true') browser.headless = true;
  if (headedRaw === 'true') browser.headed = true;

  // 非法命令超时保持缺失，由 Channel 使用自身默认值。
  if (commandTimeoutRaw) {
    const parsed = Number.parseInt(commandTimeoutRaw, 10);
    if (Number.isFinite(parsed) && parsed > 0) browser.commandTimeout = parsed;
  }
  // 上游按逗号拆分参数，因此单个 flag 的值不能包含逗号。
  if (chromeArgsRaw) {
    const parsed = chromeArgsRaw.split(',').map((arg) => arg.trim()).filter(Boolean);
    if (parsed.length > 0) browser.chromeArgs = parsed;
  }
  if (chromePath) browser.chromePath = chromePath;
  browser.startupTimeoutMs = positiveTimeout(startupTimeoutRaw, 15_000);
  browser.cleanupTimeoutMs = positiveTimeout(cleanupTimeoutRaw, 5_000);

  return { browser };
}

function positiveTimeout(raw: string | undefined, fallback: number): number {
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * 保留可等待的启动配置检查边界。当前浏览器会话承载平台身份，无需续期服务端 token，
 * 因此实现为空；异步签名为既有启动调用方保留兼容性。
 */
export async function checkConfig(_config: Config): Promise<void> {
  // 启动已不再持有平台 API 凭证；用户身份由浏览器已登录会话承载。
}

/** 上下文 token 预算 = max(0, 窗口 − 输出安全余量)。 */
export function contextBudget(session: SessionConfig): number {
  return Math.max(0, session.contextWindowTokens - session.outputReserveTokens);
}
