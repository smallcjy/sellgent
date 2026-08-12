import type { EvidencePack } from './retrieval/evidencePack.js';

/**
 * A run that ended well, offered for keeping as a route.
 *
 * `snapshotBeforeLastWrite` is the evidence that matters: it is the page as it
 * was when the agent had arrived and was about to act, which is where the
 * landmarks proving "this is the right place" come from. Taken before the write
 * rather than after because the write may navigate away.
 */
export interface FinishedRun {
  instruction: string;
  summary: string;
  /** Purposes of the browser commands that ran, in order. */
  steps: readonly string[];
  /** How many writes went through the gate. Zero means there is no route here. */
  writes: number;
  snapshotBeforeLastWrite?: string;
  /** URL at that same moment, so a later check can reject a different page first. */
  urlBeforeLastWrite?: string;
  /** Knowledge documents the model actually read during the run. */
  knowledgeUsed: readonly string[];
}

/** The cross-session memory capabilities consumed by the kernel. */
export interface MemoryPort {
  recallForCurrentPage(request: string, signal?: AbortSignal): Promise<string>;
  retrieveEvidence?(
    query: string,
    task: string,
    signal?: AbortSignal,
  ): Promise<{
    pack: EvidencePack;
    knowledgeNames: string[];
  }>;
  recallRoute?(request: string, signal?: AbortSignal): Promise<string>;
  recallTemplate?(
    templateName: string,
    data: string,
    signal?: AbortSignal,
  ): Promise<{ ok: true; text: string } | { ok: false; reason: string }>;
  loadKnowledge?(
    name: string,
    alreadyLoaded: readonly string[],
    signal?: AbortSignal,
  ): Promise<{ ok: true; text: string } | { ok: false; reason: string }>;
  offerRoute?(run: FinishedRun, signal?: AbortSignal): Promise<void>;
  observeCorrection(correction: string, proposed: string): void;
  recordEvidenceLifecycle?(
    retrievalRunId: string,
    phase: 'injected' | 'used',
    evidenceIds: readonly string[],
  ): void;
}
