import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { LoadResult, PricingSpec } from './types.js';
import { parsePricingSpec } from './schema.js';

/**
 * 声明式约束层加载器——目录 → LoadResult。
 *
 * 为什么用 {loaded, failed} 双结构而不是同一个 [] 兜底两种语义：
 * 「目录不存在/为空」（无 spec，非错误）与「文件存在但解析/校验失败」（加载失败，
 * 需要人关注）对下游消费方语义截然不同——前者是「没有约束，按无约束逻辑走」，
 * 后者是「有人想加约束但写错了，不能悄悄当成无约束生效」。若两者都塌成同一个
 * 空数组，consumer 无法区分「本来没配」和「配了但没生效」，等价于把一次配置
 * 错误伪装成了「无约束」的正常态——这正是本模块要避免的反模式（见 types.ts 顶部注释）。
 *
 * 为什么单文件 try/catch 隔离：多个 spec 文件相互独立，一个文件写错 JSON 或校验
 * 不过，不应该拖垮其余合法文件的加载——否则一次疏漏就让整层约束全部失效。
 *
 * 为什么 ENOENT 特殊处理：目录不存在是「用户尚未配置任何约束」的正常态（比如
 * 全新项目、可选功能未启用），不是错误，不应该抛异常打断调用方；但权限错误等
 * 其他 readdir 失败原因不属于这一类「明确的无 spec 状态」，直接重新抛出，不静默吞掉。
 */

/** 判断错误是否为 Node fs 的 ENOENT（文件/目录不存在）。 */
function isENOENT(err: unknown): boolean {
  return err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT';
}

export async function loadPricingSpecs(dir: string): Promise<LoadResult> {
  const loaded: PricingSpec[] = [];
  const failed: LoadResult['failed'] = [];

  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith('.json'));
  } catch (err) {
    if (isENOENT(err)) {
      // 目录不存在 = 明确的「无 spec」状态，不是错误。
      return { loaded: [], failed: [] };
    }
    throw err; // 权限等其他错误：不静默吞，直接暴露给调用方。
  }

  for (const file of files) {
    const path = join(dir, file);
    try {
      const raw = JSON.parse(await readFile(path, 'utf-8'));
      loaded.push({ ...parsePricingSpec(raw), sourcePath: path });
    } catch (err) {
      // JSON.parse 失败或 parsePricingSpec 校验失败都落这里——单文件隔离，
      // 坏文件不进 loaded，也不影响其余文件继续加载。
      failed.push({ path, reason: err instanceof Error ? err.message : String(err) });
    }
  }

  return { loaded, failed };
}
