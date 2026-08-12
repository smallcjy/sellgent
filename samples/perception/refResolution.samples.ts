/**
 * Table-driven samples for ref resolution — the role/label lookup behind
 * `Perception.describe`.
 *
 * Why this file exists (CLAUDE.md's explicit exception, same class as
 * `landmark.samples.ts` and `verbs.samples.ts`): resolution failure is silent
 * and it already shipped once. `describe()` parsed plain text while its own
 * transport asked for `--json`, so it returned `undefined` for every ref. Each
 * caller that guards on the role took its permissive branch, no error surfaced
 * anywhere, and the element-type validator sat dead through four real runs
 * while looking exactly like a validator that had found nothing wrong.
 *
 * The asymmetry that makes it worth pinning:
 *   - resolves when it should not  → wrong role, a write refused or mislabeled
 *   - fails when it should resolve → validator silently disabled. Invisible.
 *
 * Every ENVELOPE and TEXT constant below is verbatim output from
 * agent-browser 0.33.0 (win32-x64) against
 * `fixtures/pages/element-types.html`. Not written from memory — captured, then
 * pasted. The combobox row is the one that matters: no accessible name, and its
 * only human-readable text is the current value after the colon.
 *
 * Run: npx tsx samples/perception/refResolution.samples.ts
 */

import { describeRef } from '../../src/harness/perception/perception.js';

/** Verbatim `snapshot -i --json`. Truncated only in `lifecycle`, unused here. */
const ENVELOPE = `{"_boundary":{"nonce":"06853365e5437488bdd9b11c574fdf03","origin":"file:///C:/D%E7%9B%98/Project/sellgent/fixtures/pages/element-types.html"},"data":{"lifecycle":{"reused":true},"origin":"file:///C:/D%E7%9B%98/Project/sellgent/fixtures/pages/element-types.html","refs":{"e1":{"name":"Element types","role":"heading"},"e2":{"name":"Find","role":"searchbox"},"e3":{"name":"Notes","role":"textbox"},"e4":{"name":"Save","role":"button"},"e5":{"name":"","role":"combobox"},"e6":{"name":"自定义名称","role":"textbox"},"e7":{"name":"选择主色系","role":"option"},"e8":{"name":"黄蓝","role":"option"},"e9":{"name":"白色","role":"option"}},"snapshot":"- heading \\"Element types\\" [level=1, ref=e1]"},"error":null,"success":true}`;

/** Verbatim plain-text `snapshot -i`, boundary markers included. */
const TEXT = `--- AGENT_BROWSER_PAGE_CONTENT nonce=5f16c9539f7325e4c589f1aee08dc292 origin=file:///C:/D%E7%9B%98/Project/sellgent/fixtures/pages/element-types.html ---
- heading "Element types" [level=1, ref=e1]
- combobox [expanded=false, ref=e5]: 选择主色系
  - option "选择主色系" [selected, ref=e7]
  - option "黄蓝" [ref=e8]
  - option "白色" [ref=e9]
- textbox "自定义名称" [ref=e6]
- searchbox "Find" [ref=e2]
- textbox "Notes" [ref=e3]
- button "Save" [ref=e4]
--- END_AGENT_BROWSER_PAGE_CONTENT nonce=5f16c9539f7325e4c589f1aee08dc292 ---`;

let passed = 0;
let failed = 0;

function check(label: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    passed++;
    return;
  }
  console.error(`FAIL  ${label}\n      expected: ${e}\n      got:      ${a}`);
  failed++;
}

// ── The JSON envelope: what describe() actually receives ──────────────────
// Every row here returned undefined before the fix.

check('envelope: textbox role and name', describeRef(ENVELOPE, 'e6'), {
  label: '自定义名称',
  role: 'textbox',
});

check('envelope: unnamed combobox still yields its role', describeRef(ENVELOPE, 'e5'), {
  label: 'combobox',
  role: 'combobox',
});

check('envelope: searchbox', describeRef(ENVELOPE, 'e2'), {
  label: 'Find',
  role: 'searchbox',
});

check('envelope: button', describeRef(ENVELOPE, 'e4'), {
  label: 'Save',
  role: 'button',
});

check('envelope: option is not a text field', describeRef(ENVELOPE, 'e8'), {
  label: '黄蓝',
  role: 'option',
});

check('envelope: absent ref resolves to nothing', describeRef(ENVELOPE, 'e404'), undefined);

// e1 vs e10-and-up: a prefix match here would report the wrong element's role.
check('envelope: ref is not matched as a prefix', describeRef(ENVELOPE, 'e10'), undefined);

// ── Plain text: the form structure() returns ──────────────────────────────

check('text: attributes before the ref do not hide it', describeRef(TEXT, 'e1'), {
  label: 'Element types',
  role: 'heading',
});

// The row this whole fix is about. No quoted name; the value after `]:` is the
// only readable text, and it reads like placeholder text in a form.
check('text: unnamed combobox takes its value as the label', describeRef(TEXT, 'e5'), {
  label: '选择主色系',
  role: 'combobox',
});

check('text: textbox beside it resolves independently', describeRef(TEXT, 'e6'), {
  label: '自定义名称',
  role: 'textbox',
});

check('text: indented child element', describeRef(TEXT, 'e9'), {
  label: '白色',
  role: 'option',
});

check('text: value after the ref is not part of the name', describeRef('- textbox "Price" [ref=e2]: 5999', 'e2'), {
  label: 'Price',
  role: 'textbox',
});

check('text: escaped quote in a name', describeRef('- button "Say \\"hi\\"" [ref=e1]', 'e1'), {
  label: 'Say "hi"',
  role: 'button',
});

check('text: absent ref resolves to nothing', describeRef(TEXT, 'e77'), undefined);
check('text: ref is not matched as a prefix', describeRef('- button "Save" [ref=e10]', 'e1'), undefined);

// ── Degenerate input resolves to nothing, never to a guess ────────────────

check('empty input', describeRef('', 'e1'), undefined);
check('prose input', describeRef('Page loaded successfully.', 'e1'), undefined);
check('truncated envelope falls through without throwing', describeRef('{"data":{"refs":', 'e1'), undefined);

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
