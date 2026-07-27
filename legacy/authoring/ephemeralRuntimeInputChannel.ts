import { randomUUID } from 'node:crypto';
import type { RuntimeInputSpec } from '../skill/types.js';

export interface RuntimeInputRef {
  kind: 'ephemeral_runtime_input';
  opaqueId: string;
  specName: string;
}

export interface EphemeralRuntimeInputChannel {
  request(spec: RuntimeInputSpec, signal?: AbortSignal): Promise<RuntimeInputRef>;
  consumeOnce(ref: RuntimeInputRef, actionId: string): string;
  dispose(ref: RuntimeInputRef): void;
  disposeAll(): void;
}

/**
 * Keeps ordinary and personal runtime values outside every conversational and
 * durable sink. Callers receive only an unguessable reference; the value is
 * released exactly once immediately before the deterministic handler runs.
 */
export class InMemoryEphemeralRuntimeInputChannel implements EphemeralRuntimeInputChannel {
  private readonly values = new Map<string, { specName: string; value: string; consumed: boolean }>();

  constructor(private readonly ask: (prompt: string) => Promise<string>) {}

  async request(spec: RuntimeInputSpec, signal?: AbortSignal): Promise<RuntimeInputRef> {
    if (signal?.aborted) throw new Error('Runtime input request was cancelled');
    const value = await this.ask(`Runtime input required — ${spec.purpose}. Enter the value for "${spec.name}": `);
    if (signal?.aborted || value.length === 0) throw new Error('Runtime input request was cancelled');
    const opaqueId = randomUUID();
    this.values.set(opaqueId, { specName: spec.name, value, consumed: false });
    return { kind: 'ephemeral_runtime_input', opaqueId, specName: spec.name };
  }

  consumeOnce(ref: RuntimeInputRef, _actionId: string): string {
    if (ref.kind !== 'ephemeral_runtime_input') throw new Error('Invalid runtime input reference');
    const stored = this.values.get(ref.opaqueId);
    if (!stored || stored.consumed || stored.specName !== ref.specName) throw new Error('Runtime input reference is unavailable');
    stored.consumed = true;
    this.values.delete(ref.opaqueId);
    return stored.value;
  }

  dispose(ref: RuntimeInputRef): void {
    this.values.delete(ref.opaqueId);
  }

  disposeAll(): void {
    this.values.clear();
  }
}
