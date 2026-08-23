---
id: aliexpress-sku-table
description: Read and fill the virtual SKU table, including regional country selection, on AliExpress CSP product publish pages.
activation:
  urlPatterns:
    - https://csp.aliexpress.com/ait/cn_pop/item_product/product_publish
  probe:
    operation: scan
    assertions:
      - pointer: /supported
        equals: true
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
                      items:
                        type: string
                        description: For a multi-slot column, provide every slot in order using x, ×, *, comma, or spaces, for example 15*5*10.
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
  - name: select-countries
    effect: composite-write
    progress: Select regional pricing countries
    tool:
      name: browser_regional_country_select
      description: Replace the AliExpress regional-pricing country selection as one verified capability Action.
      parameters:
        type: object
        properties:
          countries:
            type: array
            minItems: 1
            uniqueItems: true
            items: { type: string }
          purpose: { type: string }
        required: [countries]
        additionalProperties: false
    runtime:
      kind: windowed-text
      scan: operations/enumerate.page.js
      scroll: operations/enumerate.page.js
      seek: operations/enumerate.page.js
      text: operations/enumerate.page.js
      context:
        token: __SELLGENT_WINDOWED_CONTEXT__
        value: aliexpress-regional-country-selection
      input:
        collection:
          field: countries
          row: regional-pricing
          column: countries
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
use `browser_capability` with capability `aliexpress-sku-table` even when the
current snapshot shows only a few rows or the table looks small.

- To understand the table before reading or writing, invoke operation `scan`
  with input `{}`.
- When the user needs every row in a virtualized table, call
  operation `enumerate` after the scan. It traverses every table window and
  returns the complete row set; do not reconstruct it by manually scrolling
  and taking snapshots.
- For text values in table cells, invoke operation `fill-text`. It handles
  complete virtual-table coverage, one durable manifest Action, confirmation,
  and readback. Do not use snapshot refs or `browser_batch` for any table cell.
- Before filling regional prices, invoke operation `select-countries` with the
  exact final `countries` array. It opens the regional-pricing selector,
  replaces the whole selected set by country name, closes the selector, and
  reads the complete final set back inside one durable manifest Action. Do not
  open the selector or check countries one by one with browser commands.
- When different cells need different values, use `cells` for a sparse change
  or `matrix` for a dense grid. Use the exact `rowKey` and `columnKey`
  returned by the `scan` / `enumerate` operations. You choose semantic cells
  and values; deterministic code locates them.
- A matrix value for a multi-slot column is expanded before approval. For
  example, `package: "15*5*10"` becomes package slots 0, 1, and 2. If the
  value does not contain exactly the declared number of slots, the whole
  manifest is refused before any write.
- If a requested table control is not a supported textbox or textarea, scan it
  and report that it is unsupported. Do not downgrade to `browser_batch`.

For example, to set a text price across the SKU table:

```
{
  "capability": "aliexpress-sku-table",
  "operation": "scan",
  "input": {}
}
{
  "capability": "aliexpress-sku-table",
  "operation": "fill-text",
  "input": {
    "values": { "retail": "100" },
    "purpose": "Set retail price for every SKU"
  }
}
```

For regional prices that differ by SKU and country:

```
{
  "capability": "aliexpress-sku-table",
  "operation": "fill-text",
  "input": {
    "matrix": {
      "columnKeys": ["country:美国", "country:法国"],
      "rows": [
        { "rowKey": "1602A / Model 1", "values": ["1000", "1050"] },
        { "rowKey": "1602A / Model 2", "values": ["1100", "1150"] }
      ]
    },
    "purpose": "Set the requested regional price matrix"
  }
}
```
