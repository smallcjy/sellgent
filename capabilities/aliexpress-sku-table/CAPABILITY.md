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
