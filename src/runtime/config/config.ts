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
  /** Optional dense retrieval provider. Absent means local BM25-only retrieval. */
  embedding?: {
    provider: 'openai-compatible' | 'dashscope';
    apiKey: string;
    baseURL: string;
    model: string;
    dimensions: number;
    version: string;
    timeoutMs: number;
  };
  /** Optional cross-encoder precision gate after local hybrid retrieval. */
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
  logFile: string;
  /** Root directory for cross-session memories, templates, and knowledge documents. */
  memoryDir: string;
  /** Cross-session memory file (JSONL). Separate from sessions and the audit log. */
  memoryFile: string;
  /** Queryable local memory database. JSONL is imported here once, then retained only as migration input. */
  memoryDbFile: string;
  /** Ctrl+C 双击退出窗口（毫秒）。空闲态窗口内再次 Ctrl+C 视为安全退出。 */
  ctrlCExitWindowMs: number;
  /** 管控契约层配置。硬门无禁用开关。 */
  gate: GateConfig;
  /** 只读 trace 旁路配置。 */
  trace: TraceConfig;
  /** Debug 诊断日志开关（DEBUG_ENABLED，默认 false）。控制排障 / debug 日志是否输出。 */
  debug: DebugConfig;
  /** Workspace governance is opt-in; disabled preserves the v0.8 conversational path. */
  workspace: { enabled: boolean };
  /** Browser automation configuration. Tech-neutral: all fields optional. */
  browser?: {
    engine?: 'chrome' | 'firefox' | 'webkit';
    profilePath?: string;
    sessionFile?: string;
    headless?: boolean;
    /** Show the browser window. `BROWSER_HEADED=true` env var. */
    headed?: boolean;
    commandTimeout?: number;
    /**
     * Extra Chrome launch flags, appended after the built-in stealth defaults.
     * `BROWSER_CHROME_ARGS` env var, comma-separated.
     */
    chromeArgs?: string[];
    chromePath?: string;
    startupTimeoutMs?: number;
    cleanupTimeoutMs?: number;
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
 * Permission level: how often the user is asked before a change.
 *
 * Three levels:
 * - `default` — every write shows a confirmation card. Sensitive operations
 *   (credentials, payments, deletions) require strong confirmation (type the
 *   full word).
 * - `accept-writes` — ordinary writes (fill, click, type, select...) run
 *   without asking. Sensitive operations still require strong confirmation.
 * - `full-access` — all writes run without asking. Startup banner warns, each
 *   auto-approved write prints a notice, and the audit log records `auto`
 *   instead of `human`.
 *
 * Switchable at runtime via `/permission <level>`. Upgrading to a less strict
 * level asks for confirmation of the switch itself.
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
  /**
   * Permission level — how often the user is asked.
   * Env: PERMISSION_LEVEL, default 'default'.
   * Switchable at runtime via `/permission <level>`.
   */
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
 * Parse the permission level, falling back to the strictest.
 *
 * An unrecognised value falls back to `default` rather than throwing: a typo in
 * `.env` should not decide that everything runs unasked, and it should not stop
 * the product from starting either. Fail toward asking.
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

  return {
    llm: {
      apiKey: required('LLM_API_KEY'),
      baseURL: required('LLM_BASE_URL'),
      model: required('LLM_MODEL'),
      timeoutMs: numberEnv('LLM_TIMEOUT_MS', 60000),
    },
    ...loadEmbeddingConfig(),
    ...loadRerankConfig(),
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
    // Browser automation: tech-neutral (NF-7.1), only construct if ANY BROWSER_* env var exists.
    ...loadBrowserConfig(),
  };
}

/** Load browser config from BROWSER_* env vars. Returns empty object if none set (NF-7.1). */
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

  // Only construct browser object if ANY BROWSER_* env var exists (tech-neutral NF-7.1).
  const hasBrowserConfig = engine || profilePath || sessionFile || headlessRaw || headedRaw || commandTimeoutRaw || chromeArgsRaw || chromePath || startupTimeoutRaw || cleanupTimeoutRaw;
  if (!hasBrowserConfig) return {};

  const browser: NonNullable<Config['browser']> = {};

  // engine: validate enum, undefined if invalid. Map 'chromium' to 'chrome' for compatibility.
  if (engine === 'chromium' || engine === 'chrome') {
    browser.engine = 'chrome';
  } else if (engine === 'firefox' || engine === 'webkit') {
    browser.engine = engine;
  }

  if (profilePath) browser.profilePath = profilePath;

  // sessionFile defaults to '.claude/browser_session.json' when ANY BROWSER_* var exists.
  browser.sessionFile = sessionFile ?? '.claude/browser_session.json';

  // headless: true only if BROWSER_HEADLESS === 'true' (case sensitive).
  if (headlessRaw === 'true') browser.headless = true;
  if (headedRaw === 'true') browser.headed = true;

  // commandTimeout: parseInt base 10, undefined if invalid.
  if (commandTimeoutRaw) {
    const parsed = Number.parseInt(commandTimeoutRaw, 10);
    if (Number.isFinite(parsed) && parsed > 0) browser.commandTimeout = parsed;
  }
  // chromeArgs: comma-separated, blanks dropped. A flag's own value must not
  // contain a comma — upstream splits `--args` on it.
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
 * 启动期配置自愈：token 缺失或过期时自动续期。
 * 是 async 函数，调用方必须 await（不能 fire-and-forget）；直接原地更新传入的 config
 * 对象（不会另开一份 loadConfig() 副本），续期成功后同步写回 process.env，保证同进程内
 * 后续 loadConfig() 也能读到新值。续期失败时错误向上抛出，由调用方 catch 后退出进程，
 * 不允许带着无效 token 静默启动。
 */
export async function checkConfig(_config: Config): Promise<void> {
  // Platform API credentials are no longer part of startup. The browser channel
  // carries the user own logged-in session instead of a server-side token.
}

/** 上下文 token 预算 = max(0, 窗口 − 输出安全余量)。 */
export function contextBudget(session: SessionConfig): number {
  return Math.max(0, session.contextWindowTokens - session.outputReserveTokens);
}
