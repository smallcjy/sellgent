import 'dotenv/config';

/**
 * 全局配置：凭证与运行参数全部经环境变量注入（NF-3.1）。
 * 代码不绑定具体 LLM 厂商——切换厂商只需改 .env 的 base_url / model。
 */
export interface Config {
  llm: {
    apiKey: string;
    baseURL: string;
    model: string;
  };
  maxRounds: number;
  logFile: string;
}

function required(name: string): string {
  const v = process.env[name];
  if (!v || v.trim() === '') {
    throw new Error(
      `缺少必需的环境变量 ${name}。请复制 .env.example 为 .env 并填入实际值。`,
    );
  }
  return v.trim();
}

export function loadConfig(): Config {
  return {
    llm: {
      apiKey: required('LLM_API_KEY'),
      baseURL: required('LLM_BASE_URL'),
      model: required('LLM_MODEL'),
    },
    maxRounds: Number(process.env.MAX_ROUNDS ?? 10),
    logFile: process.env.LOG_FILE ?? 'logs/operations.jsonl',
  };
}
