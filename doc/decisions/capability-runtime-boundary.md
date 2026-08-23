# Capability plugin boundary

- Capability is trusted user-owned code installed from the ignored `capabilities/` directory, not repository source, a Memory subsystem, or a page-authored artifact.
- `CapabilityDefinition` is a `page | domain` discriminated union; Domain definitions cannot express activation.
- Page plugins own URL matching, live probes, page programs, semantic location, execution, and verification.
- Domain plugins own deterministic computation and never receive a browser channel or approval credential.
- The Artifact Store discovers local plugin packages at runtime, loads their disclosure documents and resources, and fingerprints the result.
- Capability Host owns registry snapshots, page generations, progressive disclosure, invocation binding, and dispatch.
- Capability SDK contains only plugin contracts, JSON values, assertions, and generic prepared-change shapes.
- Memory learns generic routes and successful skills from execution trajectories, but owns no capability-specific record, registry, runtime, lease, or execution authority.
- The model sees one stable `browser_capability` protocol; plugin-private operation names are not system tools.
- Durable bindings use capability ID, operation name, and fingerprint; plugin-private tool aliases do not exist.
- Every invocation binds plugin kind, id, fingerprint, operation, and schema-validated input before dispatch.
- Page writes become one generic manifest-bound Durable Action through Gate prepare → approve → apply → verify.
- Gate consumes labels, before/after values, digests, and target IDs; it has no table, row, column, slot, or domain knowledge.
- Recovery reloads the same Page plugin and performs read-only manifest reconciliation; Domain reads remain idempotent.
- Page text and model output can never register executable capability code.
