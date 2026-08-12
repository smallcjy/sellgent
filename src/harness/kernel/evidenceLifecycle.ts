import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { ToolResultPacking } from '../session/session.js';
import type { MemoryPort } from '../memory/port.js';
import {
  renderEvidencePackVariants,
  type EvidencePack,
} from '../memory/retrieval/evidencePack.js';

export class EvidenceLifecycle {
  readonly toolResults = new Map<string, ToolResultPacking>();

  private readonly packs = new Map<string, EvidencePack>();
  private readonly injected = new Map<string, Set<string>>();
  private readonly used = new Map<string, Set<string>>();

  constructor(private readonly memory: MemoryPort | undefined) {}

  register(callId: string, pack: EvidencePack): void {
    this.toolResults.set(callId, {
      category: 'evidence',
      variants: renderEvidencePackVariants(pack),
      required: pack.status === 'conflict',
    });
    this.packs.set(callId, pack);
  }

  recordInjected(messages: readonly ChatCompletionMessageParam[]): void {
    if (!this.memory?.recordEvidenceLifecycle) return;
    const toolResults = new Map<string, string>();
    for (const message of messages) {
      if (message.role !== 'tool' || !('tool_call_id' in message)) continue;
      toolResults.set(message.tool_call_id, messageContentText(message.content));
    }
    for (const [callId, pack] of this.packs) {
      const body = toolResults.get(callId);
      if (!body) continue;
      const already = this.injected.get(pack.retrievalRunId) ?? new Set<string>();
      const newlyInjected = pack.items.flatMap((item) => (
        body.includes(item.evidenceId)
          ? item.sourceEvidenceIds.filter((id) => !already.has(id))
          : []
      ));
      if (newlyInjected.length === 0) continue;
      this.memory.recordEvidenceLifecycle(pack.retrievalRunId, 'injected', newlyInjected);
      for (const id of newlyInjected) already.add(id);
      this.injected.set(pack.retrievalRunId, already);
    }
  }

  recordUsed(responseText: string | null, toolArguments: readonly string[]): void {
    if (!this.memory?.recordEvidenceLifecycle) return;
    const explicitReferences = [responseText ?? '', ...toolArguments].join('\n');
    for (const pack of this.packs.values()) {
      const injectedIds = this.injected.get(pack.retrievalRunId);
      if (!injectedIds) continue;
      const already = this.used.get(pack.retrievalRunId) ?? new Set<string>();
      const newlyUsed = pack.items.flatMap((item) => (
        explicitReferences.includes(item.evidenceId)
          ? item.sourceEvidenceIds.filter((id) => injectedIds.has(id) && !already.has(id))
          : []
      ));
      if (newlyUsed.length === 0) continue;
      this.memory.recordEvidenceLifecycle(pack.retrievalRunId, 'used', newlyUsed);
      for (const id of newlyUsed) already.add(id);
      this.used.set(pack.retrievalRunId, already);
    }
  }
}

function messageContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.flatMap((part) => (
    part && typeof part === 'object' && 'text' in part && typeof part.text === 'string'
      ? [part.text]
      : []
  )).join('\n');
}
