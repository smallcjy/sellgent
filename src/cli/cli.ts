import type { Kernel, TurnResult } from '../harness/kernel/loop.js';
import { Session } from '../harness/session/session.js';
import type { SessionStore } from '../harness/session/sessionStore.js';
import type { RunStore } from '../harness/durable/run.js';
import type { TemplateStore } from '../harness/memory/knowledge/templateStore.js';
import type { MemoryStore } from '../harness/memory/storage/memoryStore.js';
import type { LlmClient } from '../runtime/llm/types.js';
import { resolveCtrlCAction, type CtrlCState } from '../runtime/interrupt.js';
import { renderBanner } from './banner.js';
import { dim } from './style.js';
import {
  handleMemoryCommand,
  resolveTemplateInvocation,
  type TemplateContext,
} from './commands/memoryCommands.js';
import {
  handleRuntimeCommand,
  renderPermissionBanner,
  type PermissionControl,
  type ProfileControl,
} from './commands/runtimeCommands.js';
import { resumeSession } from './commands/sessionCommands.js';
import { TerminalSurface } from './terminalSurface.js';

export type { PermissionControl, ProfileControl } from './commands/runtimeCommands.js';

export interface CliDeps {
  terminal: TerminalSurface;
  exitWindowMs?: number;
  permissions?: PermissionControl;
  memory?: MemoryStore;
  profile?: ProfileControl;
  templateStore?: TemplateStore;
  llm?: LlmClient;
  account?: string;
}

/**
 * CLI 应用循环：路由命令、维护会话上下文，并把普通指令交给 Kernel；终端 I/O 由
 * TerminalSurface 独立持有。
 */
export class Cli {
  private readonly exitWindowMs: number;
  private controller: AbortController | null = null;

  constructor(private readonly deps: CliDeps) {
    this.exitWindowMs = deps.exitWindowMs ?? 1000;
  }

  /**
   * 独占终端输入并持续处理内建命令、模板调用与普通 Agent 指令。
   * 每次普通指令使用独立 AbortController；退出路径统一关闭 TerminalSurface，
   * 模板 Context 只在当前 CLI 生命周期内保留，不写入 Session。
   */
  async start(
    kernel: Kernel,
    session: Session,
    sessionId: string,
    sessionStore?: SessionStore,
    runStore?: RunStore,
    context: { budget: number; charsPerToken: number } = { budget: 120_000, charsPerToken: 4 },
  ): Promise<void> {
    const terminal = this.deps.terminal;
    const ctrlC: CtrlCState = { running: false, lastCtrlCAt: null };
    let activeSession = session;
    let activeSessionId = sessionId;
    let pendingInputRunId: string | undefined;
    // 模板跨后续回合持续生效，直到显式 clear 或替换，以支持分多轮补充模板数据。
    let templateContext: TemplateContext | undefined;

    await terminal.open(() => {
      if (resolveCtrlCAction(ctrlC, Date.now(), this.exitWindowMs) === 'cancel-run') {
        terminal.stopSpinner();
        this.controller?.abort();
      }
      ctrlC.lastCtrlCAt = Date.now();
    });
    console.log(renderBanner(renderPermissionBanner(this.deps.permissions)));
    console.log(dim('  ' + '› /resume to continue a saved conversation.\n'));

    const executeTurn = async (
      operation: (signal: AbortSignal) => Promise<TurnResult>,
    ): Promise<TurnResult> => {
      ctrlC.running = true;
      this.controller = new AbortController();
      terminal.beginTurn(this.controller.signal);
      try {
        const result = await operation(this.controller.signal);
        const streamed = terminal.finishTurn();
        this.report(result, streamed);
        return result;
      } finally {
        terminal.endTurn();
        ctrlC.running = false;
        this.controller = null;
        ctrlC.lastCtrlCAt = null;
      }
    };

    try {
      for (;;) {
        const input = await terminal.readInstruction();
        if (input.kind === 'eof') break;
        if (input.kind === 'interrupt') {
          const action = resolveCtrlCAction(ctrlC, Date.now(), this.exitWindowMs);
          ctrlC.lastCtrlCAt = Date.now();
          if (action === 'warn-exit') {
            console.log(dim('\n(press Ctrl+C again to exit)'));
            continue;
          }
          break;
        }
        if (input.kind === 'aborted') continue;

        const instruction = input.value.trim();
        if (instruction === '') {
          ctrlC.lastCtrlCAt = null;
          continue;
        }
        ctrlC.lastCtrlCAt = null;

        if (await handleRuntimeCommand(instruction, {
          permissions: this.deps.permissions,
          profile: this.deps.profile,
          ask: (prompt) => terminal.ask(prompt),
        })) continue;

        if (await handleMemoryCommand(instruction, {
          memory: this.deps.memory,
          templateStore: this.deps.templateStore,
          llm: this.deps.llm,
          account: this.deps.account,
          session: activeSession,
          sessionStore,
          contextBudget: context.budget,
          charsPerToken: context.charsPerToken,
          ask: (prompt) => terminal.ask(prompt),
          signal: this.controller?.signal,
        })) continue;

        if (instruction === '/resume') {
          const resumed = await resumeSession(
            sessionStore,
            runStore,
            (prompt) => terminal.ask(prompt),
          );
          if (resumed) {
            activeSession = resumed.session;
            activeSessionId = resumed.sessionId;
            templateContext = undefined;
            if (resumed.runId) {
              const result = await executeTurn((signal) => (
                kernel.resumeRun(activeSession, resumed.runId!, signal)
              ));
              pendingInputRunId = result.stopReason === 'needs_input'
                ? result.runId
                : undefined;
            }
          }
          continue;
        }

        if (instruction === '/clear') {
          if (templateContext) {
            console.log(dim(`\nNo longer using the template "${templateContext.name}".\n`));
            templateContext = undefined;
          } else {
            console.log(dim('\nNo template is in use.\n'));
          }
          continue;
        }

        if (instruction === 'exit' || instruction === 'quit') break;

        if (pendingInputRunId) {
          terminal.recordInstruction(instruction);
          const result = await executeTurn((signal) => (
            kernel.provideRunInput(activeSession, pendingInputRunId!, instruction, signal)
          ));
          pendingInputRunId = result.stopReason === 'needs_input'
            ? result.runId
            : undefined;
          continue;
        }

        let actualInstruction = instruction;
        if (instruction.startsWith('/') && instruction.length > 1) {
          const selected = await resolveTemplateInvocation(instruction, {
            templateStore: this.deps.templateStore,
            account: this.deps.account,
          });
          if (!selected) continue;
          templateContext = selected;
          console.log(dim(`\nUsing the template "${selected.name}" until /clear.\n`));
          actualInstruction = `Use the template "${selected.name}" with the provided data`;
        }

        terminal.recordInstruction(actualInstruction);
        const result = await executeTurn((signal) => (
          kernel.runTurn(
            activeSession,
            activeSessionId,
            actualInstruction,
            signal,
            templateContext,
          )
        ));
        pendingInputRunId = result.stopReason === 'needs_input'
          ? result.runId
          : undefined;
      }
    } finally {
      await terminal.close();
      console.log('\n' + dim('Goodbye.'));
    }
  }

  private report(result: TurnResult, streamed: boolean): void {
    const { stopReason, summary } = result;
    if (summary && !streamed) console.log('\n' + summary);
    switch (stopReason) {
      case 'needs_input':
        if (!summary) console.log(dim('\nThis task is waiting for your answer.'));
        break;
      case 'awaiting_approval':
        if (!summary) console.log(dim('\nThis task is waiting for approval. Use /resume to continue.'));
        break;
      case 'blocked':
        if (!summary) console.log(dim('\nThis stopped before finishing.'));
        break;
      case 'outcome_unknown':
        console.log(dim(
          '\nStopped with an unknown external outcome. Inspect the affected target before retrying.'
          + (result.resolution?.kind === 'outcome_unknown'
            ? ` Action IDs: ${result.resolution.actionIds.join(', ')}`
            : ''),
        ));
        break;
      case 'failed':
        console.log(dim(
          result.resolution?.kind === 'failed' && result.resolution.code === 'max_rounds'
            ? '\nThis took more steps than allowed and failed. Try narrowing the request.'
            : '\nThe Kernel failed before resolving this task.',
        ));
        break;
      case 'cancelled':
        console.log(dim('\nCancelled before any unresolved side effect existed.'));
        break;
      case 'interrupted':
        console.log(dim('\nExecution was interrupted at a durable boundary. Use /resume if the task is listed.'));
        break;
    }
  }
}
