---
id: ae-pricing-calculator
description: Deterministically calculate AliExpress SKU base and regional original-price matrices for the worry-free standard shipping channel.
activation:
  urlPatterns:
    - https://csp.aliexpress.com/*
  probe:
    operation: probe
    assertions:
      - pointer: /ok
        equals: true
      - pointer: /kind
        equals: ae-pricing-calculator
operations:
  - name: probe
    effect: read
    progress: Check the pricing calculator
    tool:
      name: browser_pricing_probe
      description: Check whether the deterministic AliExpress pricing calculator is available.
      parameters:
        type: object
        additionalProperties: false
    runtime:
      kind: page-program
      program: operations/probe.page.js
  - name: calculate-original-prices
    effect: read
    progress: Calculate the SKU price matrices
    tool:
      name: browser_calculate_sku_prices
      description: Deterministically calculate base and per-country original-price matrices from SKU costs and weights. Use this instead of doing pricing arithmetic yourself.
      parameters:
        type: object
        properties:
          skus:
            type: array
            minItems: 1
            maxItems: 200
            items:
              type: object
              properties:
                rowKey: { type: string }
                product_cost_cny: { type: number }
                product_weight_g: { type: number }
              required: [rowKey, product_cost_cny, product_weight_g]
              additionalProperties: false
          countries:
            type: array
            minItems: 1
            uniqueItems: true
            items: { type: string }
          reserved_max_discount: { type: number }
          exchange_rate: { type: number }
          commission_rate: { type: number }
          domestic_shipping_cny: { type: number }
        required: [skus]
        additionalProperties: false
    runtime:
      kind: page-program
      program: operations/calculate.page.js
      inputToken: __SELLGENT_INPUT__
verification:
  - operation: calculate-original-prices
    assertions:
      - pointer: /ok
        equals: true
    facts:
      skuCount: /summary/skuCount
      requestedCountries: /summary/requestedCountries
      supportedCountries: /summary/supportedCountries
      unsupportedCountries: /summary/unsupportedCountries
---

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
