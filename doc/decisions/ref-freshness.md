# Ref freshness

Spans perception, gate, kernel — hence a record. 2026-07-31.

- **Invariant:** a write executes only if its target still is what the model saw when it chose it.
- Refs are per-snapshot and the page **recycles them**. Measured, agent-browser 0.33.0: after a mutation `@e5` went from `option "黄蓝"` to the *next row's* combobox.
- Failure is silent: `fill` exits 0, readback returns the value just written, judge sees success — the write landed, on the wrong element. None of the four classes cover it (`location` only covers refs that fail to resolve).
- Identity = `role` + `name`. Name alone matches every row of a repeated form; role alone is weaker. A **value** change is not an identity change, or a second write to one field would be refused.
- Rejected: whole-page digest. Fires on every keystroke and async re-render → constant refusals → gets switched off. The question is per-ref, not per-page.
- **Fail-open when the page cannot be read.** "We could not look" is not evidence the target moved. Fail-closed applies to what was seen.
- Witness lives in `Gate` (it must refuse on it); the loop feeds it via `witnessSnapshot` on every `snapshot` the model reads. One owner, or the two halves of the invariant drift.
- Runs **before** element-type validation: a ref pointing elsewhere makes the type check, the before-value, the card, and the readback all describe the wrong element.
- Only `snapshot` renumbers refs; `get text` and friends do not count as a new sighting.
- Pinned by `src/gate/refFreshness.samples.ts` (16 rows, captured from the real binary). Asymmetry: false refusal costs one snapshot; false allow silently corrupts everything downstream.
- Cost paid: one `snapshot -i` probe per write with a ref target.
