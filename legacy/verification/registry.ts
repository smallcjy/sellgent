import type { ExpectedEffect } from './types.js';

export interface ExpectedEffectVerifier {
  readonly kind: ExpectedEffect['kind'];
}

/** Closed registry: an expectation kind cannot be evaluated unless explicitly registered. */
export class ExpectedEffectVerifierRegistry {
  private readonly verifiers = new Map<ExpectedEffect['kind'], ExpectedEffectVerifier>();

  register(verifier: ExpectedEffectVerifier): void {
    if (this.verifiers.has(verifier.kind)) throw new Error(`Expected-effect verifier already registered: ${verifier.kind}`);
    this.verifiers.set(verifier.kind, verifier);
  }

  require(kind: ExpectedEffect['kind']): ExpectedEffectVerifier {
    const verifier = this.verifiers.get(kind);
    if (!verifier) throw new Error(`Expected-effect verifier is unavailable: ${kind}`);
    return verifier;
  }

  has(kind: ExpectedEffect['kind']): boolean { return this.verifiers.has(kind); }
}
