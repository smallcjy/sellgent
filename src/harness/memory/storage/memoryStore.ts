/**
 * Memory storage boundary.
 *
 * Same shape as `SessionStore` / `OperationLog`: the interface is the boundary,
 * JSONL on disk is one implementation. Swapping to SQLite or a remote store
 * later changes the implementation only.
 *
 * This is a third, independent persistence path. It must never merge with the
 * other two: session history serves context restore, the operation log serves
 * write-forensics, and memory serves cross-session recall. Pruning memory can
 * never touch the audit log.
 *
 * What memory may and may not do is fixed:
 * - It may shorten the path to a decision — fewer rounds, fewer wrong targets.
 * - It may never shorten a confirmation. Every write still goes through the
 *   gate, and the card count is unchanged by anything stored here.
 */

/**
 * What kind of thing was learned. The kind decides the scope, so it is stored
 * rather than derived: the same sentence means different things depending on
 * whether it describes the site or the user.
 *
 * - `site_knowledge` — how this site's pages work. True for anyone using the
 *   site, so it is scoped to the origin and shared across accounts.
 * - `working_strategy` — how this user works this account. Two accounts on one
 *   origin can hold opposite strategies, so it is scoped to origin + account.
 *
 * Default to `working_strategy` when unsure. A strategy wrongly filed as site
 * knowledge leaks to another account, where it may be exactly wrong; site
 * knowledge wrongly filed as strategy merely fails to be shared.
 *
 * - `route` — the path to a goal on this site, plus landmarks proving the page
 *   is still the page it was learned on. Scoped like a strategy (origin +
 *   account), because a route often depends on what the account may see.
 *
 * `route` is the only kind that can go stale in a way that hurts: a stale fact
 * costs one extra look, a stale route makes the model act on a wrong map with
 * confidence. That is why it is the only kind carrying landmarks, and why those
 * landmarks are checked by code before it may be injected (see `landmark.ts`).
 */
export type MemoryKind = 'site_knowledge' | 'working_strategy' | 'route';

/** One remembered thing. Never holds credentials or runtime secret values. */
export interface MemoryEntry {
  /** Stable id, for deletion by the user. */
  id: string;
  kind: MemoryKind;
  /** Origin the memory applies to, e.g. "https://admin.shopify.com". */
  origin: string;
  /**
   * Account identity within the origin. The Chrome profile name stands in for
   * the account: it is what actually determines which login the page is under.
   * Absent for `site_knowledge`, which does not vary by account.
   */
  account?: string;
  /** What was learned, in the user's own words where possible. */
  text: string;
  /**
   * What the user was being asked when they said it. Kept because a correction
   * without its trigger is not interpretable later — "use the full name" only
   * means something next to the card it rejected.
   */
  trigger?: string;
  /** ISO timestamp of when this was learned. */
  learnedAt: string;
  /**
   * How many times this has been seen. Used to promote a strategy to origin
   * scope once it recurs under a second account, per the scope rule above.
   */
  timesSeen: number;
  /**
   * How many times a task succeeded after recalling this memory. Incremented
   * when the turn ends with `outcome === 'done'` and this memory was injected.
   */
  successCount: number;
  /**
   * How many times a task failed after recalling this memory. Incremented when
   * the turn ends with a failure stopReason ('blocked', 'max_rounds', 'error')
   * and this memory was injected.
   */
  failureCount: number;
  /** Present only on `kind === 'route'`. */
  route?: RouteDetail;
}

/**
 * A remembered path to a goal, and the evidence needed to trust it later.
 *
 * No selectors and no action sequence. Replaying stored actions means skipping
 * perception, and a page can look the same while meaning something different —
 * that is how the retired `legacy/skill` died. What is stored is a hint; the
 * model still reads the live page, still chooses each action, and every write
 * still goes through the gate.
 */
export interface RouteDetail {
  /**
   * What the user asked for, in their words. This is the retrieval key: one
   * site holds several routes, and "list a new product" must not recall the
   * refund route.
   */
  goal: string;
  /** The path, natural language, no selectors. */
  path: string;
  /**
   * Landmarks proving the destination is still the page this was learned on.
   * Every one must resolve or the route is dropped — see `checkLandmarks`.
   */
  landmarks: readonly { role: string; name: string }[];
  /**
   * URL the landmarks were captured on. Checked before the snapshot scan: a
   * different page is rejected without paying for a snapshot, and it keeps a
   * landmark that happens to also exist elsewhere from passing.
   */
  capturedAt: string;
}

/** A memory to be written. `id` / `learnedAt` / `timesSeen` / `successCount` / `failureCount` are assigned by the store. */
export type NewMemoryEntry = Omit<
  MemoryEntry,
  'id' | 'learnedAt' | 'timesSeen' | 'successCount' | 'failureCount'
>;

export interface MemoryStore {
  /**
   * Record one memory. Append-only.
   *
   * Near-duplicates are folded into the existing entry (bumping `timesSeen`)
   * rather than appended, so repeating a correction does not grow the corpus
   * and inflate what gets injected. Retrieving too much measurably hurts.
   */
  remember(entry: NewMemoryEntry): Promise<void>;

  /**
   * Memories that apply to a page: `site_knowledge` for the origin, plus
   * `working_strategy` for this origin + account.
   *
   * Ordered most-recent-first and capped by `limit`. The cap is deliberate:
   * accuracy against corpus size climbs, plateaus, then degrades as weaker
   * matches crowd the context.
   *
   * Routes are deliberately excluded. They are retrieved by goal and gated on
   * landmark checks, so returning them here would inject a route hint without
   * its expiry check — the one thing route memory must never do.
   */
  recall(origin: string, account: string | undefined, limit?: number): Promise<MemoryEntry[]>;

  /**
   * Routes stored for this origin + account, most recent first.
   *
   * Returns candidates only. Goal matching and the landmark gate are the
   * caller's job: this is storage, and the decision to trust a route belongs
   * with the code that can see the live page.
   */
  routes(origin: string, account: string | undefined): Promise<MemoryEntry[]>;

  /** Everything stored, newest first. Backs the user-facing list. */
  all(): Promise<MemoryEntry[]>;

  /** Delete one entry by id. Returns false when the id was not found. */
  forget(id: string): Promise<boolean>;

  /**
   * Mark a memory as having contributed to a successful or failed task.
   *
   * Called when a turn ends: if the memory was recalled and injected, its
   * success or failure count is incremented. This tracks which memories help
   * and which hurt, so low-success memories can be filtered out of future
   * recalls.
   */
  markOutcome(id: string, success: boolean): Promise<void>;
}
