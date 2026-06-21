import type { z } from 'zod';
import type { ProductStore } from '../domain/productStore.js';
import type { RiskLevel } from '../agent/types.js';

/** 工具读写分类：决定是否走人工确认节点。 */
export type ToolKind = 'read' | 'write';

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
  /** 执行函数。store 为执行层依赖。 */
  handler: (args: A, store: ProductStore) => Promise<unknown>;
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
