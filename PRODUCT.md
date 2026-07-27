# Sellgent

**Let people who don't write code hand their own account to an agent that uses the browser.**

Say it in plain language. It clicks. Before it changes anything, it shows you what it's about to do.

---

## Why this product exists

**The browser is the only interface open to everyone.** Every system with a back office has web pages. Not every system has an API, and not every API is open to an individual person. "Knows how to use a browser" covers an order of magnitude more ground than "integrated N platform APIs".

**The model can already read a page. What's missing is whether anyone dares hand over the keys.** Getting an agent to click a button is not the hard part. The hard part is whether a person will hand it a real account that can change prices and ship orders — and, when something goes wrong, be able to say who approved it.

**Capability is common; the ability to absorb a mistake is not.** Claude Code is strong because its users can read its output, correct it, and carry its errors. An operations person cannot. Same model capability, different user, entirely different product.

The line this product owns is not *can it click* — it's **who can safely use it**.

---

## Product shape

### One entrance

One conversation. No skills to write, no workflow to configure, no YAML, no mode switching.

### Three states, only three

**1. Working.** One line of progress by default. Details are expandable, collapsed unless asked.

**2. About to change something.** One card, plus the target element highlighted in the live browser:

```
Change price
  iPhone 15 Pro / 256GB
  ¥5,999  →  ¥5,499

The field is highlighted in the browser.
[Enter] confirm   or type a correction
```

What the user judges is **something they already understand** — is that the right product, is that the right number. Not the agent's confidence score, not a risk tier. To correct it they just type: "not the Pro, the standard one."

**3. Something went wrong.** Which step broke, what the page looks like now, what can be done next. Never "operation failed, status unknown".

### When it asks

The dividing line is **blast radius**, not model confidence.

| Kind of action | Behavior |
|---|---|
| Look, find, paginate, navigate | No prompt |
| Edit, submit, send, publish/unpublish | Ask once, show the card |
| Pay, delete, enter a credential or verification code | Strong confirm — type the full confirmation word |

Users can move this line for their own context. The default must be this.

### Skills work backwards

**Do the job first. Only after it succeeds, ask whether to remember it.**

```
Done. Remember this as a shortcut?
  "Change a product's price"
[y/n]
```

The user never writes YAML and never learns that `goal` / `page_hints` / `constraints` exist. A skill goes from being a **prerequisite cost** to an **after-the-fact benefit**: it works without one, and it's faster with one.

### It can account for itself afterwards

Every action leaves behind: who approved it, what the page looked like at approval time, what was actually done, and how the result was externally verified. Users don't read this. It has to exist anyway — it's the other half of daring to hand over the keys.

---

## Architecture, four layers

### Channel — one dedicated channel that only speaks browser

**Not bash.** A general shell means arbitrary commands on the user's machine, and this product's user is exactly the person handing over a real account.

```
run a browser command (argv array, never a shell string)
  → no shell, no string interpolation, cannot escape into another program
  → return the underlying output verbatim
```

To the model it's as free as bash: full capability surface, documented in the prompt. To the system the boundary is hard.

**Why this matters: capability integration drops from O(N) to O(1).** Wrapping each capability as a typed tool costs a tool definition, a schema, gate rules, preview construction, result mapping, and tests — six pieces, rewritten every time upstream adds something. Capability descriptions belong in the prompt (a document — change one line and you're current), not in code.

### Perception — return readable facts, not status codes

The model must be able to see "this field currently reads 2999", "the button text changed to Saved" — not `executed / blocked / unknown`.

**A blind agent's retry is still blind, so failures accumulate. A sighted agent's retry converges.** This is the root of the error rate.

Paired with **progressive disclosure**: first layer gives structure (regions, interactive elements), second layer expands on demand (read this table, read the text in this region). Never dump a whole-page snapshot every round.

### Gate — write-verb allowlist

The channel is transparent, so judgment moves to the seam. The key observation: **browser write operations are a small closed set** — click, type, select, upload, submit-style keypresses. Five or six verbs.

- Matches the allowlist → resolve target and intent → card → approval → **execute immediately** (nothing may change on the page between approval and execution)
- No match → pass through

Only those five or six verbs are modeled by hand; the rest of the capability surface comes free. **A new capability defaults to "read", so the allowlist is fail-closed by construction.**

### Kernel — loop plus failure attribution

Observe → decide → act → observe again → judge whether the goal is met.

Failure must be classifiable. An unclassifiable failure can only be blindly retried.

| Class | Meaning |
|---|---|
| Perception | Never saw the target |
| Location | Saw it, acted on the wrong thing |
| Execution | Acted, nothing took effect |
| Intent | Took effect, but not what was wanted |

---

## Non-goals

Explicitly out of scope. Adding any of these needs a recorded decision, not a judgment call.

- **No fixed-step workflow engine, state-machine DSL, or heavyweight orchestration framework.**
- **No general shell channel.** The channel only speaks browser. This is the product's safety boundary, not an implementation detail.
- **Users are never required to write a skill.** If a task can only be done by authoring a skill first, that's a product bug.
- **No UI yet.** CLI first. Validate the loop, the confirmation experience, and browser operations before adding a presentation layer.
- **No self-built LLM HTTP transport, browser low-level driver, or terminal line editor.** These are reused; writing them ourselves adds nothing.
- **No e-commerce domain logic in the core.** The core works with pages, elements, actions, goals, approvals, and results. Domain knowledge lives in skills and task data. E-commerce is the first scenario, not a dependency.

---

## Self-built vs reused

**Self-built** — roughly 1,000–1,500 lines, and the whole point of the project:

1. Progressive disclosure in perception — how to express a complex page within a limited context
2. Approval-credential atomicity — how to guarantee no gap between approval and execution
3. Failure attribution into four classes — and how replanning differs per class
4. Evaluation — how task success rate is actually measured

**Reused:** LLM HTTP transport, browser low-level driver, terminal line editing.

Lightweight and self-built hold at the same time.

---

## Hard invariants

1. **Every state-changing browser action goes through the shared gate.** No bypass path — not for a skill, not for a stored preference, not for model confidence.
2. **Approval is single-use and bound.** A credential is issued by the gate alone, binds target identity and page state at issue time, and is void after one use.
3. **The LLM plans; deterministic code executes.** The model chooses high-level semantic actions. Locating, executing, verifying, and recovering are code. Tool surfaces never expose raw selectors or browser commands.
4. **Completion is externally verified.** A model's self-report is not verification. Outcomes must be distinguishable: success, failure, unknown, recovery-required.
5. **The channel only speaks browser.** Argv arrays, never shell strings.
6. **All runtime-visible product text is English** — CLI output, prompts, confirmation cards, errors.
7. **Secrets enter only through environment variables.** Never hardcoded, never written to source, logs, traces, or UI.

---

## Definition of "usable"

Not "the spec's acceptance scenarios pass". It is: **first-attempt success rate over a fixed set of 15–20 real tasks, plus the distribution of failures across the four classes.**

Without that number, "highly usable" cannot be judged, and a green test suite can coexist with a product nobody can use.
