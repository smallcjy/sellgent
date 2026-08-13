/**
 * 集中控制诊断日志与 token 脱敏。默认关闭；SHOPIFY_DEBUG 仅作为旧环境变量兼容别名。
 * 关闭时不写流，调用方也不得绕过本模块自行输出可能含凭证的诊断。
 */

/** access token 脱敏正则（Shopify shpat_/shpca_ 等 shpXX_ 前缀）。 */
const TOKEN_PATTERN = /shp[a-z]{2}_[A-Za-z0-9]+/g;

/** 解析布尔型环境变量（'true'/'1'/'yes' 为真），缺省 / 非法回退 false。 */
function boolEnvRaw(name: string): boolean {
  const raw = process.env[name];
  if (raw == null || raw.trim() === '') return false;
  const v = raw.trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes';
}

/** 直接读取当前环境，使无 Config 句柄的深层适配器与运行时环境更新保持一致。 */
export function isDebugEnabled(): boolean {
  return boolEnvRaw('DEBUG_ENABLED') || boolEnvRaw('SHOPIFY_DEBUG');
}

/** 脱敏：抹掉文本中的 access token。 */
export function redactTokens(text: string): string {
  return text.replace(TOKEN_PATTERN, 'shp**_REDACTED');
}

/** 脱敏后写入 stderr；关闭时不污染用户可见 stdout。 */
export function debugLog(message: string): void {
  if (!isDebugEnabled()) return;
  process.stderr.write(`\n[DEBUG] ${redactTokens(message)}\n`);
}
