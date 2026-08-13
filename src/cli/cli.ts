import type { Kernel } from '../harness/kernel/loop.js';
import { Session } from '../harness/session/session.js';
import type { SessionStore } from '../harness/session/sessionStore.js';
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
 * The CLI application loop: route commands, retain conversation state, and
 * hand ordinary instructions to the Kernel. Terminal I/O lives in TerminalSurface.
 */
export class Cli {
  private readonly exitWindowMs: number;
  private controller: AbortController | null = null;

  constructor(private readonly deps: CliDeps) {
    this.exitWindowMs = deps.exitWindowMs ?? 1000;
  }

  async start(
    kernel: Kernel,
    session: Session,
    sessionStore?: SessionStore,
    context: { budget: number; charsPerToken: number } = { budget: 120_000, charsPerToken: 4 },
  ): Promise<void> {
    const terminal = this.deps.terminal;
    const ctrlC: CtrlCState = { running: false, lastCtrlCAt: null };
    let activeSession = session;
    // A template remains in force for follow-up turns until explicitly cleared
    // or replaced; a workflow commonly needs user-provided details over turns.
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
          const resumed = await resumeSession(sessionStore, (prompt) => terminal.ask(prompt));
          if (resumed) {
            activeSession = resumed;
            templateContext = undefined;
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
        if (actualInstruction === 'exit' || actualInstruction === 'quit') break;

        ctrlC.running = true;
        this.controller = new AbortController();
        terminal.beginTurn(this.controller.signal);
        try {
          const result = await kernel.runTurn(
            activeSession,
            actualInstruction,
            this.controller.signal,
            templateContext,
          );
          const streamed = terminal.finishTurn();
          this.report(result.stopReason, result.summary, streamed);
        } finally {
          terminal.endTurn();
          ctrlC.running = false;
          this.controller = null;
          ctrlC.lastCtrlCAt = null;
        }
      }
    } finally {
      await terminal.close();
      console.log('\n' + dim('Goodbye.'));
    }
  }

  private report(stopReason: string, summary: string | undefined, streamed: boolean): void {
    if (summary && !streamed) console.log('\n' + summary);
    switch (stopReason) {
      case 'blocked':
        if (!summary) console.log(dim('\nThis stopped before finishing.'));
        break;
      case 'max_rounds':
        console.log(dim('\nThis took more steps than allowed and stopped. Try narrowing the request.'));
        break;
      case 'aborted':
        console.log(dim('\nInterrupted; stopped safely.'));
        break;
      case 'error':
        console.log(dim('\nThis turn ended on an error. You can type a new instruction.'));
        break;
    }
  }
}
