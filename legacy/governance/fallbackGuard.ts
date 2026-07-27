export type WorkspaceFallbackState =
  | { readonly kind: 'disabled' }
  | { readonly kind: 'not_selected' }
  | {
      readonly kind: 'ready' | 'valid_empty' | 'inventory_failed';
      readonly hasGovernedState: boolean;
      readonly hasPendingOrStale: boolean;
      readonly controlInvalid: boolean;
    };

export type FallbackChoice = 'fallback' | undefined;

export type ExecutionMode =
  | { readonly kind: 'v0_8'; readonly reasonCode: 'workspace_disabled' | 'workspace_not_selected' }
  | { readonly kind: 'v0_8_visible_fallback'; readonly reasonCode: 'explicit_empty_or_failed_inventory'; readonly legacyArtifacts: readonly [] }
  | { readonly kind: 'governed' }
  | { readonly kind: 'blocked'; readonly reasonCode: 'governed_state_retained' | 'fallback_choice_required' | 'control_state_invalid' };

/**
 * Decides only whether the legacy path may be entered. It deliberately returns
 * no governed artifacts: legacy code must never consume retained authority.
 */
export function chooseExecutionMode(state: WorkspaceFallbackState, choice?: FallbackChoice): ExecutionMode {
  if (state.kind === 'disabled') return { kind: 'v0_8', reasonCode: 'workspace_disabled' };
  if (state.kind === 'not_selected') return { kind: 'v0_8', reasonCode: 'workspace_not_selected' };
  if (state.controlInvalid) return { kind: 'blocked', reasonCode: 'control_state_invalid' };
  if (state.hasGovernedState || state.hasPendingOrStale) return { kind: 'blocked', reasonCode: 'governed_state_retained' };
  if (state.kind === 'ready') return { kind: 'governed' };
  if (choice !== 'fallback') return { kind: 'blocked', reasonCode: 'fallback_choice_required' };
  return { kind: 'v0_8_visible_fallback', reasonCode: 'explicit_empty_or_failed_inventory', legacyArtifacts: [] };
}
