import { createHash } from 'node:crypto';

/**
 * 万里牛签名器 —— 纯函数，便于用文档示例向量对拍（验收 3 / NF-5.1）。
 *
 * 万里牛签名是本版最易踩错处（时间戳用秒、系统参数也参与排序与签名、值要 URL 编码、
 * Secret 首尾各夹一次）。做成无副作用纯函数：输入相同输出恒定，不读时钟、不发请求。
 */

/** 系统参数（除 _sign 外）。_t 用秒（万里牛规范，毫秒÷1000 取整），_s 无特殊需要传空串。 */
export interface SysParams {
  _app: string; // AppKey
  _t: string; // 时间戳（秒，字符串）
  _s: string; // 授权码，默认 ''
}

/**
 * 计算 _sign（NF-1.4：Secret 只在此参与计算，绝不外泄）。
 * 步骤（路线 §6.2）：除 _sign 外全部参数（系统 + 业务）→ 键名 ASCII 升序 →
 *   值 URL 编码（encodeURIComponent 同款 QueryString 编码）→ 拼 k1=v1&k2=v2&... →
 *   首尾各拼一次 secret → MD5 → 大写十六进制。
 * 入参 params 是「业务参数 + 系统参数」的合并（不含 _sign）；secret 不进任何返回值。
 */
export function signParams(
  params: Record<string, string>,
  secret: string,
): string {
  const sortedKeys = Object.keys(params).sort(); // 键名升序（ASCII 自然序）
  const base = sortedKeys
    .map((k) => `${k}=${encodeURIComponent(params[k])}`) // 值 URL 编码
    .join('&'); // k1=v1&k2=v2&...
  const wrapped = `${secret}${base}${secret}`; // 首尾各夹一次 Secret（局部变量，不外泄）
  return createHash('md5').update(wrapped, 'utf8').digest('hex').toUpperCase();
}

/** 组装一次请求的全部参数（业务 + 系统 + _sign），供 HTTP 客户端编码为 form body。 */
export function buildSignedFields(
  bizParams: Record<string, string>,
  sys: SysParams,
  secret: string,
): Record<string, string> {
  const all = { ...bizParams, _app: sys._app, _t: sys._t, _s: sys._s };
  const _sign = signParams(all, secret); // 对「除 _sign 外全部参数」签名
  return { ...all, _sign }; // _sign 最后并入，不参与自身签名
}
