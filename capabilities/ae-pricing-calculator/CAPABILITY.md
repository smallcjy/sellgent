## AliExpress SKU pricing calculator

Use `browser_capability` with capability `ae-pricing-calculator`, operation
`calculate-original-prices`, and the calculator arguments inside `input`
whenever a task needs the product original price for one or more AliExpress
SKUs. Never calculate, estimate, copy, or round these prices yourself.

- Pass every SKU once, using the exact `rowKey` returned by the table scan, its
  product cost in CNY, and its weight in grams.
- Pass the country names shown by the regional-price table. If `countries` is
  omitted, the calculator evaluates all 32 countries in the pricing source.
- Omitted pricing parameters use the current template defaults: reserved
  maximum discount 5, exchange rate 1, commission rate 0.08, and domestic
  shipping 0 CNY.
- Use `baseRetail` directly with the `aliexpress-sku-table` capability's
  `fill-text` matrix mode for the basic SKU retail column.
- Use `regionalRetail` directly with that capability's `fill-text` matrix mode
  for the country columns. Do not rewrite or re-round any returned value.
- Countries without a valid tariff are omitted from the matrix and named in
  `unsupportedCountries`. An unknown country or invalid input returns `ok: false`;
  stop and report it instead of filling partial prices.
