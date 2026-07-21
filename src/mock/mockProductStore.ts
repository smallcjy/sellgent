import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Product, ProductDraft, Variant, LocationStock } from '../domain/product.js';
import type { ProductStore } from '../domain/productStore.js';
import type { OperationLogEntry } from '../logging/operationLog.js';
import { parseQualifiedId, resolveWriteRef } from '../platform/shopify/gid.js';
import { getBaseDir } from '../env/baseDir.js';
import { UnknownWriteError } from '../platform/writeOutcome.js';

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
  private nextCreateId = 1;

  /**
   * v0.5.1 三态注入开关（`mockProductStore.test.ts` 受控产 executed/failed/unknown，NF-2.1）。
   * 方法级可写、默认关闭（不影响既有商品测试）。`createCalls` 计入「越过前置校验后」的调用次数
   * （校验失败不计数，供「非法 draft → 调用计数 ===0」断言；§8 测试策略）。
   */
  failOnCreate = false;
  timeoutOnCreate = false;
  createCalls = 0;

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

  /**
   * 创建商品（v0.5.1，实现计划 §4.1 任务 5）。
   *
   * 前置校验先于任何「写」（NF-2.2 精神——Mock 无网络但仍遵循同一纪律，与 Shopify 实现同构）：
   * 非法 draft（空标题 / 空 variants / 负价）直接抛 Error，不计入 `createCalls`、不产生残留实体。
   * `failOnCreate` 模拟平台业务拒绝（userErrors 式失败，failed 态）；`timeoutOnCreate` 模拟
   * 超时（unknown 态，抛 `UnknownWriteError`）——两者互斥检查顺序：校验 → timeout → fail → 成功。
   * 成功存入内存 Map，`get(newId)` / `list` 随即可读到（与 Shopify 双实现行为一致，§2.1 第三条）。
   */
  async create(draft: ProductDraft): Promise<Product> {
    validateDraft(draft); // 前置确定性校验：不通过则不计数、不产生任何残留（NF-2.2）
    this.createCalls++;
    if (this.timeoutOnCreate) {
      throw new UnknownWriteError('Mock create timed out (simulated, timeoutOnCreate=true)');
    }
    if (this.failOnCreate) {
      throw new Error('Mock create rejected (simulated userErrors, failOnCreate=true)');
    }
    const id = `MOCK-NEW-${this.nextCreateId++}`;
    const variants: Variant[] = draft.variants.map((v, i) => ({
      id: `${id}-v${i + 1}`,
      sku: v.sku,
      price: v.price,
      locations: (v.inventory ?? [{ locationId: 'default', quantity: 0 }]).map((inv) => ({
        // v0.5.3：inventory[].locationId 现为可空（创建时 LLM 无从得知真实 location id，
        // 交由适配器确定性解析）。Mock 无真实平台 location，缺省填 'default'——与 Shopify
        // 适配器「解析默认 location」语义对应的内存等价物（双实现行为一致，§2.1 第三条）。
        locationId: inv.locationId ?? 'default',
        available: inv.quantity,
      })),
    }));
    const created: Product = { id, title: draft.title, price: variants[0].price, stock: variants[0].locations[0]?.available ?? 0, variants };
    this.products.set(id, created);
    return this.get(id) as Promise<Product>;
  }

  /**
   * 可逆性（v0.5.1 首次实现该可选方法，实现计划 §4.1 / 不变量：既有条目行为不变）。
   * create 条目恒不可逆（NF-1.3）；其余（price/stock）条目沿用向后兼容的恒可逆语义
   * （`rollback.ts:431` 缺省即 true——本实现对非 create 条目原样返回 true，既有测试不受影响）。
   */
  isReversible(entry: OperationLogEntry): boolean {
    // 契约测试会传入不完整 entry（如 `{}`）只探测返回类型（§维度6）——
    // 用可选链兜底，缺失 toolCall 时按「非 create」处理（不误判为不可逆）。
    return entry.toolCall?.name !== 'create_product';
  }
}

/** 前置确定性校验（NF-2.2）：title 非空、至少一个 variant、各 variant price 非负。 */
function validateDraft(draft: ProductDraft): void {
  if (!draft.title || draft.title.trim() === '') {
    throw new Error('ProductDraft.title must not be empty');
  }
  if (!draft.variants || draft.variants.length === 0) {
    throw new Error('ProductDraft.variants must contain at least one variant');
  }
  for (const v of draft.variants) {
    if (typeof v.price !== 'number' || v.price < 0) {
      throw new Error('ProductDraft variant price must be a non-negative number');
    }
  }
  // v0.5.2 补（阻塞 bug 修）：多 variant 天然需要一个区分轴——这是电商领域通用约束
  // （Shopify VariantOptionValueInput 必填只是它在协议层的投影，不是平台特有校验），
  // 故在领域层前置校验，早于任何网络调用（NF-2.2）：明确拒绝 + 指出缺失哪个 option，
  // 绝不让「缺区分轴」的 draft 走到平台层才收到一句语义不清的 "syntax/field" 报错。
  if (draft.variants.length > 1) {
    const optionNames = draft.options ?? [];
    if (optionNames.length === 0) {
      throw new Error('ProductDraft.options must be provided when creating more than one variant');
    }
    for (const [i, v] of draft.variants.entries()) {
      const covered = new Set((v.optionValues ?? []).map((ov) => ov.optionName));
      for (const name of optionNames) {
        if (!covered.has(name)) {
          throw new Error(`ProductDraft variant[${i}] is missing optionValues for option "${name}"`);
        }
      }
    }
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
