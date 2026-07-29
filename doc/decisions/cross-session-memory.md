# Cross-session memory

2026-07-29. Spans gate / kernel / config / new `src/memory`, and fixes a storage format.

- Memory may shorten the path to a decision. It may never shorten a confirmation. Speedup shows up as fewer rounds and fewer questions back to the user; card count is unchanged.
- Two kinds, because the kind decides the scope. `site_knowledge` → origin, shared across accounts. `working_strategy` → origin + account. Unsure → the narrow one: a preference wrongly shared applies to another account where it may be exactly wrong.
- The same strategy taught under a second account on one origin is promoted to `site_knowledge`. Recurrence is the evidence it was never account-specific.
- One loop. Memory enters as prompt context and nothing else — no second execution loop, no stored-action replay, no URL gate. The 2,800-line `legacy/skill` attempt died of being a separate execution mode; a skill there meant leaving the conversation.
- Corrections typed on a confirmation card are the source. Highest signal available: nobody overrides a specific proposal for no reason.
- Distillation declines by default. A stored memory is injected into future decisions on a real account, so a missed one costs less than a wrong one. Model unreachable, unparseable, or would require storing a credential → keep nothing.
- Distilled text keeps the specific value. "Use the full legal name" without the name still forces the agent to ask, which is the cost memory exists to remove.
- Injected every round, positioned after the system prompt. The view is rebuilt per round, so a single push survives one LLM call and is gone before the decision that matters.
- Never written into session history. Memory is derived state; persisting it would feed it back into itself on restore.
- Recall failure is never fatal. Memory is an accelerant, not a dependency.
- Third persistence path, independent of session history and the audit log. Pruning memory can never touch the audit log.
- Account identity = Chrome profile. It is what decides which login the pages are under.
- `memory/` is gitignored, as `sessions/` and `logs/` are: runtime artifact holding user content.
- Deliberately deferred: staleness checks on page-structure landmarks (needed before route memory, not before corrections), embedding retrieval and reranking (the measured 20-point lever, but not tunable against a corpus this small), and failure-driven decay wired to the four-class attribution.
- Not done: batch confirmation. It collides with credential-binds-one-target and is the unrollbackable kind of decision.
