# Capability runtime boundary

- Capability metadata owns each operation schema, activation probe, fixed page programs, and verification assertions.
- The Registry loads only installed filesystem artifacts; page content and model text never register executable capability code.
- The model sees one stable `browser_capability` protocol; artifact-private operation tool names are not system tools.
- A runtime invocation binds active capability id, fingerprint, operation name, and schema-validated input before dispatch.
- Kernel dispatches an active operation by effect, never by an AliExpress or table-specific system tool name.
- The only read execution primitive is a fixed artifact page program through the browser channel; raw eval remains unavailable to the model.
- Every operation input is validated against its installed artifact JSON Schema before planning and again when rebound.
- Activation and experience verification use generic JSON Pointer assertions; the core has no SKU-row or table-column evaluator.
- Composite writes become one manifest-bound durable Action through Gate prepare → approve → apply → verify.
- Recovery rebinds the same active artifact and performs read-only manifest reconciliation; it cannot replay a write.
- Capability workbench artifacts will not become installed artifacts without an explicit promotion boundary in a later change.
