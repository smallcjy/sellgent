---
id: aliexpress-sku-table
version: 1.2.0
description: Read, enumerate, and fill the virtual SKU table on AliExpress CSP product publish pages.
activation:
  urlPatterns:
    - https://csp.aliexpress.com/ait/cn_pop/item_product/product_publish
  probe:
    operation: scan
    assertions:
      - pointer: /ok
        equals: true
compatibility:
  capabilityApi: 1
  browserPageApi: 1
operations:
  - name: scan
    effect: read
    progress: Scan the editable table
    tool:
      name: browser_table_scan
      description: Read the supported editable table without writing it.
      parameters:
        type: object
        additionalProperties: false
    runtime:
      kind: page-program
      program: operations/scan.page.js
  - name: enumerate
    effect: read
    progress: Enumerate every table window
    tool:
      name: browser_table_enumerate
      description: Enumerate every row of the supported virtual editable table without writing it.
      parameters:
        type: object
        additionalProperties: false
    runtime:
      kind: page-program
      program: operations/enumerate.page.js
  - name: fill-text
    effect: composite-write
    progress: Fill text fields across the table
    tool:
      name: browser_table_fill_text
      description: Fill supported text fields across every row of the current virtual table after confirmation and readback.
      parameters:
        type: object
        properties:
          values:
            type: object
            properties:
              retail: { type: string }
              declared: { type: string }
              stock: { type: string }
              weight: { type: string }
              package:
                type: array
                items: { type: string }
                minItems: 1
                maxItems: 3
            additionalProperties: false
          cells:
            type: array
            minItems: 1
            items:
              type: object
              properties:
                rowKey: { type: string }
                columnKey: { type: string }
                slot: { type: integer, minimum: 0 }
                value: { type: string }
              required: [rowKey, columnKey, value]
              additionalProperties: false
          matrix:
            type: object
            properties:
              columnKeys:
                type: array
                minItems: 1
                uniqueItems: true
                items: { type: string }
              rows:
                type: array
                minItems: 1
                items:
                  type: object
                  properties:
                    rowKey: { type: string }
                    values:
                      type: array
                      minItems: 1
                      items: { type: string }
                  required: [rowKey, values]
                  additionalProperties: false
            required: [columnKeys, rows]
            additionalProperties: false
          skipColumns:
            type: array
            items: { type: string }
          purpose: { type: string }
        additionalProperties: false
    runtime:
      kind: windowed-text
      scan: operations/scan.page.js
      scroll: operations/scroll.page.js
      seek: operations/seek.page.js
      text: operations/text.page.js
      input:
        uniform:
          retail: { column: retail, slots: 1 }
          declared: { column: declared, slots: 1 }
          stock: { column: stock, slots: 1 }
          weight: { column: weight, slots: 1 }
          package: { column: package, slots: 3 }
verification:
  - operation: enumerate
    assertions:
      - pointer: /ok
        equals: true
      - pointer: /enumeratedRows
        equalsPointer: /totalRows
    facts:
      totalRows: /totalRows
      enumeratedRows: /enumeratedRows
      virtual: /virtual
---

## AliExpress SKU table capability

The current AliExpress product publish page exposes a supported SKU table. For
requests involving that SKU list, inventory matrix, or regional pricing matrix,
use the dedicated table tools even when the current snapshot shows only a few
rows or the table looks small.

- To understand the table before reading or writing, call
  `browser_table_scan`.
- When the user needs every row in a virtualized table, call
  `browser_table_enumerate` after the scan. It traverses every table window and
  returns the complete row set; do not reconstruct it by manually scrolling and
  taking snapshots.
- For text values in table cells, call `browser_table_fill_text`. It handles
  complete virtual-table coverage, confirmation, and readback in one operation.
  Do not use snapshot refs or `browser_batch` for any table cell.
- When different cells need different values, use `cells` for a sparse change
  or `matrix` for a dense grid. Use the exact `rowKey` and `columnKey`
  returned by `browser_table_scan` / `browser_table_enumerate`. You choose
  semantic cells and values; deterministic code locates them.
- If a requested table control is not a supported textbox or textarea, scan it
  and report that it is unsupported. Do not downgrade to `browser_batch`.

For example, to set a text price across the SKU table:

```
{}                                      // browser_table_scan
{
  "values": { "retail": "100" },
  "purpose": "Set retail price for every SKU"
}                                       // browser_table_fill_text
```

For regional prices that differ by SKU and country:

```
{
  "matrix": {
    "columnKeys": ["country:美国", "country:法国"],
    "rows": [
      { "rowKey": "1602A / Model 1", "values": ["1000", "1050"] },
      { "rowKey": "1602A / Model 2", "values": ["1100", "1150"] }
    ]
  },
  "purpose": "Set the requested regional price matrix"
}                                       // browser_table_fill_text
```
