/**
 * 录制脚本共享脱敏工具（v0.3.x 测试流程优化）—— 供 record.ts / orderRecord.ts 共用，避免复制两份。
 *
 * 只做脱敏与落盘前自检，不含任何网络/业务逻辑。两个录制脚本的「强制脱敏 + 落盘前自检」
 * 必须字节一致（NF-3.1 不变量）：token / cursor / 真实 GID 数字段一律替换为固定占位符，
 * 命中残留凭证特征即中止，绝不落盘带凭证的 fixture。
 */

/** 强制脱敏：替换 token / cursor / 真实 GID 数字段为固定占位（绝不落盘真实敏感值）。 */
export function redact(body: string, token: string): string {
  let out = body;
  // token（若意外出现在 body）→ REDACTED。
  if (token) out = out.split(token).join('REDACTED');
  // cursor（endCursor 值）→ 固定占位。
  out = out.replace(/("endCursor"\s*:\s*)"[^"]+"/g, '$1"REDACTED_CURSOR_1"');
  // GID 尾部真实数字 id → PLACEHOLDER（保留类型段，形态不变）。
  out = out.replace(/gid:\/\/shopify\/(\w+)\/(\d+)/g, 'gid://shopify/$1/PLACEHOLDER_$1');
  return out;
}

/** 输出前自检：任何 shpat_ / shpss_ / shpca_ 残留即中止（绝不落盘带凭证）。 */
export function assertClean(text: string): void {
  if (/shpat_|shpss_|shpca_|client_secret/i.test(text)) {
    throw new Error('Refusing to write fixtures: detected credential-like token after redaction');
  }
}
