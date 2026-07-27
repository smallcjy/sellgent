import { stdout } from 'node:process';
import { readFile, appendFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AgentUI } from '../agent/loop.js';
import type { Session } from '../agent/history.js';
import type { Kernel } from '../kernel/kernel.js';
import type { HumanControlDecisionSource } from '../browser/browserControlCoordinator.js';
import type { BrowserSessionState } from '../browser/sessionTypes.js';
import {
  resolveCtrlCAction,
  type CtrlCState,
} from '../agent/interrupt.js';
import {
  bold,
  dim,
  cyan,
  green,
  yellow,
  red,
  gray,
  glyph,
  branch,
} from './style.js';
import { Spinner } from './spinner.js';
import { RawInput } from './rawInput.js';
import { InputHistory } from './lineEditor.js';
import { SensitiveInputGuard } from '../authoring/sensitiveInputGuard.js';
import { realpath } from 'node:fs/promises';
import { renderClarificationBatches, renderInputPlan, renderWorkspaceStatus, summarizeSources } from './governanceRender.js';
import type { WorkspaceScope } from '../workspace/types.js';

/** 跨重启输入历史召回上限：读入的历史行数上限，避免历史文件无界增长拖慢启动。 */
const MAX_PERSISTED_HISTORY_LINES = 100;

/** CLI 交互层：raw-mode 自绘输入（闭合框 + 历史）、展示关键步骤、接确认。 */
function formatToolArgs(args: unknown): string {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return '';
  const a = args as Record<string, unknown>;
  const pickSafe = (key: string): string | null => {
    const value = a[key];
    return value == null || value === '' || isSensitiveArgument(key, value) ? null : String(value);
  };
  const primary = pickSafe('sku') ?? pickSafe('productId') ?? pickSafe('orderId') ?? pickSafe('id') ?? pickSafe('query') ?? pickSafe('name');
  if (primary == null) return '<REDACTED ARGS>';
  const extra = pickSafe('price') ?? pickSafe('stock') ?? pickSafe('quantity');
  const label = extra == null ? primary : `${primary}, ${extra}`;
  return label.length > 60 ? `${label.slice(0, 57)}…` : label;
}

function isSensitiveArgument(key: string, value: unknown): boolean {
  return /(?:token|code|password|passcode|secret|otp|captcha|verification.?code|auth(?:orization)?|credential|api.?key|cookie|session|value|email|username|user)/i.test(key)
    || typeof value === 'object';
}

function safeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : 'unknown error';
  return /(?:token|password|secret|credential|api.?key|authorization|bearer)/i.test(message) ? 'sensitive error details were withheld' : message;
}
export { formatToolArgs };

/** CLI 交互层：raw-mode 自绘输入（闭合框 + 历史）、展示关键步骤、接确认。 */
export class Cli implements HumanControlDecisionSource {
  /** Raw-mode 自绘输入器（替代 readline）：闭合输入框 + 内联确认，Ctrl+C 经既有裁决逻辑。 */
  private readonly input = new RawInput();
  /** 输入历史状态机（↑/↓ 召回，跨重启持久化在本类落盘）。 */
  private readonly history = new InputHistory();
  /** 本轮是否已通过流式 delta 打印过文字（用于避免重复整段打印）。 */
  private streamed = false;
  /** 当前在跑指令的取消源：每轮重建、turn 结束时清空，避免陈旧 signal 污染下一轮。 */
  private controller: AbortController | null = null;
  /** 本次会话新敲的输入行（跨重启持久化用，退出前批量追加）。 */
  private newInputLines: string[] = [];
  /** LLM 等待指示器（display-only）：turn 开始起转，首个输出 / 工具调用 / 通知到达即停。 */
  private readonly spinner = new Spinner();
  private readonly sensitiveInputGuard = new SensitiveInputGuard();

  /**
   * @param exitWindowMs Ctrl+C 双击退出窗口（毫秒，默认 1000）。
   * @param historyFile （可选）跨重启输入历史文件路径。传入则启动时读入方向键历史，
   *   退出前追加本次会话新输入；不传则历史只存在于本次进程内存。
   *   只存用户敲的原始指令文本，不含 LLM 输出 / 工具结果 / 凭证；使用者需确保该路径已 gitignore。
   */
  constructor(
    private readonly exitWindowMs: number = 1000,
    private readonly historyFile?: string,
  ) {}

  /** 关键步骤对用户可见。注入到 Agent.deps.ui。 */
  buildUI(): AgentUI {
    return {
      // 流式文字增量：不换行、边到边输出。首个 delta 前停等待动画并打前缀。
      onAssistantTextDelta: (d) => {
        if (!this.streamed) {
          this.spinner.stop();
          stdout.write('\n' + bold(cyan('Assistant')) + dim(' › '));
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
          this.spinner.stop();
          console.log('\n' + bold(cyan('Assistant')) + dim(' › ') + t);
        }
      },
      onToolCall: (name, args) => {
        this.spinner.stop();
        const label = formatToolArgs(args);
        const suffix = label ? dim(` (${label})`) : '';
        console.log(`\n${green(glyph.toolCall)} ${bold(name)}${suffix}`);
        // 履约不可逆：确认门弹出前先给一个显眼的一次性警示。
        if (name === 'fulfill_order') {
          console.log(this.fulfillmentWarning(args));
        }
      },
      onToolResult: (name, summary) => {
        this.spinner.stop();
        // 订单类工具结果尝试英文友好呈现；无法解析则回退原样。
        const pretty = this.renderToolResult(name, summary);
        console.log(pretty ?? branch([dim(summary)]));
      },
      onRetry: ({ attempt, max, delayMs, reason }) => {
        this.spinner.stop();
        console.log(
          '\n' +
            yellow(
              `${glyph.warn} retry ${attempt}/${max} (${reason}), retrying in ${(
                delayMs / 1000
              ).toFixed(1)}s…`,
            ),
        );
      },
      onNotice: (t) => {
        this.spinner.stop();
        console.log('\n' + dim(`${glyph.prompt} ${t}`));
      },
      onBrowserState: (state, message) => this.renderBrowserState(state, message),
    };
  }

  async waitForDecision(signal?: AbortSignal): Promise<'resume' | 'cancel'> {
    while (!signal?.aborted) {
      const result = await this.input.readInline('\nType "resume" when finished, or "cancel" to stop this task: ', signal ? { signal } : {});
      if (result.kind !== 'line') return 'cancel';
      const decision = result.value.trim().toLowerCase();
      if (decision === 'resume') return 'resume';
      if (decision === 'cancel') return 'cancel';
      console.log(dim('Please type "resume" or "cancel".'));
    }
    return 'cancel';
  }

  private renderBrowserState(state: BrowserSessionState, message: string): void {
    this.spinner.stop();
    console.log(`\n${dim(`[Browser ${state}]`)} ${message}`);
  }

  /**
   * 履约不可逆警示。在确认门弹出前先给一个显眼的一次性提示，让用户在读到 (y/N) 之前
   * 就明白「发货一旦确认无法撤销」。纯呈现——不改任何控制流 / 确认强度。
   */
  private fulfillmentWarning(args: unknown): string {
    const orderId =
      args && typeof args === 'object' && 'orderId' in args
        ? String((args as { orderId: unknown }).orderId)
        : '(unknown)';
    const line = red('━'.repeat(50));
    return [
      line,
      `${red(glyph.warn)} ${bold(red('IRREVERSIBLE ACTION'))}: fulfilling / shipping order ${bold(orderId)}`,
      red('  Once shipped, this CANNOT be undone (no rollback).'),
      dim('  Confirm carefully at the prompt below.'),
      line,
    ].join('\n');
  }

  /**
   * 订单类工具结果的英文友好呈现。解析 JSON 结果，把订单状态 / 金额 / 行项渲染成可读
   * 文本；非订单工具或无法解析时返回 null（调用方回退原样）。纯呈现层——绝不改控制流。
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
        return branch([dim(`Order ${oid} not found.`)]);
      }
      return this.formatOrder(parsed);
    }

    // list_orders → Order[]；find_orders → { count, candidates: Order[] }
    const orders =
      name === 'find_orders'
        ? ((parsed as { candidates?: unknown[] }).candidates ?? [])
        : (parsed as unknown[]);
    if (!Array.isArray(orders)) return null;
    if (orders.length === 0) {
      return branch([dim('No matching orders.')]);
    }
    const lines = [
      dim(`${orders.length} order(s):`),
      ...orders.map((o) => `${gray(glyph.bullet)} ${this.formatOrderLine(o)}`),
    ];
    return branch(lines);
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
    const label = cyan(r.name ?? r.id ?? '(order)');
    const money = r.total ? `${r.total.amount ?? '?'} ${r.total.currency ?? ''}`.trim() : '';
    return `${label}  ${dim(`[${r.status ?? 'unknown'}]`)}${money ? `  ${money}` : ''}`;
  }

  /** 多行订单详情：摘要 + 行项 + 履约单元（display-only）。 */
  private formatOrder(o: unknown): string {
    if (!o || typeof o !== 'object') return String(o);
    const r = o as {
      lineItems?: Array<{ title?: string; quantity?: number; sku?: string }>;
      fulfillmentUnits?: Array<{ id?: string; status?: string }>;
    };
    const out: string[] = [this.formatOrderLine(o)];
    const items = r.lineItems ?? [];
    if (items.length > 0) {
      out.push(dim('Items:'));
      for (const it of items) {
        const sku = it.sku ? dim(` (${it.sku})`) : '';
        out.push(`  ${gray('-')} ${it.quantity ?? '?'} × ${it.title ?? '(item)'}${sku}`);
      }
    }
    const units = r.fulfillmentUnits ?? [];
    if (units.length > 0) {
      out.push(dim('Fulfillment units:'));
      for (const u of units) {
        out.push(`  ${gray('-')} ${u.id ?? '(unit)'}: ${dim(u.status ?? 'unknown')}`);
      }
    }
    return branch(out);
  }

  /**
   * 确认节点用的输入函数（注入到 Agent.deps.ask 与 RollbackService.ask）。
   * 接当前 controller 的 signal：确认等待中按 Ctrl+C → abort，读取以 `aborted` 收尾 →
   * 这里返回空串 → confirmOperation 收到非 y → 写不执行。
   */
  ask = async (prompt: string): Promise<string> => {
    const signal = this.controller?.signal;
    // 内联短输入（不进框、不入历史）。
    const res = await this.input.readInline(
      `\n${prompt}`,
      signal ? { signal } : {},
    );
    return res.kind === 'line' ? res.value : '';
  };

  /**
   * 菜单式短输入（会话续接 y/n、会话编号选择）。不接 AbortSignal（启动期无运行中指令），
   * 不入输入历史（内联读取本就不碰历史状态机）。Ctrl+C / EOF → 返回空串（安全默认方向）。
   */
  private async prompt(label: string): Promise<string> {
    const res = await this.input.readInline(label);
    return res.kind === 'line' ? res.value : '';
  }

  /**
   * 跨重启输入历史：启动时读入历史文件，装入 InputHistory 状态机。
   * 约定「最新在前」——文件按写入顺序追加（最新在后），故 reverse 后 load。
   * 文件缺失 / 读取失败 → 安全降级为空历史（不影响启动）。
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
    this.history.load(lines.reverse()); // 文件最后一行 → 召回栈顶（最新在前）
  }

  /** 把本次会话新敲的输入行追加落盘（退出前调用一次，append-only）。 */
  private async persistNewInputLines(): Promise<void> {
    if (!this.historyFile || this.newInputLines.length === 0) return;
    try {
      await mkdir(dirname(this.historyFile), { recursive: true });
      await appendFile(this.historyFile, this.newInputLines.map((l) => l + '\n').join(''), 'utf-8');
    } catch {
      // 落盘失败不影响退出（历史持久化只是便利功能）。
    }
  }

  /** 启动横幅：标题 + 示例 + 控制键提示。着色关闭时为纯文本。 */
  private banner(): string {
    const title = bold(cyan('Web operations agent')) + dim(' (v0.7.2)');
    const hint = (label: string, body: string): string =>
      `  ${gray(glyph.bullet)} ${bold(label)}  ${dim(body)}`;
    return [
      '',
      title,
      '',
      hint('Sessions', '"sessions" · "sessions new [name]" · "sessions load <id>"'),
      hint('Workspace', '"workspace use <path>" · "workspace refresh" · "workspace plan" · "workspace decide <id> <revision> <answer>"'),
      '',
      dim(`  ${glyph.prompt} Ctrl+C interrupts a running command; press again while idle to exit.`),
      dim(`  ${glyph.prompt} Type exit / quit to leave.`),
      '',
    ].join('\n');
  }

  async start(kernel: Kernel): Promise<void> {
    await this.loadPersistedHistory();
    console.log(this.banner());

    const ctrlC: CtrlCState = { running: false, lastCtrlCAt: null };
    let exiting = false;

    // Raw 模式进入：整个会话期常驻 keypress 监听（幂等；非 TTY 下 no-op 走 readline 降级）。
    this.input.start();

    // Ctrl+C 常驻回调只在「无活动读取」时触发——即正在跑 kernel.run（running=true）。此时恒判
    // cancel-run：取消当前指令（abort 透传到 chat 请求级与分派 / 确认检查点）。空闲态在
    // 输入框里的 Ctrl+C 不走这里，而是由 readBox 返回 `interrupt`，在主循环用同一 resolveCtrlCAction
    // 裁决 warn/exit。
    this.input.onCtrlC = () => {
      const action = resolveCtrlCAction(ctrlC, Date.now(), this.exitWindowMs);
      if (action === 'cancel-run') {
        this.spinner.stop(); // 清等待动画（幂等），避免残影盖住中断提示
        this.controller?.abort();
      }
      ctrlC.lastCtrlCAt = Date.now();
    };

    let session = await this.resolveSession(kernel);

    try {
      while (!exiting) {
        // 闭合输入框 + 上下键历史召回（raw 自绘；非 TTY 降级为 readline 单行）。
        const res = await this.input.readBox(this.history);
        if (res.kind === 'eof') break;
        if (res.kind === 'interrupt') {
          // 空闲态 Ctrl+C：走既有双击裁决。warn-exit → 提示后继续等待；exit → 收尾退出。
          const action = resolveCtrlCAction(ctrlC, Date.now(), this.exitWindowMs);
          ctrlC.lastCtrlCAt = Date.now();
          if (action === 'warn-exit') {
            console.log(dim('\n(press Ctrl+C again to exit)'));
            continue;
          }
          break; // exit（双击窗口内第二次）
        }
        if (res.kind === 'aborted') continue; // 理论上 readBox 不返回 aborted，保底
        const input = res.value.trim();
        const admission = this.sensitiveInputGuard.assess(input);
        if (admission.kind === 'rejected') {
          console.log(dim(`\n${admission.message}`));
          continue;
        }
        if (input === '') {
          ctrlC.lastCtrlCAt = null; // 有效交互（哪怕空行）清空双击窗口
          continue;
        }
        ctrlC.lastCtrlCAt = null; // 提交了指令 → 打断双击退出的连击
        // 提交进历史状态机（去重相邻重复）。
        this.history.add(input);
        // 记录本次会话新输入，退出前批量落盘。
        this.newInputLines.push(input);
        if (input === 'exit' || input === 'quit') break;

        // ── workspace commands are explicit lifecycle controls, not a wizard ──
        if (input === 'workspace status' || input === 'workspace refresh' || input === 'workspace plan' || input === 'workspace fallback' || input === 'workspace close' || input.startsWith('workspace use ') || input.startsWith('workspace decide ') || input.startsWith('workspace proposal edit ') || input.startsWith('workspace proposal accept ')) {
          await this.dispatchWorkspace(kernel, input, session);
          continue;
        }

        // ── undo 指令分发（确定性显式指令，不经 LLM）──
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

        // ── sessions 指令分发（确定性显式指令，不经 LLM，沿用 undo 范式）──
        if (input === 'sessions' || input.startsWith('sessions ')) {
          session = await this.dispatchSessions(kernel, input, session);
          continue;
        }

        // ── 普通指令：governance mode is checked before entering either runtime path ──
        const executionMode = kernel.chooseExecutionMode();
        if (executionMode.kind === 'blocked') {
          console.log(`\nGoverned execution is blocked: ${executionMode.reasonCode}. Resolve or refresh the governed state; use "workspace fallback" only when it is explicitly permitted.`);
          continue;
        }
        ctrlC.running = true;
        this.controller = new AbortController();
        this.streamed = false;
        // 等待指示器：turn 开始起转，首个流式 delta / 工具调用 / 通知到达即由对应回调 stop。
        this.spinner.start();
        let result;
        try {
          result = await kernel.run(session, input, this.controller.signal);
        } finally {
          // Keep the managed browser available across conversational turns.
          // It is closed when the CLI exits or when startup/recovery already failed.
          if (result?.browserOutcome && result.browserOutcome.status !== 'completed') {
            await kernel.closeBrowserTask(result.browserOutcome);
          }
        }
        this.spinner.stop(); // 兜底：无任何输出的 turn（幂等）
        ctrlC.running = false;
        this.controller = null;
        ctrlC.lastCtrlCAt = null; // turn 结束清空双击窗口

        if (result.stopReason === 'error') {
          console.log(
            dim('(This turn ended safely due to an error; you can enter a new instruction.)'),
          );
        }
        // stopReason === 'aborted' 时 runTurn 已发 'Interrupted; stopped safely.' 提示，回到 You: 输入态。
      }
    } finally {
      kernel.cancelAuthoring();
      this.input.stop(); // 退出 raw 模式、摘除 keypress 监听、恢复终端（幂等）
      await kernel.closeBrowserTask();
      await this.persistNewInputLines(); // 退出前批量追加本次会话新输入
      console.log('\n' + dim('Goodbye.'));
    }
  }

  /**
   * 启动时决定用哪个会话：
   * `list()` 为空 → 直接新建；恰好一个会话 → y/n 续接；多个会话 → 打印带序号的列表，
   * 供选择加载 / 新建。找不到 / 损坏时安全降级新建并提示。
   */
  private async resolveSession(kernel: Kernel): Promise<Session> {
    const sessions = await kernel.listSessions();

    if (sessions.length === 0) {
      return kernel.createSession();
    }

    if (sessions.length === 1) {
      const ans = (await this.prompt('\nFound a previous session. Continue it? (y/n): '))
        .trim()
        .toLowerCase();

      if (ans === 'y' || ans === 'yes') {
        const restored = await kernel.loadSessionById(sessions[0].id);
        if (restored) {
          console.log(`Resumed previous session: ${restored.turnCount()} turns.\n`);
          return restored;
        }
        // 找到条目但加载失败（损坏）：降级新建并提示。
        console.log('Previous session was empty or corrupted; starting a new session.\n');
        return kernel.createSession();
      }
      return kernel.createSession();
    }

    // 多会话：打印带序号的列表（按 list() 的 mtime 倒序），供选择加载 / 新建。
    console.log('\n' + bold('Found previous sessions:'));
    sessions.forEach((s, i) => {
      const label = s.name || '(unnamed)';
      console.log(
        `  ${dim(`${i + 1}.`)} ${cyan(label)}  ${dim(`[${s.turnCount} turns, last active ${s.lastActiveAt}]`)}`,
      );
    });
    const ans = (
      await this.prompt(`Select a session number to continue, or 'n' for a new session: `)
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

  async dispatchWorkspace(kernel: Kernel, input: string, _session?: Session): Promise<void> {
    if (input === 'workspace status') {
      console.log('\n' + renderWorkspaceStatus(kernel.workspaceStatus(), kernel.currentWorkspaceInventory(), kernel.currentInputPlan()));
      const entries = kernel.currentInputPlan();
      if (entries.length > 0) console.log('\n' + renderInputPlan(entries) + '\n' + renderClarificationBatches(entries));
      return;
    }
    if (input === 'workspace refresh') {
      try {
        const inventory = await kernel.refreshWorkspace();
        console.log(`\nWorkspace refresh: ${summarizeSources(inventory.status === 'ready' ? inventory.sources : [])}`);
        console.log(renderWorkspaceStatus(kernel.workspaceStatus(), inventory, kernel.currentInputPlan()));
        if (inventory.status === 'ready') {
          const plan = await kernel.buildOrRefreshInputPlan(undefined, undefined, 'Refresh the semantic inputs required for the current conversational task.');
          console.log('\n' + renderInputPlan(plan) + '\n' + renderClarificationBatches(plan));
        }
      } catch (error) {
        console.log(`\nWorkspace refresh did not complete: ${safeErrorMessage(error)}`);
      }
      return;
    }
    if (input === 'workspace plan') {
      try {
        const plan = await kernel.buildOrRefreshInputPlan(undefined, undefined, 'Identify the semantic inputs required for the current conversational task.');
        console.log('\n' + renderInputPlan(plan) + '\n' + renderClarificationBatches(plan));
      } catch (error) {
        console.log(`\nInput Plan generation did not complete: ${safeErrorMessage(error)}`);
      }
      return;
    }
    if (input === 'workspace fallback') {
      const mode = kernel.chooseWorkspaceFallback();
      console.log(mode.kind === 'v0_8_visible_fallback'
        ? '\nSafe fallback selected explicitly. Governed artifacts are not available to the legacy path.'
        : `\nFallback blocked: ${mode.kind === 'blocked' ? mode.reasonCode : 'fallback_not_applicable'}.`);
      return;
    }
    if (input.startsWith('workspace proposal edit ')) {
      const match = /^workspace proposal edit\s+(\S+)\s+(\d+)\s+([\s\S]+)$/.exec(input);
      if (!match) { console.log('\nProposal edit requires: workspace proposal edit <semanticInputId> <expectedProposalRevision> <content>.'); return; }
      const [, semanticInputId, revision, value] = match;
      const result = kernel.editProposal({ semanticInputId, expectedRevision: Number(revision), value });
      console.log(result.ok ? `\nProposal edited for ${semanticInputId} at revision ${result.record.revision}. Explicit acceptance is still required.` : `\nProposal edit conflicted for ${semanticInputId}.`);
      return;
    }
    if (input.startsWith('workspace proposal accept ')) {
      const match = /^workspace proposal accept\s+(\S+)\s+(\d+)\s+(\d+)$/.exec(input);
      if (!match) { console.log('\nProposal acceptance requires: workspace proposal accept <semanticInputId> <exactProposalRevision> <expectedDecisionRevision>.'); return; }
      const [, semanticInputId, proposalRevision, decisionRevision] = match;
      const result = kernel.acceptProposalRevision({ semanticInputId, proposalRevision: Number(proposalRevision), expectedDecisionRevision: Number(decisionRevision) }, { kind: 'current_user', actorId: 'cli-user' });
      console.log(result.ok ? `\nExact proposal revision ${proposalRevision} accepted for ${semanticInputId}; Value Decision revision ${result.record.revision} recorded.` : `\nProposal acceptance not recorded for ${semanticInputId}: ${result.reason}.`);
      return;
    }
    if (input.startsWith('workspace decide ')) {
      const match = /^workspace decide\s+(\S+)\s+(\d+)\s+([\s\S]+)$/.exec(input);
      if (!match) {
        console.log('\nDecision requires: workspace decide <semanticInputId> <expectedRevision> <answer>.');
        return;
      }
      const [, semanticInputId, revision, answer] = match;
      const result = kernel.recordValueDecisions([{ semanticInputId, expectedRevision: Number(revision), decision: 'supply', value: answer }], { kind: 'current_user', actorId: 'cli-user' })[0];
      console.log(result.ok
        ? `\nDecision recorded for ${semanticInputId} at revision ${result.record.revision}.`
        : `\nDecision not recorded for ${semanticInputId}: ${result.reason}.`);
      return;
    }
    if (input === 'workspace close') {
      const { abandoned } = kernel.closeTask();
      console.log(abandoned
        ? '\nWorkspace closed. Unresolved or pending governed state was abandoned; no fallback was entered.'
        : '\nWorkspace closed. No governed state was retained and no fallback was entered.');
      return;
    }
    const requested = input.slice('workspace use '.length).trim();
    if (!requested) {
      console.log('\nWorkspace use requires a path.');
      return;
    }
    try {
      const sourceRoot = await realpath(requested);
      const factRoot = join(sourceRoot, '.sellgent-material-facts');
      const ruleRoot = join(sourceRoot, '.sellgent-material-rules');
      await Promise.all([mkdir(factRoot, { recursive: true }), mkdir(ruleRoot, { recursive: true })]);
      const [root, canonicalFacts, canonicalRules] = await Promise.all([realpath(sourceRoot), realpath(factRoot), realpath(ruleRoot)]);
      const scope: WorkspaceScope = {
        taskId: kernel.taskId(), root,
        regions: [
          { kind: 'user_source', canonicalRoot: canonicalFacts, materialRole: 'fact_material' },
          { kind: 'user_source', canonicalRoot: canonicalRules, materialRole: 'user_rule_material' },
        ],
      };
      kernel.openWorkspace(scope);
      console.log('\nWorkspace selected at the explicit root. Semantic regions will be derived from the task plan; no fixed directory names are required and no files were read.');
      console.log(renderWorkspaceStatus(kernel.workspaceStatus()));
    } catch {
      console.log('\nWorkspace selection failed. Select an existing readable directory.');
    }
  }

  /**
   * 运行中 `sessions` / `sessions new [name]` / `sessions load <id>` 分发。
   * 确定性显式指令，不经 LLM（沿用 `undo` 范式）。返回切换后应持有的 Session 引用
   * （未切换则原样返回传入的 session）。
   */
  private async dispatchSessions(kernel: Kernel, input: string, session: Session): Promise<Session> {
    if (input === 'sessions') {
      const sessions = await kernel.listSessions();
      if (sessions.length === 0) {
        console.log('\nNo sessions found.');
        return session;
      }
      console.log('\n' + bold('Sessions:'));
      sessions.forEach((s, i) => {
        const label = s.name || '(unnamed)';
        console.log(
          `  ${gray(`${i + 1}.`)} ${cyan(label)}  ` +
            dim(`[id=${s.id}, ${s.turnCount} turns, last active ${s.lastActiveAt}]`),
        );
      });
      return session;
    }

    if (input === 'sessions new' || input.startsWith('sessions new ')) {
      kernel.cancelAuthoring();
      const name = input === 'sessions new' ? undefined : input.slice('sessions new '.length).trim();
      const { session: created } = await kernel.createNamedSession(name || undefined);
      console.log(`\nStarted a new session${name ? ` "${name}"` : ''}.\n`);
      return created;
    }

    if (input.startsWith('sessions load ')) {
      kernel.cancelAuthoring();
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
