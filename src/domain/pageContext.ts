/**
 * 当前页面上下文 —— 替代原来的 Product。
 *
 * 用于 gate.ts 的风险定级和 rollback.ts 的状态快照。
 * 不再是电商领域模型，而是通用的"当前操作目标的状态快照"。
 */
export interface PageContext {
  /** 操作目标的唯一标识（如商品ID、订单ID、用户ID、表单ID，取决于 Skill） */
  targetId: string;

  /** 操作目标的可读标题（用于确认预览展示） */
  title?: string;

  /** 当前页面 URL */
  url: string;

  /**
   * 状态快照（键值对，由 Skill 定义哪些字段需要追踪）。
   *
   * 例如：
   * - 电商场景：{ price: 99.99, stock: 100 }
   * - HR 系统：{ salary: 50000, status: 'active' }
   * - 表单场景：{ email: 'user@example.com', role: 'admin' }
   */
  state: Record<string, any>;

  /** 页面类型（由 Skill 的 domain_knowledge 识别，如 "product_edit_page" / "user_profile" / "form_page"） */
  pageType?: string;
}

/**
 * 临时兼容层：将旧的 Product 类型映射到 PageContext。
 *
 * 用于过渡期，让依赖 Product 的代码能编译通过。
 * v0.7.0 后删除此映射。
 */
export interface Product {
  id: string;
  title: string;
  price: number;
  stock: number;
}

/**
 * 将旧的 Product 转换为 PageContext（过渡期辅助函数）。
 */
export function productToContext(product: Product, url: string = ''): PageContext {
  return {
    targetId: product.id,
    title: product.title,
    url,
    state: {
      price: product.price,
      stock: product.stock,
    },
    pageType: 'product',
  };
}

/**
 * 将 PageContext 转换为旧的 Product（过渡期辅助函数）。
 */
export function contextToProduct(context: PageContext): Product | null {
  if (context.pageType !== 'product') return null;
  const { price, stock } = context.state;
  if (typeof price !== 'number' || typeof stock !== 'number') return null;
  return {
    id: context.targetId,
    title: context.title ?? '',
    price,
    stock,
  };
}
