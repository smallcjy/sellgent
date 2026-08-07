# Template Capability References

- A Template may list stable Capability ids in frontmatter under `capabilities`.
- The list is generated only from Capability operations actually dispatched in the teaching session.
- The runtime records that provenance alongside the tool result so a later distillation does not infer ids from model prose.
- A reference is a task hint, not an activation rule, dependency resolver, or permission grant.
- Registry URL matching and read-only page probes remain the sole conditions for tool disclosure.
- Missing, malformed, or inactive referenced ids never stop a Template from loading.
- A Template stores ids only; Capability code, schemas, prompts, fingerprints, and versions stay in the Capability artifact.
