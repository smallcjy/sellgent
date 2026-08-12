# Sellgent Coding Instructions

## Read this first

- **[PRODUCT.md](PRODUCT.md)** — what the product is: philosophy, shape, four-layer architecture, non-goals, hard invariants. The only always-loaded product document.
- **[doc/INVARIANTS.md](doc/INVARIANTS.md)** — the 15 things that must never happen. Required reading for the `guard-change` track.

The restart is complete (2026-07-28) and its plan is archived. There is no step counter to check any more: every change goes through one of the three tracks below.

Everything under `doc/archive/` and `legacy/` is history. **Archived means not read.** Do not load it into context and do not cite it as a constraint.

Product identity, non-goals, and hard invariants live in `PRODUCT.md` and are not restated here. This file covers only *how to work*.

## Development flow

One principle: **use the cheapest verification available. Run it > write a test > review a document.** The old process had this backwards, which is how 30k lines of markdown came to coexist with a product that didn't work.

The unit of work is **one verifiable change**, not a version.

### The one hard constraint

**One change = one runnable success check.**

There is no time budget. Before touching code, state in one executable sentence what counts as success. Can't state it → don't start, split it first. If it takes three sentences, it's three changes.

The old process's real hole was not a missing deadline — it allowed unlimited prose to be written before any run happened.

### Order is mandatory

```
run it → change it → run it again → compare
```

"Run the current behavior first" is the pivot of the whole flow. With it, "did this get better" is an observation. Without it, it's a judgment — and judgment already lied once: 386 of 387 tests green on a product that could not be used.

### Three tracks

**`dev-loop`** — roughly 90% of changes: channel, perception, loop, CLI presentation, skill distillation.

The only new file it may create is a trace fixture. Everything else: zero files.

1. State the success check (executable). Can't → stop, split.
2. Run current behavior. Note it **in the conversation, not in a file.**
3. Change the code.
4. Run the same check. Compare.
5. `npm run typecheck` + replay the relevant traces.
6. Commit. The commit message is the record.

No spec, no implementation plan, no study log.

**`guard-change`** — only when genuinely touching the gate, confirmation, audit, or approval atomicity.

1. Invariant list, ≤15 lines: what must never happen.
2. First try to make it **unexpressible** (see Testing). If that works, no test is needed.
3. If it can't be, record a violating trace whose replay must fail.
4. Change the code.
5. Run one real write operation.
6. Commit.

**Mechanical** — deletes, renames, file moves, config. Just do it; the commit message is enough.

### File discipline

**Other than `PRODUCT.md` and the invariant list, ask before creating any new `.md`.** Intermediate artifacts are stopped by this rule, not by good intentions.

Only two documents belong in working context: `PRODUCT.md` and the invariant list. One change per session — a session spanning spec → plan → implement → verify is the most expensive pattern there is.

### Abolished

Per-version specs, implementation plans, study logs, and the annotated-corpus release gate are gone. So is the version-number ritual: continuous commits plus milestone tags.

**One exception:** a change spanning more than three modules, or containing an unrollbackable decision (e.g. swapping the browser substrate), gets ≤20 lines of bullet points in `doc/decisions/`, one line each.

## Testing

No unit tests. Three layers replace them.

**1. Make violations unexpressible** — best case, no test needed.

Turn invariants into structure instead of assertions. Executing a write requires a single-use approval credential; the credential is issued by the gate alone, binds target identity and page state at issue time, and is void after one use. "Bypass the gate" then cannot be written at all, "reuse an old approval" is void, and "the page changed after approval" invalidates itself. Three unit tests become zero. **An error that cannot be expressed does not need to be tested.**

**2. Trace replay** — the automated safety net. Don't write tests, **record** them.

A real run produces a full trace: what the model chose each round, what the browser returned, how the gate ruled, how the human approved, what the audit wrote. Save it as a fixture. On replay the model is substituted by the recorded decision sequence and the browser by the recorded output, so what runs is our own layer — gate classification, credentials, verification, attribution, audit — fully deterministic.

Authoring cost is near zero (run a real task, save it), and the granularity is the task, not the function, so restructuring internals doesn't turn a hundred tests red. Edge cases are recorded too: to test "the page changed after approval", actually change the page at approval time and record it.

The assertion target is a **human-readable audit snapshot**, and the check is its diff:

```
1  navigate    products/12345          (read, no gate)
2  observe     price field = 5999      (read, no gate)
3  GATE        fill: price 5999→5499   sensitive → confirm
4  APPROVED    human, credential #a1f2, page digest 8c3d
5  fill        price = 5499            executed
6  verify      field reads 5499        success
```

A missing gate step, a reused approval, a skipped verification — each shows up directly in the diff. Prose has no failure mode; a diff does.

**3. The real task set** — the only release gate. Real model, real browser, 15–20 real tasks, producing a first-attempt success rate and a failure distribution across the four classes. Run the affected subset per change; run all of it at milestones.

**Known cost:** edge-case coverage of pure functions gets worse. It hurts in exactly two places — the write-verb classifier and page-structure truncation. Each keeps one table-driven sample file next to its function: a column of inputs, a column of expectations, a few dozen lines.

## Commands

What exists today:

```
npm start            # start the CLI — this is how you "run the current behavior"
npm run typecheck    # tsc --noEmit
```

Not built yet, and named here so nobody goes looking: **trace replay** and the **task-set runner**. Until they exist, the trace-replay and task-set clauses of "Done" are satisfied by running the real thing through `npm start` and saying so. `npm test` still points at the old unit-test suite that is being retired — do not treat it as a gate.

Anything else you need to run, ask; don't invent a script.

## Two rules the flow above doesn't cover

**Table-driven sample files are an explicit exception to "zero new files".** Keep them under the repository-level `samples/` directory, grouped by the source module they exercise and named `*.samples.ts`. They belong to whichever track the change belongs to. They are the only assertion files that survive the retirement of unit tests.

**Commits.** One change, one commit. The message states what changed, the success check, and the result of running it. Branch off `main` for anything spanning more than one commit; commit to `main` directly only for mechanical changes. Milestone tags are agreed with the user, one per milestone — don't invent version numbers.

## Done means

All four:

1. The success check stated for this change was **run in a real browser**.
2. `npm run typecheck` is green.
3. Targeted checks are green (guard track: invariant tests / violating-trace replay).
4. The affected subset of the task set has not regressed.

The first one is new, and it is the one the old process was missing.

## Code conventions

- Write code that reads like the code around it: match its naming, comment density, and idioms.
- Match reply and document language to what the user writes. Runtime-visible product text is always English (see `PRODUCT.md`).
- Preserve unrelated working-tree changes. Keep edits scoped to the requested behavior.
- Reuse before building: LLM HTTP transport, browser driver, and terminal line editing are reused. Self-built scope is listed in `PRODUCT.md`.
- Before deleting, look at what's there. During the restart, prefer moving to `legacy/` over deleting — it is a parts bin, not a trash can.
