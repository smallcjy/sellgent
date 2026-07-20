/**
 * Debug 日志开关 —— 单一环境变量控制诊断日志是否输出。
 *
 * 设计动机：此前 SHOPIFY_DEBUG 的判定 + token 脱敏散落在各适配器内联（adapter.ts / orderAdapter.ts），
 * 每处各写一遍正则脱敏，易漏、难统一关停。这里收敛为唯一通路：
 *   - 是否输出由 DEBUG_ENABLED 单一开关决定（缺省关，生产零噪声）；
 *   - 输出前强制脱敏 access token（NF-3.1：凭证绝不入日志），调用点不再各自手写正则。
 *
 * 向后兼容：保留 SHOPIFY_DEBUG 作为遗留别名——任一为真即开启，避免既有排障习惯 / 脚本失效。
 *
 * 关闭时零副作用：debugLog 首先判定开关，未开启直接 return，不做任何字符串拼接 / 写流。
 */

/** access token 脱敏正则（Shopify shpat_/shpca_ 等 shpXX_ 前缀）。凭证绝不入日志（NF-3.1）。 */
const TOKEN_PATTERN = /shp[a-z]{2}_[A-Za-z0-9]+/g;

/** 解析布尔型环境变量（'true'/'1'/'yes' 为真），缺省 / 非法回退 false。 */
function boolEnvRaw(name: string): boolean {
  const raw = process.env[name];
  if (raw == null || raw.trim() === '') return false;
  const v = raw.trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes';
}

/**
 * debug 日志是否开启：DEBUG_ENABLED 为主开关，SHOPIFY_DEBUG 为遗留别名，任一为真即开。
 * 直接读 process.env（不经 Config）——让适配器等无 Config 句柄的深层调用点也能直接用，
 * 且与运行时 env 同步（token 续期等会改 env，debug 判定始终读最新值）。
 */
export function isDebugEnabled(): boolean {
  return boolEnvRaw('DEBUG_ENABLED') || boolEnvRaw('SHOPIFY_DEBUG');
}

/** 脱敏：抹掉文本中的 access token（凭证绝不入日志，NF-3.1）。 */
export function redactTokens(text: string): string {
  return text.replace(TOKEN_PATTERN, 'shp**_REDACTED');
}

/**
 * 输出一条 debug 诊断（gated + 脱敏）。开关关闭时直接 return，零开销。
 * 走 stderr（与既有诊断一致，不污染 stdout 的用户可见输出）。
 */
export function debugLog(message: string): void {
  if (!isDebugEnabled()) return;
  process.stderr.write(`\n[DEBUG] ${redactTokens(message)}\n`);
}
