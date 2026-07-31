import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { MemoryEntry, MemoryStore, NewMemoryEntry } from './memoryStore.js';

/** How many memories may be injected at once. */
const DEFAULT_RECALL_LIMIT = 8;

/**
 * Local JSONL implementation of the memory store (one file, one entry per line).
 *
 * Same conventions as `JsonlSessionStore`: append-only for writes, per-line
 * fault tolerance on read (a corrupt line is skipped, never fatal), and the
 * file itself is the only source of truth — no sidecar index to drift out of
 * sync with it.
 *
 * Deletion is the one operation that rewrites the file. It has to: the user
 * asked for the memory to be gone, and an append-only tombstone would leave the
 * text on disk. `forget()` therefore rewrites without the deleted line.
 *
 * Single-process assumption, as elsewhere: no file locking.
 */
export class JsonlMemoryStore implements MemoryStore {
  constructor(private readonly filePath: string) {}

  async remember(entry: NewMemoryEntry): Promise<void> {
    const existing = await this.all();

    // Fold near-duplicates instead of appending. Repeating a correction is the
    // signal that it matters, not a reason to store it twice — and a corpus
    // padded with restatements crowds out everything else at recall time.
    // Routes fold on their goal, not their text: two routes can describe the
    // same steps while leading somewhere different, and folding those together
    // would leave one goal pointing at the other's landmarks.
    const duplicate = existing.find((e) =>
      e.kind === entry.kind &&
      e.origin === entry.origin &&
      e.account === entry.account &&
      (entry.kind === 'route'
        ? normalize(e.route?.goal ?? '') === normalize(entry.route?.goal ?? '')
        : normalize(e.text) === normalize(entry.text)),
    );

    // A re-taught route replaces its predecessor rather than bumping a counter.
    // The new landmarks were captured on the page as it is now, and keeping the
    // older ones would be keeping the staler evidence of the two.
    if (duplicate && entry.kind === 'route') {
      duplicate.text = entry.text;
      duplicate.route = entry.route;
      duplicate.timesSeen++;
      duplicate.learnedAt = new Date().toISOString();
      await this.rewrite(existing);
      return;
    }

    if (duplicate) {
      duplicate.timesSeen++;
      duplicate.learnedAt = new Date().toISOString();
      await this.rewrite(existing);
      return;
    }

    // A strategy that shows up under a second account on the same origin is not
    // account-specific after all — it is how this user works the site. Promote
    // it rather than keeping two copies that recall would both return.
    // Routes never promote: promotion means "this does not depend on the
    // account", which is exactly what a route cannot claim.
    const sibling = existing.find(
      (e) =>
        entry.kind === 'working_strategy' &&
        e.kind === 'working_strategy' &&
        e.origin === entry.origin &&
        e.account !== entry.account &&
        normalize(e.text) === normalize(entry.text),
    );

    if (sibling && entry.kind === 'working_strategy') {
      sibling.kind = 'site_knowledge';
      delete sibling.account;
      sibling.timesSeen++;
      sibling.learnedAt = new Date().toISOString();
      await this.rewrite(existing);
      return;
    }

    const record: MemoryEntry = {
      id: randomUUID(),
      ...entry,
      learnedAt: new Date().toISOString(),
      timesSeen: 1,
      successCount: 0,
      failureCount: 0,
    };
    await mkdir(dirname(this.filePath), { recursive: true });
    await appendFile(this.filePath, `${JSON.stringify(record)}\n`, 'utf8');
  }

  async recall(
    origin: string,
    account: string | undefined,
    limit = DEFAULT_RECALL_LIMIT,
  ): Promise<MemoryEntry[]> {
    const all = await this.all();
    return all
      .filter((e) => {
        if (e.origin !== origin) return false;
        // Routes are retrieved by goal and gated on landmarks, not recalled by
        // page. Letting one through here would inject a route hint with no
        // expiry check behind it.
        if (e.kind === 'route') return false;
        // Site knowledge holds for every account on the origin. A strategy
        // holds only for the account that taught it — applying one account's
        // strategy to another is the leak this split exists to prevent.
        if (e.kind === 'site_knowledge') return true;
        return account !== undefined && e.account === account;
      })
      .filter((e) => shouldRecall(e))
      .slice(0, limit);
  }

  async routes(origin: string, account: string | undefined): Promise<MemoryEntry[]> {
    const all = await this.all();
    return all
      .filter(
        (e) =>
          e.kind === 'route' &&
          e.origin === origin &&
          e.route !== undefined &&
          // Scoped like a strategy: a route often depends on what this account is
          // allowed to see, so it does not cross accounts.
          account !== undefined &&
          e.account === account,
      )
      .filter((e) => shouldRecall(e));
  }

  /** Newest first. Corrupt lines are skipped; a bad line never hides the rest. */
  async all(): Promise<MemoryEntry[]> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch {
      return [];
    }

    const entries: MemoryEntry[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as MemoryEntry;
        if (isValid(parsed)) entries.push(parsed);
      } catch {
        // Half-written tail line or hand-edited garbage. Skip it.
      }
    }

    return entries.sort((a, b) => b.learnedAt.localeCompare(a.learnedAt));
  }

  async forget(id: string): Promise<boolean> {
    const all = await this.all();
    const remaining = all.filter((e) => e.id !== id);
    if (remaining.length === all.length) return false;
    await this.rewrite(remaining);
    return true;
  }

  async markOutcome(id: string, success: boolean): Promise<void> {
    const all = await this.all();
    const entry = all.find((e) => e.id === id);
    if (!entry) return;

    if (success) {
      entry.successCount = (entry.successCount ?? 0) + 1;
    } else {
      entry.failureCount = (entry.failureCount ?? 0) + 1;
    }

    await this.rewrite(all);
  }

  /** Replace the file wholesale. Used by deletion and by in-place updates. */
  private async rewrite(entries: MemoryEntry[]): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const body = entries.map((e) => JSON.stringify(e)).join('\n');
    await writeFile(this.filePath, body ? `${body}\n` : '', 'utf8');
  }
}

/** Compare texts ignoring case and surrounding whitespace. */
function normalize(text: string): string {
  return text.trim().toLowerCase();
}

/**
 * Should this memory be recalled, based on its success/failure history?
 *
 * New memories (fewer than 3 uses) are always recalled — they need chances to
 * prove themselves. Established memories with a failure rate over 50% are
 * filtered out: they hurt more than they help.
 */
function shouldRecall(entry: MemoryEntry): boolean {
  const success = entry.successCount ?? 0;
  const failure = entry.failureCount ?? 0;
  const total = success + failure;

  if (total < 3) return true; // New memory, give it chances
  const failureRate = failure / total;
  return failureRate < 0.5; // Stop recalling if it fails more than it succeeds
}

/** A line has to carry the fields recall depends on, or it is not usable. */
function isValid(entry: MemoryEntry): boolean {
  const base =
    typeof entry?.id === 'string' &&
    typeof entry?.text === 'string' &&
    entry.text.trim() !== '' &&
    typeof entry?.origin === 'string' &&
    (entry.kind === 'site_knowledge' ||
      entry.kind === 'working_strategy' ||
      entry.kind === 'route') &&
    typeof entry?.learnedAt === 'string';
  if (!base) return false;

  // A route without landmarks has no expiry check, and a hand-edited or
  // half-written one is exactly the case that would sail through as
  // "always valid". Dropping the line is the safe reading.
  if (entry.kind === 'route') {
    const r = entry.route;
    return (
      !!r &&
      typeof r.goal === 'string' &&
      r.goal.trim() !== '' &&
      typeof r.path === 'string' &&
      r.path.trim() !== '' &&
      typeof r.capturedAt === 'string' &&
      Array.isArray(r.landmarks) &&
      r.landmarks.length > 0 &&
      r.landmarks.every(
        (l) => typeof l?.role === 'string' && typeof l?.name === 'string' && l.name.trim() !== '',
      )
    );
  }
  return true;
}
