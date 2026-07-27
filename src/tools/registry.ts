import type { z } from 'zod';
import type { ProductStore } from '../domain/productStore.js';
import type { OrderStore } from '../domain/orderStore.js';
import type { RiskLevel } from '../agent/types.js';
import type { OperationPreview } from '../confirm/confirm.js';
import type { GateSubject, RiskThresholds } from '../agent/gate.js';
import type { LlmClient } from '../llm/client.js';
import type { BrowserCommandContext, BrowserDriver } from '../platform/browserDriver.js';
import type { BrowserCommandPermit } from '../browser/sessionTypes.js';
import type { BrowserSessionManager } from '../browser/browserSessionManager.js';
import type { ToolExecutionService } from './executionService.js';
import type { TargetReviewGrant } from '../authoring/targetReviewCoordinator.js';

/** 工具读写分类：决定是否走人工确认节点。 */
export type ToolKind = 'read' | 'write' | 'page_write';

/**
 * 执行层依赖包 —— 领域无关的薄接缝。
 *
 * 把「唯一一条平台适配边界」从裸 ProductStore 扩为「按领域命名的多契约包」，
 * 让未来的订单写工具能沿同一写通路流过，而商品写路径不受影响。
 * 换平台只换包内各实现实例，内核 / 工具 / 管控 / 回滚 / trace 零改动。
 */
export interface StoreBundle {
  /** 商品适配边界。 */
  product: ProductStore;
  /** 订单适配边界。当前无订单写工具经此；占位以让接缝先成形。 */
  order: OrderStore;
}

/**
 * 工具执行依赖（扩展包，包含 stores + LLM + registry）。
 * 用于需要调用 LLM 或其他工具的高阶工具（如 execute_skill）。
 */
export interface ToolDeps extends StoreBundle {
  /** LLM 客户端（用于 Skill 执行等需要 LLM 决策的工具）。 */
  llm: LlmClient;
  /** 工具注册表（用于需要调用其他工具的元工具）。 */
  registry: ToolRegistry;
  /** Managed browser capability. Raw CLI access is deliberately unavailable to tools. */
  browser?: BrowserDriver;
  /** The sole owner of the browser command lifecycle. */
  browserSession?: BrowserSessionManager;
  /** Manager-issued context for the current browser command. */
  browserContext?: BrowserCommandContext;
  /** Current manager-issued authorization token; never recorded or shown. */
  browserPermit?: BrowserCommandPermit;
  /** Central execution boundary used by orchestration tools. */
  executionService?: ToolExecutionService;
  /** Request-scoped identity and cancellation, never persisted. */
  execution?: { runId: string; actionId?: string; signal?: AbortSignal; approvedBrowserTarget?: { action: 'click' | 'fill'; fingerprint: string }; targetReviewGrant?: TargetReviewGrant };
  /** Ephemeral one-shot channel for declared ordinary/personal runtime values. */
  runtimeInputChannel?: import('../authoring/ephemeralRuntimeInputChannel.js').EphemeralRuntimeInputChannel;
  /** Declared runtime input specs for the current Skill attempt only. */
  runtimeInputSpecs?: import('../skill/types.js').RuntimeInputSpec[];
  /** Session-owned authoring lifecycle; unavailable outside conversational runtime. */
  authoringService?: import('../authoring/skillAuthoringService.js').SkillAuthoringService;
  /** Human inline decisions for lifecycle prompts. */
  ask?: import('../confirm/confirm.js').AskFn;
}

/**
 * 工具定义。schema 暴露给 LLM（JSON Schema，不含实现细节）；
 * argsSchema 做运行时校验；handler 是确定性执行函数。
 */
export interface Tool<A = unknown> {
  name: string;
  description: string;
  kind: ToolKind;
  /**
   * 基线风险元数据，是管控契约的一等成员。
   * 读工具可省略 / 恒 low；写工具应显式标注，缺省按 fail-closed 兜底 medium（写默认 ≥ medium）。
   */
  baseRisk?: RiskLevel;
  /** 传给 LLM 的 JSON Schema（parameters）。 */
  jsonSchema: Record<string, unknown>;
  /** 运行时参数校验（与 jsonSchema 对应）。 */
  argsSchema: z.ZodType<A>;
  /** 执行函数。deps 为执行层依赖包（包含 stores + llm + registry）。 */
  handler: (args: A, deps: ToolDeps) => Promise<unknown>;

  /**
   * 可选：加载「写前当前值」，供裁决定级 / 预览 / 审计使用。
   * 缺省（商品写工具）→ 循环用既有 stores.product.get(args.productId)。
   * 订单写（fulfill_order）设 ()=>undefined → 裁决管线走 fail-closed 偏严（不拿 current 当放行依据）。
   */
  loadCurrent?: (args: A, deps: ToolDeps) => Promise<unknown | undefined>;
  /** Loads a redacted gate subject. loadCurrent remains for temporary compatibility. */
  loadSubject?: (args: A, deps: ToolDeps) => Promise<GateSubject>;
  /** Optional evidence which may only escalate the shared gate result. */
  assessRisk?: (
    args: A,
    subject: GateSubject,
    thresholds: RiskThresholds,
  ) => { risk: RiskLevel; sensitive: boolean };
  /**
   * 可选：自定义确认预览。缺省 → 循环用既有 buildPreview（商品价 / 库存）。
   */
  buildPreview?: (args: A, subject: GateSubject | unknown) => OperationPreview;
  /**
   * 可选：自定义审计快照。缺省 → 循环用既有 snapshot({price,stock})。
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
