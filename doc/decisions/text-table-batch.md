# Text table batch invariants

- No table write may execute without one gate-issued manifest credential.
- No credential may authorize a different URL, row, column, slot, before, or after value.
- No snapshot ref, selector, or JavaScript may come from the model.
- No model-supplied semantic row or column key may enter the manifest unless the live table exposes it exactly.
- No footer, summary, sentinel, duplicate, or unnamed row may enter the manifest.
- No column may be resolved by geometry when ordinal header-to-cell mapping is ambiguous.
- No combobox, modal trigger, button, contenteditable, readonly, or unknown control may be written.
- No rendered window may mutate until all its approved targets pass the before-value check.
- No already-written target may re-enter a later overlapping virtual window's before-value check.
- No fixed set of scroll fractions may substitute for seeking every pending SKU row.
- No uniform regional-price shortcut may replace explicit per-cell country targets.
- No duplicate target or uniform/exact overlap may enter one manifest.
- No `country:*` target may resolve to the base `retail` column or another table grid.
- No navigation or total-row-count change may leave the credential valid.
- No success may be reported before every executed text assignment is read back.
