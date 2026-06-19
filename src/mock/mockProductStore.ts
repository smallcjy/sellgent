import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import type { Product } from '../domain/product.js';
import type { ProductStore } from '../domain/productStore.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SEED = resolve(__dirname, '../../data/products.json');

/**
 * ProductStore 的 Mock 实现（执行层）。
 *
 * 启动时从种子 JSON 加载到内存；写操作只改内存副本，不影响任何外部系统。
 * reset() 重新读种子文件恢复初始值（NF-6.1）。
 */
export class MockProductStore implements ProductStore {
  private products = new Map<string, Product>();

  constructor(private readonly seedPath: string = DEFAULT_SEED) {}

  /** 从种子文件加载数据到内存。首次使用前需调用（或调用 reset）。 */
  async load(): Promise<void> {
    const raw = await readFile(this.seedPath, 'utf-8');
    const seed = JSON.parse(raw) as Product[];
    this.products = new Map(seed.map((p) => [p.id, { ...p }]));
  }

  async reset(): Promise<void> {
    await this.load();
  }

  async get(id: string): Promise<Product | null> {
    const p = this.products.get(id);
    return p ? { ...p } : null;
  }

  private mustGet(id: string): Product {
    const p = this.products.get(id);
    if (!p) {
      throw new Error(`Product not found: ${id}`);
    }
    return p;
  }

  async setPrice(id: string, price: number): Promise<Product> {
    const p = this.mustGet(id);
    p.price = price;
    return { ...p };
  }

  async setStock(id: string, stock: number): Promise<Product> {
    const p = this.mustGet(id);
    p.stock = stock;
    return { ...p };
  }

  async adjustStock(id: string, delta: number): Promise<Product> {
    const p = this.mustGet(id);
    const next = p.stock + delta;
    if (next < 0) {
      throw new Error(
        `Stock would become negative (current ${p.stock}, change ${delta}); rejected.`,
      );
    }
    p.stock = next;
    return { ...p };
  }
}
