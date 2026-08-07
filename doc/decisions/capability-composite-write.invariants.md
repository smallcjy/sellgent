# Capability composite-write invariants

- No composite page write may start without a Gate-issued approval credential.
- A composite credential is consumed before the first page mutation and cannot be reused.
- The credential binds capability id, version, operation, page identity, and the whole manifest.
- A manifest that changes after the card is shown must be refused before any write.
- A capability may not add, remove, or substitute approved targets during apply.
- The confirmation card must render actual preflight before and after values.
- Apply success is not completion; an independent readback must match every approved target.
- A partial apply or incomplete readback must report recovery-required, never full success.
- The terminal audit must derive approval data from the credential and be recorded once.
