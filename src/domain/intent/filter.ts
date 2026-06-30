import type { Product } from '../product.js';
import type { FilterSpec, Candidate } from './types.js';

/**
 * 领域层筛选纯函数（v0.3.1，§4.3 / NF-1.2 / NF-6.1 / V-03）。
 *
 * 结构红线（不变量 1）：在**已拉取的 products 数组**上筛候选——自身绝不发请求、绝不调 store
 * 写方法、绝不持平台 client（list 由调用方 find_products 先 store.list() 拉好传入）。纯函数、
 * 确定性，可注入固定数据穷举单测（不依赖 LLM / 网络）。
 */
export function filterCandidates(products: Product[], spec: FilterSpec): Candidate[] {
  const out: Candidate[] = [];
  for (const p of products) {
    if (spec.titleContains && !p.title.includes(spec.titleContains)) continue;
    if (spec.variantLevel && p.variants && p.variants.length > 0) {
      // variant 维度：逐个 variant 评估，命中产出 variant 限定候选。
      for (const v of p.variants) {
        const stock = v.locations.reduce((s, l) => s + l.available, 0);
        if (matches(v.price, stock, spec)) {
          out.push({
            qualifiedId: `${p.id}::variant=${v.id}`,
            title: p.title,
            sku: v.sku,
            price: v.price,
            stock,
          });
        }
      }
    } else if (matches(p.price, p.stock, spec)) {
      // product 维度：按默认 variant@location 投影出的 price/stock 评估。
      out.push({ qualifiedId: p.id, title: p.title, price: p.price, stock: p.stock });
    }
  }
  return out;
}

/** 单条数值匹配（AND 组合；各条件缺省即不约束）。 */
function matches(price: number, stock: number, s: FilterSpec): boolean {
  if (s.stockLt != null && !(stock < s.stockLt)) return false;
  if (s.stockGt != null && !(stock > s.stockGt)) return false;
  if (s.priceBetween && !(price >= s.priceBetween[0] && price <= s.priceBetween[1])) return false;
  return true;
}
