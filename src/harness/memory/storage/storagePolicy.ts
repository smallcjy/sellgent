import type { MemoryEntry } from './memoryStore.js';

/** Compare texts ignoring case and surrounding whitespace. */
export function normalizeMemoryText(text: string): string {
  return text.trim().toLowerCase();
}

/**
 * Should this memory be recalled, based on its success/failure history?
 *
 * New memories (fewer than 3 uses) are always recalled — they need chances to
 * prove themselves. Established memories with a failure rate over 50% are
 * filtered out: they hurt more than they help.
 */
export function shouldRecallMemory(entry: MemoryEntry): boolean {
  const success = entry.successCount ?? 0;
  const failure = entry.failureCount ?? 0;
  const total = success + failure;

  if (total < 3) return true; // New memory, give it chances
  const failureRate = failure / total;
  return failureRate < 0.5; // Stop recalling if it fails more than it succeeds
}

/** A line has to carry the fields recall depends on, or it is not usable. */
export function isValidMemoryEntry(entry: MemoryEntry): boolean {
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
