import type { LlmClient } from '../llm/client.js';
import type { ToolRegistry, Tool } from '../tools/registry.js';
import type { ProductStore } from '../domain/productStore.js';
import type { Product } from '../domain/product.js';
import { OperationLog } from '../logging/operationLog.js';
import {
  confirmOperation,
  type AskFn,
  type OperationPreview,
} from '../confirm/confirm.js';
import { History } from './history.js';
import type { LoopResult, ToolCall } from './types.js';
import { classifyLlmError } from '../llm/errors.js';
import type { RetryInfo } from '../llm/retry.js';

/** UI 回调：让关键步骤对用户可见（NF-4.1）。CLI 注入真实输出，测试注入收集器。 */
export interface AgentUI {
  /** LLM 的文字回复（非流式或流式收尾的完整文本）。 */
  onAssistantText(text: string): void;
  /** 流式文字增量，边到边输出（v0.0.2，NF-4.1）。 */
  onAssistantTextDelta(delta: string): void;
  /** 解析出的工具调用（执行前）。 */
  onToolCall(name: string, args: unknown): void;
  /** 工具执行结果反馈。 */
  onToolResult(name: string, summary: string): void;
  /** 重试进度（v0.0.2，用户能看到正在重试 NF-4.1）。 */
  onRetry(info: RetryInfo): void;
  /** 系统提示 / 错误。 */
  onNotice(text: string): void;
}

export interface AgentDeps {
  llm: LlmClient;
  registry: ToolRegistry;
  store: ProductStore;
  log: OperationLog;
  ask: AskFn;
  ui: AgentUI;
  maxRounds: number;
}

const SYSTEM_PROMPT = `You are an e-commerce operations assistant that helps the user query and modify the price and stock of a single product.
- You can only act on products through the provided tools. Never pretend you changed data directly.
- Changing price or stock are write operations; the system requires explicit user confirmation before executing them. This is the normal flow.
- If the user's instruction is missing required information (e.g. the new price, or which product), ask the user to clarify. Do not guess parameters.
- If a product does not exist or an operation fails, tell the user truthfully. Do not fabricate results.
- Reply in English, concise and clear.`;

export class Agent {
  private readonly deps: AgentDeps;

  constructor(deps: AgentDeps) {
    this.deps = deps;
  }

  /** 创建一段新会话的历史（多轮共享一个 History 实例）。 */
  createHistory(): History {
    return new History(SYSTEM_PROMPT);
  }

  /**
   * 处理用户一条指令，跑 agent 循环直到 LLM 不再调用工具或触发兜底（NF-2.2）。
   * @param rawInstruction 本轮用户原始自然语言指令（用于日志）。
   */
  async runTurn(history: History, rawInstruction: string): Promise<LoopResult> {
    const { llm, registry, ui, maxRounds } = this.deps;
    history.addUser(rawInstruction);
    const tools = registry.toOpenAITools();

    for (let round = 1; round <= maxRounds; round++) {
      let response;
      try {
        response = await llm.chat(history.all(), tools, {
          onTextDelta: (d) => ui.onAssistantTextDelta(d), // 流式文字边到边
          onRetry: (info) => ui.onRetry(info), // 重试进度可见（NF-4.1）
        });
      } catch (err) {
        // LLM 请求最终失败（重试耗尽 / 不可重试）：分类给差异化提示后安全终止本轮。
        // 失败发生在 LLM 请求阶段，根本没走到工具执行（失败安全延续 NF-1.3）。
        const cls = classifyLlmError(err);
        ui.onNotice(`LLM request failed [${cls.kind}]: ${cls.message}`);
        return { stopReason: 'error', message: cls.message };
      }

      history.addAssistant(response.raw);

      if (response.text) {
        ui.onAssistantText(response.text);
      }

      // 停止条件：LLM 不再调用工具 → 正常终止。
      if (response.toolCalls.length === 0) {
        return { stopReason: 'completed' };
      }

      // 逐个执行工具调用（写类逐个拦截确认，NF-1.1 判据）。
      for (const call of response.toolCalls) {
        const resultText = await this.executeToolCall(call, rawInstruction);
        history.addToolResult(call.id, resultText);
      }
    }

    // 超过最大轮数兜底（NF-2.2）。
    ui.onNotice(
      `Reached the maximum number of loop rounds (${maxRounds}); stopped safely to prevent an abnormal loop.`,
    );
    return { stopReason: 'max_rounds' };
  }

  /**
   * 执行单个工具调用。这是工具执行的唯一通路：
   * - read 工具直接执行；
   * - write 工具强制走确认节点（NF-1.1，无绕过路径）。
   * 任一步异常都被捕获并作为结构化结果回写（NF-2.1，不崩、不乱写）。
   * 返回写回历史的结果文本。
   */
  private async executeToolCall(
    call: ToolCall,
    rawInstruction: string,
  ): Promise<string> {
    const { registry, ui } = this.deps;

    const tool = registry.get(call.name);
    if (!tool) {
      const msg = `Unknown tool: ${call.name}`;
      ui.onNotice(msg);
      return `Error: ${msg}`;
    }

    // 解析 + 校验参数（NF-1.4：非法即回写错误、不执行）。
    let args: unknown;
    try {
      args = JSON.parse(call.rawArguments || '{}');
    } catch {
      const msg = `Tool ${call.name} arguments are not valid JSON; execution rejected.`;
      ui.onNotice(msg);
      return `Error: ${msg}`;
    }

    const parsed = tool.argsSchema.safeParse(args);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
        .join('; ');
      const msg = `Tool ${call.name} argument validation failed: ${detail}`;
      ui.onNotice(msg);
      return `Error: ${msg} (ask the user to clarify before retrying; do not guess parameters)`;
    }

    ui.onToolCall(call.name, parsed.data);

    if (tool.kind === 'read') {
      return this.executeRead(tool, parsed.data);
    }
    return this.executeWrite(tool, parsed.data, rawInstruction);
  }

  /** read 工具：直接执行，不记日志、不确认。 */
  private async executeRead(tool: Tool<any>, args: any): Promise<string> {
    const { store, ui } = this.deps;
    try {
      const result = await tool.handler(args, store);
      const text = JSON.stringify(result);
      ui.onToolResult(tool.name, text);
      return text;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ui.onToolResult(tool.name, `Failed: ${msg}`);
      return `Error: ${msg}`;
    }
  }

  /**
   * write 工具：实时查 store 渲染预览 → 确认 → 执行 / 取消 → 记日志。
   * 当前值实时查 store（不取 LLM 值，避免幻觉污染预览，§4.2）。
   */
  private async executeWrite(
    tool: Tool<any>,
    args: any,
    rawInstruction: string,
  ): Promise<string> {
    const { store, ui, ask, log } = this.deps;

    // 实时查目标商品作为当前值与日志 before（NF-1.2 / NF-4.2）。
    const productId = args.productId as string;
    const current = await store.get(productId);
    if (!current) {
      const msg = `Product not found: ${productId}`;
      ui.onToolResult(tool.name, `Failed: ${msg}`);
      await log.append({
        timestamp: new Date().toISOString(),
        rawInstruction,
        toolCall: { name: tool.name, args },
        before: null,
        after: null,
        status: 'failed',
        error: msg,
      });
      return `Error: ${msg}`;
    }

    const preview = buildPreview(tool.name, args, current);

    const confirmed = await confirmOperation(preview, ask);
    if (!confirmed) {
      // 取消：零副作用（NF-1.3），仍记日志（NF-4.2）。
      ui.onToolResult(tool.name, 'Cancelled by user; no changes made.');
      await log.append({
        timestamp: new Date().toISOString(),
        rawInstruction,
        toolCall: { name: tool.name, args },
        before: snapshot(current),
        after: snapshot(current),
        status: 'cancelled',
      });
      return 'The user cancelled this operation; no changes were made.';
    }

    // 确认后执行。
    try {
      const updated = (await tool.handler(args, store)) as Product;
      const text = `Executed: ${JSON.stringify(updated)}`;
      ui.onToolResult(tool.name, text);
      await log.append({
        timestamp: new Date().toISOString(),
        rawInstruction,
        toolCall: { name: tool.name, args },
        before: snapshot(current),
        after: snapshot(updated),
        status: 'executed',
      });
      return text;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ui.onToolResult(tool.name, `Failed: ${msg}`);
      await log.append({
        timestamp: new Date().toISOString(),
        rawInstruction,
        toolCall: { name: tool.name, args },
        before: snapshot(current),
        after: snapshot(current),
        status: 'failed',
        error: msg,
      });
      return `Error: ${msg}`;
    }
  }
}

function snapshot(p: Product): { price: number; stock: number } {
  return { price: p.price, stock: p.stock };
}

/** 根据写工具与参数构造确认预览。 */
function buildPreview(
  toolName: string,
  args: any,
  current: Product,
): OperationPreview {
  if (toolName === 'update_price') {
    return {
      action: 'Update price',
      productId: current.id,
      productTitle: current.title,
      field: 'Price',
      currentValue: `¥${current.price.toFixed(2)}`,
      targetValue: `¥${Number(args.newPrice).toFixed(2)}`,
    };
  }
  if (toolName === 'update_stock') {
    const target =
      args.mode === 'absolute'
        ? Number(args.value)
        : current.stock + Number(args.value);
    return {
      action: 'Update stock',
      productId: current.id,
      productTitle: current.title,
      field: 'Stock',
      currentValue: `${current.stock} units`,
      targetValue: `${target} units`,
    };
  }
  // 兜底：未知写工具仍给出可读预览。
  return {
    action: toolName,
    productId: current.id,
    productTitle: current.title,
    field: 'Value',
    currentValue: JSON.stringify(snapshot(current)),
    targetValue: JSON.stringify(args),
  };
}
