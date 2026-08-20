# Recovery page-effect invalidation

- A verified Action remains verified history; recovery never rewrites its execution or audit.
- Resume revalidates each completion-frontier effect against the live page before model work continues.
- Only a conclusive expected-before match marks an effect invalid; page mismatch or unreadable state stays unresolved.
- Recovery observation and effect invalidations commit atomically under the current Run claim.
- An invalidated effect no longer suppresses an identical semantic write; the replacement gets a fresh Action and Gate decision.
- Browser replacement starts a new progress-fact epoch without resetting time, token, or money budgets.
- The recovery boundary remains active until a newer verified Action supersedes every invalidated frontier effect.
- Successful empty `get value` output is exposed as `(empty string)` so the model receives a fact, not an ambiguous absence.
- Recovery is read-only and never replays a write; the LLM still chooses the replacement action.
