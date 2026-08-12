import type { ToolCall } from '../../runtime/llm/types.js';
import type { ChannelOutcome, VerifiedChannelOutcome } from '../channel/channel.js';
import { renderVerdict } from '../gate/judge.js';
import type { ActiveCapabilitySet, CapabilityManager } from '../memory/capability/manager.js';
import type { MemoryPort } from '../memory/port.js';
import type { Session } from '../session/session.js';
import { BrowserExecutor, renderResult } from './browserExecution.js';
import type { CapabilityExecutor } from './capabilityExecution.js';
import type { EvidenceLifecycle } from './evidenceLifecycle.js';
import type { KnowledgeToolExecutor } from './knowledgeExecution.js';
import {
  BROWSER_BATCH_TOOL_NAME,
  BROWSER_CHOOSE_TOOL_NAME,
  BROWSER_TOOL_NAME,
  FINISH_TOOL_NAME,
  KNOWLEDGE_TOOL_NAME,
  RETRIEVE_EVIDENCE_TOOL_NAME,
} from './tools.js';
import {
  parseBrowserBatchCall,
  parseBrowserCall,
  parseBrowserChooseCall,
  parseFinish,
  parseKnowledgeCall,
  parseRetrieveEvidenceCall,
} from './toolProtocol.js';
import { renderScrollEffect } from '../perception/scrollEffect.js';

export interface Trajectory {
  steps: string[];
  writes: number;
  snapshotBeforeLastWrite?: string;
  urlBeforeLastWrite?: string;
  knowledgeUsed: string[];
}

type RecordOperation = (
  parsed: { command: string[]; purpose: string },
  outcome: ChannelOutcome | VerifiedChannelOutcome,
  instruction: string,
  knowledgeUsed: readonly string[],
) => Promise<void>;

interface ToolDispatchUI {
  onNotice(message: string, kind?: 'warning' | 'error' | 'info'): void;
}

interface ToolDispatcherDeps {
  capabilityManager: CapabilityManager;
  capabilityExecutor: CapabilityExecutor;
  browser: BrowserExecutor;
  knowledge: KnowledgeToolExecutor;
  evidence: EvidenceLifecycle;
  memory: MemoryPort | undefined;
  ui: ToolDispatchUI;
  record: RecordOperation;
}

export type DispatchResult =
  | { kind: 'continue' }
  | { kind: 'stop'; outcome: 'done' | 'blocked'; summary: string };

export class ToolDispatcher {
  constructor(private readonly deps: ToolDispatcherDeps) {}

  async dispatch(
    calls: readonly ToolCall[],
    capabilities: ActiveCapabilitySet,
    session: Session,
    trajectory: Trajectory,
    instruction: string,
    runId: string,
    round: number,
    signal?: AbortSignal,
  ): Promise<DispatchResult> {
    const parallelReads = await this.deps.browser.executeParallelReads(
      calls,
      runId,
      round,
      signal,
    );
    if (parallelReads) {
      for (const { call, command, purpose, outcome } of parallelReads) {
        this.deps.capabilityManager.observe(command, outcome);
        await this.deps.record({ command, purpose }, outcome, instruction, trajectory.knowledgeUsed);
        session.addToolResult(
          call.id,
          outcome.kind === 'refused' ? outcome.message : renderResult(outcome.result),
        );
      }
      return { kind: 'continue' };
    }

    for (const call of calls) {
      const capability = await this.deps.capabilityExecutor.execute(call, capabilities, signal);
      if (capability.kind === 'rejected') {
        session.addToolResult(call.id, capability.content);
        continue;
      }
      if (capability.kind === 'executed') {
        trajectory.steps.push(capability.purpose);
        trajectory.writes += capability.writes;
        await this.deps.record(
          { command: capability.command, purpose: capability.purpose },
          capability.outcome,
          instruction,
          trajectory.knowledgeUsed,
        );
        session.addToolResult(call.id, capability.content);
        continue;
      }

      if (call.name === FINISH_TOOL_NAME) {
        const { outcome, summary } = parseFinish(call.rawArguments);
        session.addToolResult(call.id, 'acknowledged');
        return { kind: 'stop', outcome, summary };
      }

      if (call.name === KNOWLEDGE_TOOL_NAME) {
        const name = parseKnowledgeCall(call.rawArguments);
        if (!name) {
          session.addToolResult(
            call.id,
            'Pass the exact document name supplied by the user or template as {"name": "..."}.',
          );
          continue;
        }
        const result = await this.deps.knowledge.load(name);
        addKnowledgeUsed(trajectory, result.knowledgeNames);
        session.addToolResult(call.id, result.content);
        continue;
      }

      if (call.name === RETRIEVE_EVIDENCE_TOOL_NAME) {
        const query = parseRetrieveEvidenceCall(call.rawArguments);
        if (!query) {
          session.addToolResult(call.id, 'Pass the evidence need as {"query": "..."}.');
          continue;
        }
        const result = await this.deps.knowledge.retrieve(
          query,
          instruction,
          runId,
          round,
          signal,
        );
        addKnowledgeUsed(trajectory, result.knowledgeNames);
        if (result.pack) this.deps.evidence.register(call.id, result.pack);
        session.addToolResult(call.id, result.content);
        continue;
      }

      if (call.name === BROWSER_BATCH_TOOL_NAME) {
        const parsed = parseBrowserBatchCall(call.rawArguments);
        if (!parsed.ok) {
          session.addToolResult(call.id, parsed.message);
          continue;
        }
        const executed = await this.deps.browser.executeBatch(
          parsed.commands,
          parsed.purpose,
          Boolean(this.deps.memory?.offerRoute),
          signal,
        );
        trajectory.steps.push(executed.purpose);
        trajectory.writes += executed.writes;
        applyArrival(trajectory, executed.arrival);
        if (executed.writes > 0) this.deps.capabilityManager.invalidate();
        for (let index = 0; index < executed.outcomes.length; index++) {
          const command = parsed.commands[index];
          const outcome = executed.outcomes[index];
          if (!command || !outcome) continue;
          await this.deps.record(
            { command: [...command], purpose: executed.purpose },
            outcome,
            instruction,
            trajectory.knowledgeUsed,
          );
        }
        session.addToolResult(call.id, executed.content);
        continue;
      }

      if (call.name === BROWSER_CHOOSE_TOOL_NAME) {
        const parsed = parseBrowserChooseCall(call.rawArguments);
        if (!parsed.ok) {
          session.addToolResult(call.id, parsed.message);
          continue;
        }
        const executed = await this.deps.browser.executeChoose(
          parsed.spec,
          parsed.purpose,
          Boolean(this.deps.memory?.offerRoute),
          signal,
        );
        trajectory.steps.push(executed.purpose);
        trajectory.writes += executed.writes;
        applyArrival(trajectory, executed.arrival);
        if (executed.writes > 0) this.deps.capabilityManager.invalidate();
        await this.deps.record(
          { command: executed.command, purpose: executed.purpose },
          executed.outcome,
          instruction,
          trajectory.knowledgeUsed,
        );
        session.addToolResult(call.id, executed.content);
        continue;
      }

      if (call.name !== BROWSER_TOOL_NAME) {
        session.addToolResult(
          call.id,
          `There is no tool named "${call.name}". Use "${BROWSER_TOOL_NAME}", `
            + `"${BROWSER_BATCH_TOOL_NAME}", "${BROWSER_CHOOSE_TOOL_NAME}", `
            + `"${KNOWLEDGE_TOOL_NAME}", "${RETRIEVE_EVIDENCE_TOOL_NAME}", or "${FINISH_TOOL_NAME}".`,
        );
        continue;
      }

      const parsed = parseBrowserCall(call.rawArguments);
      if (!parsed.ok) {
        session.addToolResult(call.id, parsed.message);
        continue;
      }
      trajectory.steps.push(parsed.purpose);
      const executed = await this.deps.browser.execute(
        parsed.command,
        parsed.purpose,
        Boolean(this.deps.memory?.offerRoute),
        runId,
        round,
        signal,
      );
      trajectory.writes += executed.writes;
      applyArrival(trajectory, executed.arrival);
      this.deps.capabilityManager.observe(parsed.command, executed.outcome);
      const verdict = verificationOf(executed.outcome);
      await this.deps.record(parsed, executed.outcome, instruction, trajectory.knowledgeUsed);
      session.addToolResult(
        call.id,
        executed.outcome.kind === 'refused'
          ? executed.outcome.message
          : [
              renderResult(executed.outcome.result),
              verdict ? renderVerdict(verdict) : '',
              executed.scrollEffect ? renderScrollEffect(executed.scrollEffect) : '',
            ].filter(Boolean).join('\n\n'),
      );
      if (verdict?.ok === false && verdict.failure === 'intent') {
        this.deps.ui.onNotice(
          `The page did not end up as approved: ${verdict.observed}.`,
          'warning',
        );
      }
    }
    return { kind: 'continue' };
  }
}

function addKnowledgeUsed(trajectory: Trajectory, names: readonly string[]): void {
  for (const name of names) {
    if (!trajectory.knowledgeUsed.includes(name)) trajectory.knowledgeUsed.push(name);
  }
}

function applyArrival(
  trajectory: Trajectory,
  arrival: { snapshot: string; url: string } | undefined,
): void {
  if (!arrival) return;
  trajectory.snapshotBeforeLastWrite = arrival.snapshot;
  trajectory.urlBeforeLastWrite = arrival.url;
}

function verificationOf(
  outcome: ChannelOutcome | VerifiedChannelOutcome,
) {
  return outcome.kind === 'ran' && 'verdict' in outcome
    ? outcome.verdict
    : undefined;
}
