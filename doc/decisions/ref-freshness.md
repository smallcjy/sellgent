# Ref freshness

Spans perception, gate, kernel — hence a record. 2026-07-31.
Took AliExpress SKU registration from ~10% (chance) to 100%.

- **Invariant:** a write executes only if its target still is what the model saw when it chose it.
- Refs are per-snapshot and the page **recycles them**. Measured, agent-browser 0.33.0: after a mutation `@e5` went from `option "黄蓝"` to the *next row's* combobox.
- Failure is silent: `fill` exits 0, readback returns the value just written, judge sees success — the write landed, on the wrong element. None of the four classes cover it (`location` only covers refs that fail to resolve).
- **Scope: `fill`/`type`/`select`/`clear`/`upload` only.** Gating `click` was a shipped regression: clicking is how a page is *explored* (opening a dropdown is what churns refs), so it refused hardest during normal use and made the dropdown unreachable. A misdirected click is also not the silent failure above — it is visible in the next snapshot and the loop recovers.
- Identity = `role` + `name`. Name alone matches every row of a repeated form; role alone is weaker. A **value** change is not an identity change, or a second write to one field would be refused.
- **Both sides must come from one snapshot form.** The two disagree about unchanged elements — text renders a container's inner content, JSON reports its accessible name (`generic "使用LazGlobal账号登录"` vs `generic ""`, same instant, 3 of 15 refs). Mixing them made untouched elements compare unequal to themselves. This is why `Gate.witnessPage()` re-reads the page instead of taking the loop's snapshot text, at the cost of one probe per model snapshot.
- **Anonymous elements are not judged.** 6 of 15 refs on the real page were `generic ""`; a mismatch between two of those is not evidence, and the model cannot act on such a refusal. Unnamed elements with a meaningful role (combobox, textbox) still are.
- Rejected: whole-page digest. Fires on every keystroke and async re-render → constant refusals → gets switched off. The question is per-ref, not per-page.
- **Fail-open when the page cannot be read.** "We could not look" is not evidence the target moved. Fail-closed applies to what was seen.
- Witness lives in `Gate` (it must refuse on it); the loop calls `witnessPage` on every `snapshot` the model takes. One owner, or the two halves of the invariant drift.
- Runs **before** element-type validation: a ref pointing elsewhere makes the type check, the before-value, the card, and the readback all describe the wrong element.
- Only `snapshot` renumbers refs; `get text` and friends do not count as a new sighting.
- Pinned by `src/gate/refFreshness.samples.ts` (24 rows from the real binary), including both regressions above. Asymmetry: false refusal costs one snapshot; false allow silently corrupts everything downstream.
- All three defects here were found by running the real binary, never by reading code. The one conclusion drawn without a run ("90% success") was the one that was wrong.
