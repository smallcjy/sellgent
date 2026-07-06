import { createInterface, type Interface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { readFile, appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { AgentUI } from '../agent/loop.js';
import type { Session } from '../agent/history.js';
import type { Kernel } from '../kernel/kernel.js';
import {
  resolveCtrlCAction,
  type CtrlCState,
} from '../agent/interrupt.js';

/** 跨重启输入历史召回上限（P1，NF-4.2）：读入的历史行数上限，避免历史文件无界增长拖慢启动。 */
const MAX_PERSISTED_HISTORY_LINES = 100;

/** CLI 交互层：readline 输入指令、展示关键步骤、接确认（NF-4.1）。 */
export class Cli {
  private rl: Interface;
  /** 本轮是否已通过流式 delta 打印过文字（用于避免重复整段打印）。 */
  private streamed = false;
  /** 当前在跑指令的取消源（v0.0.5）：每轮重建、turn 结束清空，避免陈旧 signal 污染（§4.5）。 */
  private controller: AbortController | null = null;
  /** 本次会话新敲的输入行（P1 跨重启持久化用，退出前批量追加，§4.5 / NF-4.2）。 */
  private newInputLines: string[] = [];

  /**
   * @param exitWindowMs Ctrl+C 双击退出窗口（毫秒，默认 1000）。
   * @param historyFile （P1，可选）跨重启输入历史文件路径。传入则启动时读入方向键历史，
   *   退出前追加本次会话新输入；不传则历史只存在于本次进程内存（P0 行为，NF-4.2）。
   *   只存用户敲的原始指令文本，不含 LLM 输出 / 工具结果 / 凭证；使用者需确保该路径已 gitignore。
   */
  constructor(
    private readonly exitWindowMs: number = 1000,
    private readonly historyFile?: string,
  ) {
    // 显式声明 history：不依赖 readline 默认内建行为，确保跨环境（TTY 检测差异）一致启用方向键召回。
    this.rl = createInterface({
      input: stdin,
      output: stdout,
      history: [],
      historySize: 1000,
      removeHistoryDuplicates: true,
    });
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
      onToolCall: (name, args) => {
        console.log(`\n[tool call] ${name} ${JSON.stringify(args)}`);
        // 履约不可逆：在确认门弹出前，先给一个显眼的一次性警示（display-only，不改控制流）。
        if (name === 'fulfill_order') {
          console.log(this.fulfillmentWarning(args));
        }
      },
      onToolResult: (name, summary) => {
        // 订单类工具结果尝试英文友好呈现；无法解析则回退原样（display-only，NF-4.1）。
        const pretty = this.renderToolResult(name, summary);
        console.log(pretty ?? `[result] ${name} → ${summary}`);
      },
      onRetry: ({ attempt, max, delayMs, reason }) =>
        console.log(
          `\n[retry] attempt ${attempt}/${max} (${reason}), retrying in ${(
            delayMs / 1000
          ).toFixed(1)}s…`,
        ),
      onNotice: (t) => console.log(`\n[notice] ${t}`),
    };
  }

  /**
   * 履约不可逆警示（v0.3.2，display-only，NF-4.1）。在确认门弹出前先给一个显眼的一次性提示，
   * 让用户在读到 (y/N) 之前就明白「发货一旦确认无法撤销」。纯呈现——不改任何控制流 / 确认强度。
   */
  private fulfillmentWarning(args: unknown): string {
    const orderId =
      args && typeof args === 'object' && 'orderId' in args
        ? String((args as { orderId: unknown }).orderId)
        : '(unknown)';
    const line = '!'.repeat(50);
    return [
      line,
      `!!  IRREVERSIBLE ACTION: fulfilling / shipping order ${orderId}`,
      '!!  Once shipped, this CANNOT be undone (no rollback).',
      '!!  Confirm carefully at the prompt below.',
      line,
    ].join('\n');
  }

  /**
   * 订单类工具结果的英文友好呈现（v0.3.2，display-only）。解析 JSON 结果，把订单
   * 状态 / 金额 / 行项渲染成可读文本；非订单工具或无法解析时返回 null（调用方回退原样）。
   * 纯呈现层——绝不改控制流 / 不触 store（NF-4.1）。
   */
  private renderToolResult(name: string, summary: string): string | null {
    if (name !== 'query_order' && name !== 'list_orders' && name !== 'find_orders') {
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(summary);
    } catch {
      return null; // 非 JSON（如 "Failed: …"）→ 回退原样
    }

    if (name === 'query_order') {
      if (parsed && typeof parsed === 'object' && (parsed as { found?: boolean }).found === false) {
        const oid = (parsed as { orderId?: string }).orderId ?? '(unknown)';
        return `[result] query_order → Order ${oid} not found.`;
      }
      return `[result] query_order →\n${this.formatOrder(parsed)}`;
    }

    // list_orders → Order[]；find_orders → { count, candidates: Order[] }
    const orders =
      name === 'find_orders'
        ? ((parsed as { candidates?: unknown[] }).candidates ?? [])
        : (parsed as unknown[]);
    if (!Array.isArray(orders)) return null;
    if (orders.length === 0) {
      return `[result] ${name} → No matching orders.`;
    }
    const lines = orders.map((o) => `  • ${this.formatOrderLine(o)}`);
    return `[result] ${name} → ${orders.length} order(s):\n${lines.join('\n')}`;
  }

  /** 单行订单摘要：订单号 · 状态 · 金额（display-only）。 */
  private formatOrderLine(o: unknown): string {
    if (!o || typeof o !== 'object') return String(o);
    const r = o as {
      name?: string;
      id?: string;
      status?: string;
      total?: { amount?: string; currency?: string };
    };
    const label = r.name ?? r.id ?? '(order)';
    const money = r.total ? `${r.total.amount ?? '?'} ${r.total.currency ?? ''}`.trim() : '';
    return `${label}  [${r.status ?? 'unknown'}]${money ? `  ${money}` : ''}`;
  }

  /** 多行订单详情：摘要 + 行项 + 履约单元（display-only）。 */
  private formatOrder(o: unknown): string {
    if (!o || typeof o !== 'object') return String(o);
    const r = o as {
      lineItems?: Array<{ title?: string; quantity?: number; sku?: string }>;
      fulfillmentUnits?: Array<{ id?: string; status?: string }>;
    };
    const out: string[] = [`  ${this.formatOrderLine(o)}`];
    const items = r.lineItems ?? [];
    if (items.length > 0) {
      out.push('  Items:');
      for (const it of items) {
        const sku = it.sku ? ` (${it.sku})` : '';
        out.push(`    - ${it.quantity ?? '?'} × ${it.title ?? '(item)'}${sku}`);
      }
    }
    const units = r.fulfillmentUnits ?? [];
    if (units.length > 0) {
      out.push('  Fulfillment units:');
      for (const u of units) {
        out.push(`    - ${u.id ?? '(unit)'}: ${u.status ?? 'unknown'}`);
      }
    }
    return out.join('\n');
  }

  /**
   * 确认节点用的输入函数（注入到 Agent.deps.ask 与 RollbackService.ask）。
   * 接当前 controller 的 signal：确认等待中按 Ctrl+C → abort → question 抛 AbortError，
   * 这里吞掉返回空串 → confirmOperation 收到非 y → 写不执行（不变量 2 / NF-1.2）。
   */
  ask = async (prompt: string): Promise<string> => {
    const signal = this.controller?.signal;
    try {
      return await this.rl.question(
        `\n${prompt}`,
        signal ? { signal } : {},
      );
    } catch (err) {
      if ((err as { name?: string } | null)?.name === 'AbortError') {
        return ''; // 取消视为非 y（默认安全方向）
      }
      throw err;
    }
  };

  /**
   * P1 跨重启输入历史（§4.5 / NF-4.2）：启动时读入历史文件，逐行 push 进 readline 的
   * 内置 history 数组（越早的行在前，越新的行在后——readline history 数组约定「index 0 = 最新」，
   * 故读文件后需 reverse 一次，让文件里"最后一行"成为召回栈顶）。
   * 文件缺失 / 读取失败 → 安全降级为空历史（不影响启动，NF-2.2 同源约定）。
   */
  private async loadPersistedHistory(): Promise<void> {
    if (!this.historyFile) return;
    let raw: string;
    try {
      raw = await readFile(this.historyFile, 'utf-8');
    } catch {
      return; // 无历史文件（首次运行 / 已被清理）→ 空历史，不报错
    }
    const lines = raw
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '')
      .slice(-MAX_PERSISTED_HISTORY_LINES);
    // readline.history：数组顺序「最新在前」；文件是按写入顺序追加（最新在后），故 reverse。
    // history 在运行时确实存在（readline.Interface 的公开字段），但 node:readline/promises 的
    // TS 类型声明未导出它——cast 访问，不改变运行时行为。
    (this.rl as unknown as { history: string[] }).history.push(...lines.reverse());
  }

  /** P1：把本次会话新敲的输入行追加落盘（退出前调用一次，append-only，NF-4.2）。 */
  private async persistNewInputLines(): Promise<void> {
    if (!this.historyFile || this.newInputLines.length === 0) return;
    try {
      await mkdir(dirname(this.historyFile), { recursive: true });
      await appendFile(this.historyFile, this.newInputLines.map((l) => l + '\n').join(''), 'utf-8');
    } catch {
      // 落盘失败不影响退出（历史持久化是 P1 便利功能，不是护城河，NF-2.2 同源降级）。
    }
  }

  async start(kernel: Kernel): Promise<void> {
    await this.loadPersistedHistory();
    console.log('E-commerce operations agent (v0.3.1) — type an instruction to manage products.');
    console.log('Examples: "look up SKU12345", "change SKU12345 to 49", "add 50 to SKU67890 stock",');
    console.log('          "look up SKU12345 and SKU67890", "mark down SKU12345 and SKU67890 to 39"');
    console.log('          "find products with stock below 10 and restock them to 50" (bulk by criteria)');
    console.log('Undo: type "undo" (undo last write) or "undo session" (undo this session\'s writes).');
    console.log('Sessions: type "sessions" (list), "sessions new [name]" (new), "sessions load <id>" (switch).');
    console.log('Press Ctrl+C to interrupt a running command; press it again while idle to exit.');
    console.log('Type exit / quit to leave.\n');

    const ctrlC: CtrlCState = { running: false, lastCtrlCAt: null };
    let exiting = false;

    // SIGINT 双击处理（§4.5）：运行中取消当前指令；空闲态双击安全退出。
    // 监听 readline 的 'SIGINT'（TTY 下由 readline 接管 Ctrl+C）。
    this.rl.on('SIGINT', () => {
      const action = resolveCtrlCAction(ctrlC, Date.now(), this.exitWindowMs);
      if (action === 'cancel-run') {
        // 取消当前指令：abort 透传到 chat（SDK 请求级）与分派 / 确认检查点。
        this.controller?.abort();
        ctrlC.lastCtrlCAt = Date.now();
      } else if (action === 'warn-exit') {
        ctrlC.lastCtrlCAt = Date.now();
        console.log('\n(press Ctrl+C again to exit)');
      } else {
        // exit：标记退出并关闭 readline，使主循环的 You: question 解除阻塞。
        exiting = true;
        this.rl.close();
      }
    });

    let session = await this.resolveSession(kernel);

    try {
      while (!exiting) {
        let input: string;
        try {
          input = (await this.rl.question('You: ')).trim();
        } catch (err) {
          // readline 关闭（Ctrl+C 退出 / EOF）→ question 抛错 → 退出循环。
          if (exiting || (err as { code?: string } | null)?.code === 'ERR_USE_AFTER_CLOSE') {
            break;
          }
          throw err;
        }
        if (input === '') continue;
        // 记录本次会话新输入（P1 跨重启持久化用，退出前批量追加；仅记非空且非会话控制噪音，NF-4.2）。
        this.newInputLines.push(input);
        if (input === 'exit' || input === 'quit') break;

        // ── undo 指令分发（确定性显式指令，不经 LLM，spec §3.0）──
        if (input === 'undo' || input === 'undo last' || input === 'undo session') {
          ctrlC.running = true;
          this.controller = new AbortController();
          try {
            if (input === 'undo session') {
              await kernel.undoSession(this.controller.signal);
            } else {
              await kernel.undoLast(this.controller.signal);
            }
          } finally {
            ctrlC.running = false;
            this.controller = null;
            ctrlC.lastCtrlCAt = null;
          }
          continue;
        }

        // ── sessions 指令分发（确定性显式指令，不经 LLM，沿用 undo 范式，§4.5）──
        if (input === 'sessions' || input.startsWith('sessions ')) {
          session = await this.dispatchSessions(kernel, input, session);
          continue;
        }

        // ── 普通指令：每轮重建 controller（不用单例，避免陈旧 signal 污染下一轮）──
        ctrlC.running = true;
        this.controller = new AbortController();
        this.streamed = false;
        const result = await kernel.run(session, input, this.controller.signal);
        ctrlC.running = false;
        this.controller = null;
        ctrlC.lastCtrlCAt = null; // turn 结束清空双击窗口

        if (result.stopReason === 'error') {
          console.log('(This turn ended safely due to an error; you can enter a new instruction.)');
        }
        // stopReason === 'aborted' 时 runTurn 已发 'Interrupted; stopped safely.' 提示，回到 You: 输入态。
      }
    } finally {
      if (!exiting) this.rl.close();
      await this.persistNewInputLines(); // P1：退出前批量追加本次会话新输入（NF-4.2）
      console.log('Goodbye.');
    }
  }

  /**
   * 启动时决定用哪个会话（v0.4.1 升级为多会话列表选择，实现计划 §4.5）：
   * `list()` 为空 → 直接新建（保留既有「无历史直接新建」路径）；
   * 恰好一个会话 → 沿用既有 y/n 续接语义（单会话时的向后兼容形态，NF-2.2）；
   * 多个会话 → 打印带序号的列表，供选择加载 / 新建。
   * 找不到 / 损坏时安全降级新建并提示（NF-2.2）。
   */
  private async resolveSession(kernel: Kernel): Promise<Session> {
    const sessions = await kernel.listSessions();

    if (sessions.length === 0) {
      return kernel.createSession();
    }

    if (sessions.length === 1) {
      // 单会话：沿用既有 y/n 续接语义（向后兼容形态，NF-2.2）。
      const ans = (
        await this.rl.question('\nFound a previous session. Continue it? (y/n): ')
      )
        .trim()
        .toLowerCase();

      if (ans === 'y' || ans === 'yes') {
        const restored = await kernel.loadSessionById(sessions[0].id);
        if (restored) {
          console.log(`Resumed previous session: ${restored.turnCount()} turns.\n`); // NF-4.1
          return restored;
        }
        // 找到条目但加载失败（损坏）：降级新建并提示（NF-2.2）。
        console.log('Previous session was empty or corrupted; starting a new session.\n');
        return kernel.createSession();
      }
      return kernel.createSession();
    }

    // 多会话：打印带序号的列表（按 list() 的 mtime 倒序），供选择加载 / 新建。
    console.log('\nFound previous sessions:');
    sessions.forEach((s, i) => {
      const label = s.name || '(unnamed)';
      console.log(`  ${i + 1}. ${label}  [${s.turnCount} turns, last active ${s.lastActiveAt}]`);
    });
    const ans = (
      await this.rl.question(`Select a session number to continue, or 'n' for a new session: `)
    )
      .trim()
      .toLowerCase();

    if (ans === 'n' || ans === '') {
      return kernel.createSession();
    }
    const idx = Number(ans) - 1;
    if (!Number.isInteger(idx) || idx < 0 || idx >= sessions.length) {
      console.log('Unrecognized selection; starting a new session.\n');
      return kernel.createSession();
    }
    const restored = await kernel.loadSessionById(sessions[idx].id);
    if (restored) {
      console.log(`Resumed session "${sessions[idx].name || '(unnamed)'}": ${restored.turnCount()} turns.\n`);
      return restored;
    }
    console.log('Selected session was empty or corrupted; starting a new session.\n');
    return kernel.createSession();
  }

  /**
   * 运行中 `sessions` / `sessions new [name]` / `sessions load <id>` 分发（v0.4.1，§4.5）。
   * 确定性显式指令，不经 LLM（沿用 `undo` 范式，`cli.ts` 既有分发同一层）。返回切换后应
   * 持有的 Session 引用（未切换则原样返回传入的 session）。
   */
  private async dispatchSessions(kernel: Kernel, input: string, session: Session): Promise<Session> {
    if (input === 'sessions') {
      const sessions = await kernel.listSessions();
      if (sessions.length === 0) {
        console.log('\nNo sessions found.');
        return session;
      }
      console.log('\nSessions:');
      sessions.forEach((s, i) => {
        const label = s.name || '(unnamed)';
        console.log(`  ${i + 1}. ${label}  [id=${s.id}, ${s.turnCount} turns, last active ${s.lastActiveAt}]`);
      });
      return session;
    }

    if (input === 'sessions new' || input.startsWith('sessions new ')) {
      const name = input === 'sessions new' ? undefined : input.slice('sessions new '.length).trim();
      const { session: created } = await kernel.createNamedSession(name || undefined);
      console.log(`\nStarted a new session${name ? ` "${name}"` : ''}.\n`);
      return created;
    }

    if (input.startsWith('sessions load ')) {
      const id = input.slice('sessions load '.length).trim();
      const restored = await kernel.loadSessionById(id);
      if (!restored) {
        console.log(`\nSession not found or corrupted: ${id}\n`);
        return session;
      }
      console.log(`\nSwitched to session ${id}: ${restored.turnCount()} turns.\n`);
      return restored;
    }

    console.log('\nUnrecognized sessions command. Try: sessions | sessions new [name] | sessions load <id>\n');
    return session;
  }
}
