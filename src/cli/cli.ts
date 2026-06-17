import { createInterface, type Interface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import type { Agent, AgentUI } from '../agent/loop.js';

/** CLI 交互层：readline 输入指令、展示关键步骤、接确认（NF-4.1）。 */
export class Cli {
  private rl: Interface;

  constructor() {
    this.rl = createInterface({ input: stdin, output: stdout });
  }

  /** 关键步骤对用户可见（NF-4.1）。注入到 Agent.deps.ui。 */
  buildUI(): AgentUI {
    return {
      onAssistantText: (t) => console.log(`\n助手：${t}`),
      onToolCall: (name, args) =>
        console.log(`\n[解析出工具调用] ${name} ${JSON.stringify(args)}`),
      onToolResult: (name, summary) =>
        console.log(`[执行结果] ${name} → ${summary}`),
      onNotice: (t) => console.log(`\n[提示] ${t}`),
    };
  }

  /** 确认节点用的输入函数（注入到 Agent.deps.ask）。 */
  ask = (prompt: string): Promise<string> => this.rl.question(`\n${prompt}`);

  async start(agent: Agent): Promise<void> {
    console.log('电商运营 Agent (v0.0.1) —— 输入指令操作商品。');
    console.log('示例："查一下 SKU12345"、"把 SKU12345 改成 49 块"、"SKU67890 库存加 50"');
    console.log('输入 exit / quit 退出。\n');

    const history = agent.createHistory();

    try {
      while (true) {
        const input = (await this.rl.question('你：')).trim();
        if (input === '') continue;
        if (input === 'exit' || input === 'quit') break;

        const result = await agent.runTurn(history, input);
        if (result.stopReason === 'error') {
          console.log('（本轮因异常已安全终止，可重新输入指令。）');
        }
      }
    } finally {
      this.rl.close();
      console.log('再见。');
    }
  }
}
