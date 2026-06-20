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
  };
}

/** 上下文 token 预算 = max(0, 窗口 − 输出安全余量)（实现计划 §4.6）。 */
export function contextBudget(session: SessionConfig): number {
  return Math.max(0, session.contextWindowTokens - session.outputReserveTokens);
}
