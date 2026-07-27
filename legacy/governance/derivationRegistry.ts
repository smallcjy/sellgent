import type { ArtifactRecord } from './artifacts.js';

export interface DeterministicDerivationRule {
  readonly ruleId: string;
  derive(inputs: readonly ArtifactRecord[]): unknown;
}

/** Registry-owned deterministic derivations; model output can select a rule but cannot execute it. */
export class DeterministicDerivationRegistry {
  private readonly rules = new Map<string, DeterministicDerivationRule>();

  register(rule: DeterministicDerivationRule): void {
    if (!rule.ruleId || this.rules.has(rule.ruleId)) throw new Error('Derivation rule IDs must be unique.');
    this.rules.set(rule.ruleId, rule);
  }

  has(ruleId: string): boolean { return this.rules.has(ruleId); }

  derive(ruleId: string, inputs: readonly ArtifactRecord[]): unknown {
    const rule = this.rules.get(ruleId);
    if (!rule) throw new Error('Unregistered deterministic derivation rule.');
    return rule.derive(inputs);
  }

  ids(): ReadonlySet<string> { return new Set(this.rules.keys()); }
}
