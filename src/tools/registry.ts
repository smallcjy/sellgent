import type { z } from 'zod';
import type { ProductStore } from '../domain/productStore.js';
import type { OrderStore } from '../domain/orderStore.js';
import type { RiskLevel } from '../agent/types.js';
import type { OperationPreview } from '../confirm/confirm.js';

/** 工具读写分类：决定是否走人工确认节点。 */
export type ToolKind = 'read' | 'write';

/**
 * 执行层依赖包（v0.3.2，实现计划 §4.3）—— 领域无关的薄接缝。
 *
 * 把「唯一一条平台适配边界」从裸 ProductStore 扩为「按领域命名的多契约包」，
 * 让未来的订单写工具能沿同一写通路流过，而商品写路径字节不变（不变量 3）。
 * 换平台只换包内各实现实例，内核 / 工具 / 管控 / 回滚 / trace 零改动（不变量 5）。
 */
export interface StoreBundle {
  /** 商品适配边界（v0.0.1 冻结）。 */
  product: ProductStore;
  /** 订单适配边界（v0.3.1 契约）。当前无订单写工具经此；占位以让接缝先成形。 */
  order: OrderStore;
}

/**
 * 工具定义。schema 暴露给 LLM（JSON Schema，不含实现细节 NF-5.2）；
 * argsSchema 做运行时校验（NF-1.4）；handler 是确定性执行函数。
 */
export interface Tool<A = unknown> {
  name: string;
  description: string;
  kind: ToolKind;
  /**
   * 基线风险元数据（v0.0.6 新增，管控契约一等成员，实现计划 §4.2）。
   * 读工具可省略 / 恒 low；写工具应显式标注，缺省按 fail-closed 兜底 medium（写默认 ≥ medium）。
   */
  baseRisk?: RiskLevel;
  /** 传给 LLM 的 JSON Schema（parameters）。 */
  jsonSchema: Record<string, unknown>;
  /** 运行时参数校验（与 jsonSchema 对应）。 */
  argsSchema: z.ZodType<A>;
  /** 执行函数。stores 为执行层依赖包（v0.3.2：store → stores，领域无关薄接缝）。 */
  handler: (args: A, stores: StoreBundle) => Promise<unknown>;

  /**
   * v0.3.2 可选：加载「写前当前值」，供裁决定级 / 预览 / 审计使用（实现计划 §4.3）。
   * 缺省（商品写工具）→ 循环用既有 stores.product.get(args.productId)（与 v0.3.1 字节等价）。
   * 订单写（fulfill_order）设 ()=>undefined → 裁决管线走 fail-closed 偏严（不拿 current 当放行依据）。
   */
  loadCurrent?: (args: A, stores: StoreBundle) => Promise<unknown | undefined>;
  /**
   * v0.3.2 可选：自定义确认预览。缺省 → 循环用既有 buildPreview（商品价 / 库存）。
   */
  buildPreview?: (args: A, current: unknown) => OperationPreview;
  /**
   * v0.3.2 可选：自定义审计快照。缺省 → 循环用既有 snapshot({price,stock})。
   */
  buildSnapshot?: (current: unknown) => Record<string, unknown>;
}

/** 工具注册表：名称 → 工具。 */
export class ToolRegistry {
  private tools = new Map<string, Tool<any>>();

  register<A>(tool: Tool<A>): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`Tool already registered: ${tool.name}`);
    }
    this.tools.set(tool.name, tool);
  }

  get(name: string): Tool<any> | undefined {
    return this.tools.get(name);
  }

  list(): Tool<any>[] {
    return [...this.tools.values()];
  }

  /** 生成传给 LLM 的 OpenAI tools 定义。 */
  toOpenAITools() {
    return this.list().map((t) => ({
      type: 'function' as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: t.jsonSchema,
      },
    }));
  }
}
