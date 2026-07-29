import type { MemoryEntry } from './memoryStore.js';

/**
 * Render recalled memories as prompt context.
 *
 * Memory enters the loop here and only here — as text the model reads before
 * deciding. There is no memory-driven execution mode and no replay of stored
 * actions: the model still looks at the live page and still chooses each action
 * itself, and every write still goes through the gate. Memory changes what the
 * model knows going in, never what it is allowed to do.
 *
 * The framing matters as much as the content. These are notes from earlier
 * sessions, and the page may have changed since — so they are presented as
 * things the user said, to be checked against the page, not as instructions
 * that override what the model can see.
 */
export function renderMemories(entries: readonly MemoryEntry[]): string {
  if (entries.length === 0) return '';

  const site = entries.filter((e) => e.kind === 'site_knowledge');
  const strategy = entries.filter((e) => e.kind === 'working_strategy');

  const sections: string[] = [];

  if (site.length > 0) {
    sections.push(
      ['How this site works, learned on earlier visits:', ...site.map((e) => `- ${e.text}`)].join(
        '\n',
      ),
    );
  }

  if (strategy.length > 0) {
    sections.push(
      [
        'How this user works this account — they told you these before:',
        ...strategy.map((e) => `- ${e.text}`),
      ].join('\n'),
    );
  }

  return [
    '## What you already know here',
    '',
    ...sections,
    '',
    'Treat these as standing instructions from the user: apply them without being told again, and do not ask whether they still hold. That is the point of having been told once.',
    '',
    'Two limits. A note describing where something is on the page can go out of date — when a note and the page disagree about structure, believe the page. And when the user asks for something now that contradicts a note, what they just said wins; the note is what they wanted last time, not a veto over this time.',
    '',
    'Following a note is never a reason to skip a confirmation. Every change is still shown before it runs.',
  ].join('\n');
}
