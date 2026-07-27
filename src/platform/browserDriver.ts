import type { SnapshotNode } from './browser.js';

export type BrowserEndpoint = {
  port: number;
  browserPath: string;
};

export interface BrowserCommandContext {
  sessionName: string;
  signal?: AbortSignal;
}

export interface BrowserTargetIdentity {
  observationId: string;
  documentGeneration: string;
  nodeIdentity: string;
  targetToken: string;
  semanticFingerprint: string;
  pageDigest: string;
}

export interface BrowserHighlightHandle {
  handle: string;
}

export interface PageObservation {
  complete: boolean;
  /** Actual URL observed from the managed browser after the action. */
  url: string;
  origin?: string;
  title?: string;
  refs: Readonly<Record<string, SnapshotNode>>;
  /** Opaque, fork-issued identity. It is never an LLM-facing selector. */
  targets?: Readonly<Record<string, BrowserTargetIdentity>>;
  text?: readonly string[];
  /** Deterministically observed semantic states; keys are opaque target refs or domain object identities. */
  elementStates?: Readonly<Record<string, string>>;
  objectStatuses?: Readonly<Record<string, string>>;
}

export type BrowserActionResult = {
  status: 'executed' | 'failed' | 'unknown';
  error?: string;
};

/**
 * Managed-browser contract. All calls carry a manager-owned session context;
 * raw browser commands and arbitrary JavaScript are intentionally absent.
 */
export interface BrowserDriver {
  connect(sessionName: string, endpoint: BrowserEndpoint, signal?: AbortSignal): Promise<void>;
  getConnectedEndpoint(sessionName: string, signal?: AbortSignal): Promise<BrowserEndpoint>;
  observe(ctx: BrowserCommandContext): Promise<PageObservation>;
  highlightTarget(target: BrowserTargetIdentity, ctx: BrowserCommandContext): Promise<BrowserHighlightHandle>;
  clearHighlight(handle: BrowserHighlightHandle, ctx: BrowserCommandContext): Promise<'cleared' | 'stale'>;
  open(url: string, ctx: BrowserCommandContext): Promise<BrowserActionResult>;
  click(ref: string, ctx: BrowserCommandContext): Promise<BrowserActionResult>;
  fill(ref: string, value: string, ctx: BrowserCommandContext): Promise<BrowserActionResult>;
  disconnect(ctx: BrowserCommandContext): Promise<void>;
}
