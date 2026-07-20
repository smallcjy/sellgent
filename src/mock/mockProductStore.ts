import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Product, ProductDraft, Variant, LocationStock } from '../domain/product.js';
import type { ProductStore } from '../domain/productStore.js';
import { parseQualifiedId, resolveWriteRef } from '../platform/shopify/gid.js';
import { getBaseDir } from '../env/baseDir.js';

// 种子路径以运行时基准目录为准（SEA 打包后为 exe 所在目录，开发态为 cwd）——
// __dirname 基于 import.meta.url 在 SEA 打包后语义不可靠，不再使用（打包构建 §资源路径）。
const DEFAULT_SEED = join(getBaseDir(), 'data', 'products.json');

/**
 * ProductStore 的 Mock 实现（执行层）。
 *
 * 启动时从种子 JSON 加载到内存；写操作只改内存副本，不影响任何外部系统。
 * reset() 重新读种子文件恢复初始值（NF-6.1）。
 *
 * v0.3.1（§4.5）：加载时把扁平种子规整为 variant/location 形态（normalize，向后兼容旧种子）；
 * get/list 返回 variants；setPrice/setStock 支持限定 id 寻址。与 ShopifyAdapter 复用同一
 * parseQualifiedId / resolveWriteRef 纯函数——双实现寻址行为一致（不变量 5）。
 */
export class MockProductStore implements ProductStore {
  private products = new Map<string, Product>();

  constructor(private readonly seedPath: string = DEFAULT_SEED) {}

  /** 从种子文件加载数据到内存。首次使用前需调用（或调用 reset）。 */
  async load(): Promise<void> {
    const raw = await readFile(this.seedPath, 'utf-8');
    const seed = JSON.parse(raw) as Product[];
    this.products = new Map(seed.map((p) => [p.id, normalize(p)]));
  }

  async reset(): Promise<void> {
    await this.load();
  }

  async get(id: string): Promise<Product | null> {
    const q = parseQualifiedId(id); // 复用同一解析（双实现一致，不变量 5）
    const p = this.products.get(q.productId);
    if (!p) return null;
    const { variant, location } = resolveWriteRef(p.variants ?? [], q);
    // 限定 id → price/stock 取目标 variant@location（与 Shopify 同形，gate 一致，不变量 2）。
    return project(p, variant, location);
  }

  /**
   * 批量读（v0.2.2，NF-2.2）：内存一次返回，无真实限流 / 分页（逻辑空转）。
   * 不传 ids → 返回全部；传 ids → 按 id 过滤（缺失的安全跳过、不抛，沿用 get 的 null 语义）。
   * v0.3.1：按默认 variant / location 投影 price/stock（拉全量时不做限定寻址，等同裸 id）。
   */
  async list(options?: { ids?: string[] }): Promise<Product[]> {
    const ids = options?.ids ?? [...this.products.keys()];
    const out: Product[] = [];
    for (const id of ids) {
      const q = parseQualifiedId(id);
      const p = this.products.get(q.productId);
      if (!p) continue; // 缺失安全跳过
      const { variant, location } = resolveWriteRef(p.variants ?? [], q);
      out.push(project(p, variant, location));
    }
    return out;
  }

  private mustGet(id: string): Product {
    const p = this.products.get(id);
    if (!p) {
      throw new Error(`Product not found: ${id}`);
    }
    return p;
  }

  async setPrice(id: string, price: number): Promise<Product> {
    const q = parseQualifiedId(id);
    const p = this.mustGet(q.productId);
    const { variant } = resolveWriteRef(p.variants ?? [], q);
    if (!variant) throw new Error(`No variant found for product: ${id}`); // 找不到→明确失败（不变量 2）
    variant.price = price; // 改目标 variant（内存）
    return this.get(id) as Promise<Product>;
  }

  async setStock(id: string, stock: number): Promise<Product> {
    const q = parseQualifiedId(id);
    const p = this.mustGet(q.productId);
    const { variant, location } = resolveWriteRef(p.variants ?? [], q);
    if (!variant) throw new Error(`No variant found for product: ${id}`);
    if (!location) throw new Error(`No location found for product: ${id}`);
    location.available = stock; // 改目标 location（绝对设值，内存）
    return this.get(id) as Promise<Product>;
  }

  async adjustStock(id: string, delta: number): Promise<Product> {
    const q = parseQualifiedId(id);
    const p = this.mustGet(q.productId);
    const { variant, location } = resolveWriteRef(p.variants ?? [], q);
    if (!variant) throw new Error(`No variant found for product: ${id}`);
    if (!location) throw new Error(`No location found for product: ${id}`);
    const next = location.available + delta;
    if (next < 0) {
      throw new Error(
        `Stock would become negative (current ${location.available}, change ${delta}); rejected.`,
      );
    }
    location.available = next;
    return this.get(id) as Promise<Product>;
  }

  /** 占位实现（CP1 类型先行）：真实三态模拟留 CP4（任务 5）。 */
  async create(_draft: ProductDraft): Promise<Product> {
    throw new Error('MockProductStore.create not yet implemented (CP4)');
  }
}

/**
 * 规整种子到 variant/location 形态（向后兼容，不变量 3）。
 * 旧扁平种子（无 variants 字段）→ 合成单 variant 单 location，旧 price/stock 语义保持
 * （get('SKU12345') 行为与 v0.0.1 一致，既有 Mock 测试零破坏）。已加厚的种子原样深拷贝。
 */
function normalize(p: Product): Product {
  if (p.variants?.length) {
    return { ...p, variants: p.variants.map(cloneVariant) };
  }
  return {
    ...p,
    variants: [
      {
        id: `${p.id}-v1`,
        sku: p.id,
        price: p.price,
        locations: [{ locationId: 'default', available: p.stock }],
      },
    ],
  };
}

function cloneVariant(v: Variant): Variant {
  return { ...v, locations: v.locations.map((l) => ({ ...l })) };
}

/**
 * 把内存 Product 投影为对外返回（深拷贝防外部改内存；price/stock 取目标 variant@location）。
 * 目标定位不到时降级到首个 variant / 0（不杜撰、与适配器同形，NF-2.4）。
 */
function project(p: Product, variant?: Variant, location?: LocationStock): Product {
  return {
    id: p.id,
    title: p.title,
    price: variant?.price ?? 0,
    stock: location?.available ?? 0,
    variants: p.variants?.map(cloneVariant),
  };
}
