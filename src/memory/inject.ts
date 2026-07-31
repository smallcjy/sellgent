import type { MemoryEntry } from './memoryStore.js';
import type { Template } from './templateStore.js';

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
 *
 * Returns both the rendered text and the IDs of the memories that were included,
 * so the caller can track which memories contributed to this turn's outcome.
 */
/**
 * Render one route as prompt context.
 *
 * Separate from `renderMemories` because a route earns a stronger framing than a
 * note does, and it earns it structurally: by the time this is called, code has
 * confirmed the origin matches and every stored landmark resolves on the live
 * page (`checkLandmarks`). The model is never asked whether the route is still
 * valid — STALE (2605.06527) puts that judgement at 55.2%, so it is not a
 * question worth asking.
 *
 * What is still not claimed: that the route is complete, or that the page beyond
 * the landmarks is unchanged. So it reads as directions, and the last line is
 * the one that has to survive every future edit to this function.
 *
 * Returns both the rendered text and the route's ID, so the caller can track
 * which memory contributed to this turn's outcome.
 */
export function renderRoute(entry: MemoryEntry): { text: string; id: string } {
  const route = entry.route;
  if (!route) return { text: '', id: entry.id };

  const text = [
    '## How this was done here before',
    '',
    `Goal: ${route.goal}`,
    '',
    route.path,
    '',
    'This is a route recorded on an earlier visit, and the landmarks it was stored with have just been checked against the page you are on — so the starting point is confirmed to be the right one. Follow it instead of searching for the way yourself.',
    '',
    'It describes where things are, not what to do to them. If the page disagrees with it anywhere past the start, believe the page: it is a shortcut through the search, not a script, and a step that no longer exists is a step to work around rather than to force.',
    '',
    'Following a route is never a reason to skip a confirmation. Every change it leads to is still shown before it runs.',
  ].join('\n');

  return { text, id: entry.id };
}

export function renderMemories(entries: readonly MemoryEntry[]): { text: string; ids: string[] } {
  if (entries.length === 0) return { text: '', ids: [] };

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

  const text = [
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

  return { text, ids: entries.map((e) => e.id) };
}

/**
 * Render a task template as prompt context.
 *
 * Templates are explicitly invoked by name (`/templateName <data>`), not
 * recalled by goal matching. By the time this is called, the user has chosen
 * to run this template with their data.
 *
 * The template body is markdown (route + field mappings + known pitfalls) and
 * is injected almost verbatim — the model reads it as natural language
 * directions from the user. Stronger framing than a recalled note, because the
 * user explicitly invoked it this session.
 */
export function renderTemplate(template: Template, data: Record<string, unknown>): string {
  // Extract the body (everything after frontmatter)
  const frontmatterEnd = template.content.indexOf('---', 3);
  const body = frontmatterEnd === -1 ? template.content : template.content.slice(frontmatterEnd + 3).trim();

  return [
    `## Task template: ${template.meta.name}`,
    '',
    `Goal: ${template.meta.goal}`,
    '',
    '**Your data for this run:**',
    '',
    '```json',
    JSON.stringify(data, null, 2),
    '```',
    '',
    '**How to complete it (from the template):**',
    '',
    body,
    '',
    'This template was explicitly invoked for this session. Follow it to complete the task, mapping the data above to the platform fields as described. Every write operation still requires confirmation — the template shortens navigation and explains field mappings, it does not bypass the gate.',
  ].join('\n');
}
