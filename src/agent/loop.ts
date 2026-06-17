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

/** UI 回调：让关键步骤对用户可见（NF-4.1）。CLI 注入真实输出，测试注入收集器。 */
export interface AgentUI {
  /** LLM 的文字回复。 */
  onAssistantText(text: string): void;
  /** 解析出的工具调用（执行前）。 */
  onToolCall(name: string, args: unknown): void;
  /** 工具执行结果反馈。 */
  onToolResult(name: string, summary: string): void;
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

const SYSTEM_PROMPT = `你是一个电商运营助手，帮助用户查询和修改单个商品的价格与库存。
- 你只能通过提供的工具操作商品，不要假装自己直接改了数据。
- 改价、改库存属于写操作，系统会在执行前要求用户人工确认，这是正常流程。
- 如果用户的指令缺少必要信息（比如没说改成多少钱、没说哪个商品），向用户追问澄清，不要猜测参数。
- 如果商品不存在或操作失败，如实告知用户，不要编造结果。
- 回复使用简体中文，简洁明了。`;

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
        response = await llm.chat(history.all(), tools);
      } catch (err) {
        // LLM API 失败 / 超时 / 限流：提示 + 安全终止本轮，不自动重试（NF-2.1）。
        const msg = err instanceof Error ? err.message : String(err);
        ui.onNotice(`LLM 调用失败：${msg}`);
        return { stopReason: 'error', message: msg };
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
    ui.onNotice(`已达到最大循环轮数（${maxRounds}），为防止异常循环已安全终止。`);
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
      const msg = `工具不存在：${call.name}`;
      ui.onNotice(msg);
      return `错误：${msg}`;
    }

    // 解析 + 校验参数（NF-1.4：非法即回写错误、不执行）。
    let args: unknown;
    try {
      args = JSON.parse(call.rawArguments || '{}');
    } catch {
      const msg = `工具 ${call.name} 的参数不是合法 JSON，已拒绝执行。`;
      ui.onNotice(msg);
      return `错误：${msg}`;
    }

    const parsed = tool.argsSchema.safeParse(args);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
        .join('；');
      const msg = `工具 ${call.name} 参数校验失败：${detail}`;
      ui.onNotice(msg);
      return `错误：${msg}（请向用户澄清后重试，不要猜测参数）`;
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
      ui.onToolResult(tool.name, `失败：${msg}`);
      return `错误：${msg}`;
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
      const msg = `商品不存在：${productId}`;
      ui.onToolResult(tool.name, `失败：${msg}`);
      await log.append({
        timestamp: new Date().toISOString(),
        rawInstruction,
        toolCall: { name: tool.name, args },
        before: null,
        after: null,
        status: 'failed',
        error: msg,
      });
      return `错误：${msg}`;
    }

    const preview = buildPreview(tool.name, args, current);

    const confirmed = await confirmOperation(preview, ask);
    if (!confirmed) {
      // 取消：零副作用（NF-1.3），仍记日志（NF-4.2）。
      ui.onToolResult(tool.name, '用户已取消，未做任何修改。');
      await log.append({
        timestamp: new Date().toISOString(),
        rawInstruction,
        toolCall: { name: tool.name, args },
        before: snapshot(current),
        after: snapshot(current),
        status: 'cancelled',
      });
      return '用户已取消该操作，未做任何修改。';
    }

    // 确认后执行。
    try {
      const updated = (await tool.handler(args, store)) as Product;
      const text = `已执行：${JSON.stringify(updated)}`;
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
      ui.onToolResult(tool.name, `失败：${msg}`);
      await log.append({
        timestamp: new Date().toISOString(),
        rawInstruction,
        toolCall: { name: tool.name, args },
        before: snapshot(current),
        after: snapshot(current),
        status: 'failed',
        error: msg,
      });
      return `错误：${msg}`;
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
      action: '修改价格',
      productId: current.id,
      productTitle: current.title,
      field: '价格',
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
      action: '修改库存',
      productId: current.id,
      productTitle: current.title,
      field: '库存',
      currentValue: `${current.stock} 件`,
      targetValue: `${target} 件`,
    };
  }
  // 兜底：未知写工具仍给出可读预览。
  return {
    action: toolName,
    productId: current.id,
    productTitle: current.title,
    field: '值',
    currentValue: JSON.stringify(snapshot(current)),
    targetValue: JSON.stringify(args),
  };
}
