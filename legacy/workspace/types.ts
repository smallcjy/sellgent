export type RegionKind = 'user_source' | 'agent_proposal' | 'output' | 'system_control';

export interface WorkspaceRegion {
  readonly kind: RegionKind;
  /** Canonical, absolute path established by the kernel when the scope is created. */
  readonly canonicalRoot: string;
  /**
   * User source authority is explicitly mapped by the caller. Directory and
   * filename text are inert data and must never classify source authority.
   */
  readonly materialRole?: SourceMaterialRole;
}

export interface WorkspaceScope {
  readonly taskId: string;
  /** Canonical, absolute task root established by the kernel. */
  readonly root: string;
  readonly regions: readonly WorkspaceRegion[];
}

export type WorkspaceOperation = {
  readonly kind: 'read' | 'write';
  readonly actor: 'kernel' | 'agent' | 'user';
};

export type PathAuthorization =
  | { readonly allowed: true; readonly region: WorkspaceRegion; readonly canonicalPath: string }
  | { readonly allowed: false; readonly reasonCode: string };

export type SourceMaterialRole = 'fact_material' | 'user_rule_material';

export interface SourceSnapshot {
  readonly sourceId: string;
  readonly taskId: string;
  readonly region: 'user_source';
  /** Domain-neutral role played by this material in the current task. */
  readonly materialRole: SourceMaterialRole;
  readonly canonicalPath: string;
  readonly contentHash: string;
  /** SHA-256 identity of readable state and content, never an mtime-derived revision. */
  readonly revision: string;
}

export type InventoryResult =
  | { readonly status: 'ready'; readonly generation: number; readonly sources: readonly SourceSnapshot[] }
  | { readonly status: 'valid_empty'; readonly generation: number; readonly sources: readonly [] }
  | { readonly status: 'unreadable' | 'failed'; readonly reasonCode: string };
