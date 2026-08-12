/**
 * Which stored route, if any, is the one being asked for now.
 *
 * One site holds several routes — list a product, issue a refund, adjust stock —
 * so origin scoping is not enough to retrieve one. This is the first place in
 * memory that needs to match on *what the user wants*, not on where they are.
 *
 * Word overlap, not embeddings. Two reasons, in order of weight:
 *
 * 1. Retrieval is where memory systems fail (11-46% of the time), while failing
 *    to *use* what was retrieved is rare (4-8%) — Diagnosing Retrieval vs.
 *    Utilization (2603.02473). So the thing to get right is precision, and the
 *    cheap fix for precision is to return one route or none, never a spread of
 *    candidates for the model to sort out. Handing it five routes when one fits
 *    is handing it four wrong maps.
 * 2. Tuning an embedding index against a corpus of three routes is fitting
 *    parameters to noise. Stage 6 revisits this once there is a real corpus;
 *    the measured ceiling there is 77.2% for hybrid + rerank against 57.1% for
 *    keyword alone, so this is a floor being accepted knowingly, not a claim
 *    that overlap is as good.
 */

import type { MemoryEntry } from '../storage/memoryStore.js';

/**
 * Minimum share of a goal's content words that the request has to cover.
 *
 * Deliberately high. A near-miss recall costs the model a wrong map on a real
 * account; a miss costs it the exploration it would have done anyway. Those are
 * not symmetric, so the threshold sits where it produces misses rather than
 * near-misses.
 */
const MIN_SCORE = 0.4;

/**
 * Words carrying no retrieval signal. Short, and only words that would inflate
 * a score without narrowing anything: if "the" counted, every goal would match
 * every request a little.
 */
const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'to', 'of', 'in', 'on', 'at', 'for', 'with',
  'from', 'by', 'as', 'is', 'are', 'be', 'it', 'this', 'that', 'then',
  'do', 'does', 'my', 'me', 'i', 'please', 'help', 'want', 'need', 'can', 'you',
  '的', '了', '我', '把', '给', '帮', '要', '在', '和', '与', '并', '个', '下', '一',
]);

/**
 * Split text into comparable tokens.
 *
 * Latin runs stay whole words; CJK is split per character, because it is written
 * without spaces and a whole clause would be one token that matches nothing.
 * Per-character is crude — it scores "上品" against "上新品" as a partial hit —
 * but crude and working beats correct and absent, and the alternative is a
 * segmentation dependency for a corpus this small.
 */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  // Latin/digit runs, or single CJK characters.
  const pattern = /[a-z0-9]+|[一-鿿]/gi;
  for (const match of text.toLowerCase().matchAll(pattern)) {
    const token = match[0];
    if (token.length === 1 && /[a-z0-9]/i.test(token)) continue; // stray letters
    if (STOPWORDS.has(token)) continue;
    out.push(token);
  }
  return out;
}

/**
 * How well a request covers a stored goal, from 0 to 1.
 *
 * Measured against the goal's tokens rather than the request's: the request
 * carries this run's specifics ("set it to 5499") which the goal deliberately
 * does not, so scoring over the request's tokens would penalise a route for
 * every value the user happened to mention.
 */
export function goalScore(request: string, goal: string): number {
  const goalTokens = new Set(tokenize(goal));
  if (goalTokens.size === 0) return 0;

  const requestTokens = new Set(tokenize(request));
  let hits = 0;
  for (const token of goalTokens) {
    if (requestTokens.has(token)) hits++;
  }
  return hits / goalTokens.size;
}

/**
 * The best-matching route for this request, or undefined when none is close
 * enough.
 *
 * One route, not a ranked list. Two routes for one goal are two maps, and the
 * model has no way to tell which is current — the design note asked for up to
 * two and running it made the case against: whatever is second is, by
 * construction, the less likely one to be right.
 *
 * Ties break toward the more recent entry, since `all()` returns newest first
 * and a re-taught route replaces its predecessor's landmarks.
 */
export function bestRoute(
  request: string,
  candidates: readonly MemoryEntry[],
): { entry: MemoryEntry; score: number } | undefined {
  let best: { entry: MemoryEntry; score: number } | undefined;

  for (const entry of candidates) {
    const goal = entry.route?.goal;
    if (!goal) continue;
    const score = goalScore(request, goal);
    if (score < MIN_SCORE) continue;
    if (!best || score > best.score) best = { entry, score };
  }

  return best;
}
