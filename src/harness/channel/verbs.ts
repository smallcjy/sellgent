/**
 * The channel's classification tables.
 *
 * Two explicit lists, and nothing else is allowed. A subcommand the model asks
 * for is either a known read (pass straight through), a known write (must earn
 * an approval credential first), or unclassified — and unclassified is refused.
 *
 * The refusal branch is the whole point. A write-verb allowlist that passes
 * anything it does not recognise fails open: the browser CLI gains a capability
 * upstream, it lands in neither list, and it executes unreviewed. Failure like
 * that is silent, which is exactly the shape of failure this product cannot
 * afford. So the default is no.
 *
 * Cost of a new upstream capability: one line in one of these tables. That is
 * still O(1), which is what the single channel bought us.
 */

/** How the channel treats a subcommand. */
export type VerbClass = 'read' | 'write' | 'unclassified';

/**
 * Subcommands that only observe. They reach the browser without a card.
 *
 * A verb belongs here only if it cannot change the page, the browsing context,
 * or anything on disk. `screenshot` and `pdf` write a local file, but nothing
 * the user's account can be judged by, so they count as reads.
 */
const READ_VERBS = new Set<string>([
  'snapshot',
  'get',
  'is',
  'read',
  'wait',
  'diff',
  'screenshot',
  'pdf',
  'session',
  'profiles',
  'console',
  'errors',
  'network',

  // Navigation and viewport. Going to a page, going back, and scrolling do not
  // change anything the user's account is judged by — reading a different page
  // is still reading. Gating them would mean the agent cannot reach a page at
  // all, so every task would need approval before it could even look.
  //
  // Residual risk worth naming: a URL can carry a side effect (a link that
  // cancels an order on GET). The blast-radius line accepts that, because the
  // alternative costs approval on every single step and trains the user to
  // approve without reading — which is worse than the risk it removes.
  'open',
  'goto',
  'navigate',
  'back',
  'forward',
  'reload',
  'scroll',
  'scrollintoview',

  // Revealing UI. Hover and focus are how menus and dropdowns are discovered;
  // they commit nothing.
  'hover',
  'focus',

  'tab', // `tab list` / `new` / `select`; `tab close` is a write, see below
]);

/**
 * Subcommands that change something. Each one gets a card and a credential.
 *
 * Sourced from the browser CLI's own action dispatch table rather than from
 * intuition about what "a write" means — `headers`, `offline`, and `state load`
 * change what later reads will report, so they are writes even though nobody
 * would call them edits.
 */
const WRITE_VERBS = new Set<string>([
  'click',
  'dblclick',
  'fill',
  'type',
  'press',
  'key',
  'keyboard',
  'keydown',
  'keyup',
  'select',
  'check',
  'uncheck',
  'clear',
  'upload',
  'download',
  'drag',
  'tap',
  'mouse',
  'close',
  'cookies',
  'storage',
  'state',
  'headers',
  'offline',
  'setcontent',
  'clipboard',
  'auth',
  'credentials',
  'highlight',
]);

/**
 * `tab` and `network` read under one subcommand and write under others.
 * Splitting them by first argument keeps `tab list` cheap without letting
 * `tab close` through the read path.
 */
const READ_ONLY_SUBFORMS: Record<string, ReadonlySet<string>> = {
  tab: new Set(['list', 'new', 'select']),
  network: new Set(['requests', 'request', 'har']),
};

/**
 * Classify one subcommand.
 *
 * `argv` is the model's subcommand as an array — verb first, then its
 * arguments. Global flags are never in here; the runtime owns those.
 */
export function classify(argv: readonly string[]): VerbClass {
  const verb = argv[0];
  if (!verb) return 'unclassified';

  // A leading dash means the model is reaching for a global flag. That is the
  // runtime's territory: refuse rather than guess which verb was meant.
  if (verb.startsWith('-')) return 'unclassified';

  if (READ_VERBS.has(verb)) {
    const readOnlyForms = READ_ONLY_SUBFORMS[verb];
    if (readOnlyForms) {
      const subform = argv[1];
      return subform && readOnlyForms.has(subform) ? 'read' : 'write';
    }
    return 'read';
  }

  if (WRITE_VERBS.has(verb)) return 'write';

  return 'unclassified';
}

/**
 * What the user is told when a subcommand lands in neither table.
 *
 * Names the verb so the answer is actionable — someone reading this should know
 * which line to add to which table, rather than hearing a generic refusal.
 */
export function unclassifiedMessage(argv: readonly string[]): string {
  const verb = argv[0] ?? '(empty)';
  return (
    `The browser command "${verb}" is not classified as a read or a write, so it was refused. ` +
    `Commands must be classified before they can run.`
  );
}
