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
 */
export type MemoryKind = 'site_knowledge' | 'working_strategy';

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
}

/** A memory to be written. `id` / `learnedAt` / `timesSeen` are assigned by the store. */
export type NewMemoryEntry = Omit<MemoryEntry, 'id' | 'learnedAt' | 'timesSeen'>;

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
   */
  recall(origin: string, account: string | undefined, limit?: number): Promise<MemoryEntry[]>;

  /** Everything stored, newest first. Backs the user-facing list. */
  all(): Promise<MemoryEntry[]>;

  /** Delete one entry by id. Returns false when the id was not found. */
  forget(id: string): Promise<boolean>;
}
