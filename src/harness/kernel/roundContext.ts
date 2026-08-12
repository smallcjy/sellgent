import type { ChatCompletionMessageParam, ChatCompletionTool } from 'openai/resources/chat/completions';
import { debugLog } from '../../runtime/logging/debug.js';
import type { CapabilityManager, CapabilityResolution } from '../memory/capability/manager.js';
import type { MemoryPort } from '../memory/port.js';
import { ContextBudgetError, type Session } from '../session/session.js';
import type { EvidenceLifecycle } from './evidenceLifecycle.js';
import { toolsForCapabilities } from './tools.js';

interface RoundContextUI {
  onNotice(message: string, kind?: 'warning' | 'error' | 'info'): void;
}

interface RoundContextDeps {
  memory: MemoryPort | undefined;
  capabilityManager: CapabilityManager;
  ui: RoundContextUI;
  budget: number;
  minKeepTurns: number;
  charsPerToken: number;
}

interface PackedRound {
  messages: ChatCompletionMessageParam[];
  tools: ChatCompletionTool[];
  diagnostics: unknown;
}

export type PreparedRound =
  | { ok: true; disclosure: CapabilityResolution; packed: PackedRound }
  | { ok: false; message: string };

export class RoundContext {
  private memoryLoaded = false;
  private standingPreference = '';
  private route = '';
  private routeApplied = false;

  constructor(private readonly deps: RoundContextDeps) {}

  async resolveTemplate(
    templateContext: { name: string; data: string } | undefined,
    signal?: AbortSignal,
  ): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
    if (!templateContext || !this.deps.memory?.recallTemplate) {
      return { ok: true, text: '' };
    }
    return this.deps.memory.recallTemplate(templateContext.name, templateContext.data, signal);
  }

  async prepare(
    session: Session,
    instruction: string,
    round: number,
    templateNotes: string,
    evidence: EvidenceLifecycle,
    signal?: AbortSignal,
  ): Promise<PreparedRound> {
    // Derived memory is injected into each fresh model view, never appended to
    // Session history. Persisting it would feed recalled state back into itself.
    await this.recallDerivedContext(instruction, round, signal);

    const disclosure = await this.deps.capabilityManager.resolve(signal);
    const capabilities = disclosure.active.capabilities;
    const tools = toolsForCapabilities(capabilities);
    logCapabilityDisclosure(disclosure, tools);

    try {
      const packed = session.packForLlm(
        {
          budget: this.deps.budget,
          minKeepTurns: this.deps.minKeepTurns,
          charsPerToken: this.deps.charsPerToken,
        },
        {
          tools,
          ...(templateNotes ? { template: templateNotes } : {}),
          ...(this.route ? { route: this.route } : {}),
          ...(this.standingPreference
            ? { standingPreference: this.standingPreference }
            : {}),
          capabilityPrompts: capabilities.map(({ prompt }) => prompt),
          toolResults: evidence.toolResults,
        },
      );
      debugLog(`[context-budget] ${JSON.stringify(packed.diagnostics)}`);
      evidence.recordInjected(packed.messages);
      return { ok: true, disclosure, packed };
    } catch (error) {
      if (!(error instanceof ContextBudgetError)) throw error;
      this.deps.ui.onNotice(error.message, 'warning');
      return { ok: false, message: error.message };
    }
  }

  private async recallDerivedContext(
    instruction: string,
    round: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.deps.memory || round <= 1) return;
    if (!this.memoryLoaded) {
      this.memoryLoaded = true;
      try {
        this.standingPreference = await this.deps.memory.recallForCurrentPage(
          instruction,
          signal,
        );
      } catch {
        this.standingPreference = '';
      }
    }
    if (!this.routeApplied) {
      try {
        // A route may not validate until navigation reaches its page, so retry
        // each round until one applies; standing preferences are recalled once.
        const route = await this.deps.memory.recallRoute?.(instruction, signal) ?? '';
        if (route) {
          this.route = route;
          this.routeApplied = true;
        }
      } catch {
        // Route memory is an accelerant; a miss or unavailable store is silent.
      }
    }
  }
}

function logCapabilityDisclosure(
  disclosure: CapabilityResolution,
  tools: readonly ChatCompletionTool[],
): void {
  const capabilities = disclosure.active.capabilities;
  const capabilityIds = capabilities.map(({ id }) => id).join(', ');
  const capabilityRefs = capabilities.map(
    ({ id, fingerprint, source }) => `${id}#${fingerprint.slice(0, 12)} (${source})`,
  ).join(', ');
  const diagnostics = disclosure.active.diagnostics.map(
    ({ directory, code, message }) => `${directory}: ${code} (${message})`,
  ).join(', ');
  debugLog(
    `Capability registry generation ${disclosure.active.registryGeneration} active: [${capabilityRefs}]; `
    + `lifecycle: generation ${disclosure.active.generation} ${disclosure.kind} `
    + `${disclosure.active.settling ? 'settling' : 'stable'}; `
    + `diagnostics: [${diagnostics}]; `
    + `page capability prompts: [${capabilityIds}]; `
    + `LLM tools: ${tools.map((tool) => tool.function.name).join(', ')}`,
  );
}
