import { createInterface, type Interface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import type { Agent, AgentUI } from '../agent/loop.js';
import type { Session } from '../agent/history.js';
import type { SessionStore } from '../session/sessionStore.js';

/** CLI 交互层：readline 输入指令、展示关键步骤、接确认（NF-4.1）。 */
export class Cli {
  private rl: Interface;
  /** 本轮是否已通过流式 delta 打印过文字（用于避免重复整段打印）。 */
  private streamed = false;

  constructor() {
    this.rl = createInterface({ input: stdin, output: stdout });
  }

  /** 关键步骤对用户可见（NF-4.1）。注入到 Agent.deps.ui。 */
  buildUI(): AgentUI {
    return {
      // 流式文字增量：不换行、边到边输出。首个 delta 前打一个前缀。
      onAssistantTextDelta: (d) => {
        if (!this.streamed) {
          stdout.write('\nAssistant: ');
          this.streamed = true;
        }
        stdout.write(d);
      },
      // 完整文字：流式已逐字打印过则只补一个换行，否则整段打印（向后兼容非流式）。
      onAssistantText: (t) => {
        if (this.streamed) {
          stdout.write('\n');
          this.streamed = false;
        } else {
          console.log(`\nAssistant: ${t}`);
        }
      },
      onToolCall: (name, args) =>
        console.log(`\n[tool call] ${name} ${JSON.stringify(args)}`),
      onToolResult: (name, summary) =>
        console.log(`[result] ${name} → ${summary}`),
      onRetry: ({ attempt, max, delayMs, reason }) =>
        console.log(
          `\n[retry] attempt ${attempt}/${max} (${reason}), retrying in ${(
            delayMs / 1000
          ).toFixed(1)}s…`,
        ),
      onNotice: (t) => console.log(`\n[notice] ${t}`),
    };
  }

  /** 确认节点用的输入函数（注入到 Agent.deps.ask）。 */
  ask = (prompt: string): Promise<string> => this.rl.question(`\n${prompt}`);

  async start(agent: Agent, sessionStore: SessionStore): Promise<void> {
    console.log('E-commerce operations agent (v0.0.4) — type an instruction to manage products.');
    console.log('Examples: "look up SKU12345", "change SKU12345 to 49", "add 50 to SKU67890 stock",');
    console.log('          "look up SKU12345 and SKU67890", "mark down SKU12345 and SKU67890 to 39"');
    console.log('Type exit / quit to leave.\n');

    const session = await this.resolveSession(agent, sessionStore);

    try {
      while (true) {
        const input = (await this.rl.question('You: ')).trim();
        if (input === '') continue;
        if (input === 'exit' || input === 'quit') break;

        this.streamed = false;
        const result = await agent.runTurn(session, input);
        if (result.stopReason === 'error') {
          console.log('(This turn ended safely due to an error; you can enter a new instruction.)');
        }
      }
    } finally {
      this.rl.close();
      console.log('Goodbye.');
    }
  }

  /**
   * 启动时决定用哪个会话（v0.0.4，实现计划 §4.7）：
   * 检测到上次会话则问「continue?」——继续则加载全量历史（逐行容错 + 尾部不成对丢弃），
   * 否则归档旧文件后新建。损坏 / 空时安全降级新建并提示（NF-2.2）。
   */
  private async resolveSession(
    agent: Agent,
    sessionStore: SessionStore,
  ): Promise<Session> {
    if (!(await sessionStore.exists())) {
      return agent.createSession();
    }

    const ans = (
      await this.rl.question('\nFound a previous session. Continue it? (y/n): ')
    )
      .trim()
      .toLowerCase();

    if (ans === 'y' || ans === 'yes') {
      const restored = await sessionStore.load();
      if (restored) {
        const session = agent.restoreSession(restored);
        console.log(`Resumed previous session: ${session.turnCount()} turns.\n`); // NF-4.1
        return session;
      }
      // 文件存在但为空 / 全损坏：降级新建并提示（NF-2.2）。
      console.log('Previous session was empty or corrupted; starting a new session.\n');
      await sessionStore.archive();
      return agent.createSession();
    }

    // 用户选择不继续：归档旧文件后开新会话（评审定档：归档备份不丢历史）。
    await sessionStore.archive();
    return agent.createSession();
  }
}
