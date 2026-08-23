import type {
  DomainCapabilityPluginSource,
  JsonObject,
  JsonValue,
} from '../../src/harness/capability/sdk/types.js';

type Tariff = readonly [chinese: string, english: string, shipping: number | null, registration: number | null];
type Rational = { n: bigint; d: bigint };

const tariffs: readonly Tariff[] = [
  ['俄罗斯', 'Russian Federation', 83, 20],
  ['美国', 'United States', 86, 18],
  ['加拿大', 'Canada', 109, 27.2],
  ['西班牙', 'Spain', 62, 18],
  ['法国', 'France', 76, 16],
  ['英国', 'United Kingdom', 55, 16],
  ['荷兰', 'Netherlands', 55, 26],
  ['以色列', 'Israel', 99, 19.5],
  ['巴西', 'Brazil', 80, 28],
  ['智利', 'Chile', 130, 20],
  ['澳大利亚', 'Australia', 89.66, 18],
  ['乌克兰', 'Ukraine', 98, 7],
  ['白俄罗斯', 'Belarus', 136, 21],
  ['日本', 'Japan', 60.5, 20.8],
  ['泰国', 'Thailand', 50.9, 16.5],
  ['新加坡', 'Singapore', 70.7, 7.7],
  ['韩国', 'South Korea', 27, 15.5],
  ['印度尼西亚', 'Indonesia', 54.6, 16.8],
  ['马来西亚', 'Malaysia', 52, 16.5],
  ['菲律宾', 'Philippines', null, null],
  ['越南', 'Vietnam', 62.6, 17.6],
  ['意大利', 'Italy', 51.5, 23],
  ['德国', 'Germany', 58, 18],
  ['沙特阿拉伯', 'Saudi Arabia', 109.6, 18],
  ['阿联酋', 'United Arab Emirates', null, null],
  ['波兰', 'Poland', 59, 12.5],
  ['土耳其', 'Turkey', 100, 20],
  ['葡萄牙', 'Portugal', 68, 20],
  ['比利时', 'Belgium', 57.5, 23],
  ['哥伦比亚', 'Colombia', 135.7, 18.14],
  ['墨西哥', 'Mexico', 105.65, 20.35],
  ['摩洛哥', 'Morocco', 140.9, 17],
];

const byCountry = new Map(tariffs.map((tariff) => [tariff[0], tariff]));

export const aePricingCalculatorPlugin = {
  directory: 'ae-pricing-calculator',
  implementationRevision: '1',
  promptPath: 'CAPABILITY.md',
  definition: {
    kind: 'domain',
    id: 'ae-pricing-calculator',
    description: 'Deterministically calculate AliExpress SKU base and regional original-price matrices for the worry-free standard shipping channel.',
    operations: [{
      name: 'calculate-original-prices',
      effect: 'read',
      progress: 'Calculate the SKU price matrices',
      tool: {
        name: 'browser_calculate_sku_prices',
        description: 'Deterministically calculate base and per-country original-price matrices from SKU costs and weights. Use this instead of doing pricing arithmetic yourself.',
        parameters: {
          type: 'object',
          properties: {
            skus: {
              type: 'array',
              minItems: 1,
              maxItems: 200,
              items: {
                type: 'object',
                properties: {
                  rowKey: { type: 'string' },
                  product_cost_cny: { type: 'number' },
                  product_weight_g: { type: 'number' },
                },
                required: ['rowKey', 'product_cost_cny', 'product_weight_g'],
                additionalProperties: false,
              },
            },
            countries: {
              type: 'array',
              minItems: 1,
              uniqueItems: true,
              items: { type: 'string' },
            },
            reserved_max_discount: { type: 'number' },
            exchange_rate: { type: 'number' },
            commission_rate: { type: 'number' },
            domestic_shipping_cny: { type: 'number' },
          },
          required: ['skus'],
          additionalProperties: false,
        },
      },
    }],
    verifications: [{
      operation: 'calculate-original-prices',
      assertions: [{ pointer: '/ok', equals: true }],
      facts: {
        skuCount: '/summary/skuCount',
        requestedCountries: '/summary/requestedCountries',
        supportedCountries: '/summary/supportedCountries',
        unsupportedCountries: '/summary/unsupportedCountries',
      },
    }],
  },
  create() {
    return {
      async executeRead(_operation, input) {
        const result = calculateOriginalPrices(input);
        return {
          kind: 'ran',
          verbClass: 'read',
          result: { exitCode: result.ok ? 0 : 1, stdout: JSON.stringify(result), stderr: '' },
        };
      },
    };
  },
} satisfies DomainCapabilityPluginSource;

function calculateOriginalPrices(input: JsonValue): JsonObject {
  try {
    if (!isObject(input)) return failure('Pricing input must be an object.');
    if (!Array.isArray(input.skus) || input.skus.length === 0) {
      return failure('At least one SKU is required.');
    }
    if (input.skus.length > 200) return failure('At most 200 SKUs can be priced at once.');

    const reservedDiscount = decimal(input.reserved_max_discount ?? 5, 'reserved_max_discount');
    const exchangeRate = decimal(input.exchange_rate ?? 1, 'exchange_rate');
    const commissionRate = decimal(input.commission_rate ?? 0.08, 'commission_rate');
    const domesticShipping = decimal(input.domestic_shipping_cny ?? 0, 'domestic_shipping_cny');
    const one = decimal(1, 'one');
    const ten = decimal(10, 'ten');
    const thousand = decimal(1000, 'thousand');
    if (reservedDiscount.n <= 0n || reservedDiscount.n > reservedDiscount.d * 10n) {
      return failure('reserved_max_discount must be greater than zero and no more than ten.');
    }
    if (exchangeRate.n <= 0n) return failure('exchange_rate must be greater than zero.');
    if (commissionRate.n < 0n || commissionRate.n >= commissionRate.d) {
      return failure('commission_rate must be at least zero and less than one.');
    }
    if (domesticShipping.n < 0n) return failure('domestic_shipping_cny cannot be negative.');
    const afterCommission = subtract(one, commissionRate);

    const requestedCountries = input.countries === undefined
      ? tariffs.map((tariff) => tariff[0])
      : input.countries;
    if (!Array.isArray(requestedCountries) || requestedCountries.length === 0) {
      return failure('countries must contain at least one country when supplied.');
    }
    if (requestedCountries.some((country) => typeof country !== 'string' || !country.trim())) {
      return failure('Every country must be a non-empty string.');
    }
    const countries = requestedCountries as string[];
    if (new Set(countries).size !== countries.length) {
      return failure('countries must not contain duplicates.');
    }
    const unknownCountries = countries.filter((country) => !byCountry.has(country));
    if (unknownCountries.length > 0) {
      return failure(`Unknown pricing countries: ${unknownCountries.join(', ')}.`);
    }
    const unsupportedCountries = countries.filter((country) => byCountry.get(country)?.[2] === null);
    const supportedCountries = countries.filter((country) => byCountry.get(country)?.[2] !== null);
    if (supportedCountries.length === 0) {
      return failure('None of the requested countries has a valid tariff.');
    }

    const seenRows = new Set<string>();
    const skus = input.skus.map((value, index) => {
      if (!isObject(value)) throw new Error(`skus[${index}] must be an object.`);
      if (typeof value.rowKey !== 'string' || !value.rowKey.trim()) {
        throw new Error(`skus[${index}].rowKey must be a non-empty string.`);
      }
      if (seenRows.has(value.rowKey)) throw new Error(`Duplicate SKU rowKey: ${value.rowKey}.`);
      seenRows.add(value.rowKey);
      const cost = decimal(value.product_cost_cny, `skus[${index}].product_cost_cny`);
      const weight = decimal(value.product_weight_g, `skus[${index}].product_weight_g`);
      if (cost.n < 0n) throw new Error(`skus[${index}].product_cost_cny cannot be negative.`);
      if (weight.n < 0n) throw new Error(`skus[${index}].product_weight_g cannot be negative.`);
      return { rowKey: value.rowKey, cost, weight };
    });

    const originalPrice = (sku: { cost: Rational; weight: Rational }, country: string): bigint => {
      const tariff = byCountry.get(country);
      if (!tariff || tariff[2] === null || tariff[3] === null) {
        throw new Error(`Country ${country} does not have a valid tariff.`);
      }
      const shippingRate = decimal(tariff[2], `${country} shipping rate`);
      const registrationFee = decimal(tariff[3], `${country} registration fee`);
      const rawShipping = add(divide(multiply(shippingRate, sku.weight), thousand), registrationFee);
      const totalCny = add(add(rawShipping, sku.cost), domesticShipping);
      const costTargetCents = roundCents(divide(divide(totalCny, exchangeRate), afterCommission));
      return roundCents(multiply(divide(fromCents(costTargetCents), reservedDiscount), ten));
    };

    return {
      ok: true,
      channel: '无忧标准渠道',
      parameters: {
        reserved_max_discount: input.reserved_max_discount ?? 5,
        exchange_rate: input.exchange_rate ?? 1,
        commission_rate: input.commission_rate ?? 0.08,
        domestic_shipping_cny: input.domestic_shipping_cny ?? 0,
      },
      summary: {
        skuCount: skus.length,
        requestedCountries: countries.length,
        supportedCountries: supportedCountries.length,
        unsupportedCountries: unsupportedCountries.length,
      },
      unsupportedCountries,
      baseRetail: {
        columnKeys: ['retail'],
        rows: skus.map((sku) => ({
          rowKey: sku.rowKey,
          values: [formatCents(originalPrice(sku, '俄罗斯'))],
        })),
      },
      regionalRetail: {
        columnKeys: supportedCountries.map((country) => `country:${country}`),
        rows: skus.map((sku) => ({
          rowKey: sku.rowKey,
          values: supportedCountries.map((country) => formatCents(originalPrice(sku, country))),
        })),
      },
    };
  } catch (error) {
    return failure(error instanceof Error ? error.message : String(error));
  }
}

function failure(reason: string): JsonObject {
  return { ok: false, reason };
}

function isObject(value: JsonValue): value is { readonly [key: string]: JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function power10(places: number): bigint {
  return 10n ** BigInt(places);
}

function decimal(raw: JsonValue | undefined, field: string): Rational {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new Error(`${field} must be a finite number.`);
  }
  const match = /^(-?)(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(String(raw));
  if (!match) throw new Error(`${field} is not a supported decimal.`);
  const fraction = match[3] || '';
  const exponent = Number(match[4] || 0);
  let numerator = BigInt(`${match[2]}${fraction}`);
  let denominator = power10(fraction.length);
  if (exponent > 0) numerator *= power10(exponent);
  if (exponent < 0) denominator *= power10(-exponent);
  return { n: match[1] === '-' ? -numerator : numerator, d: denominator };
}

function add(left: Rational, right: Rational): Rational {
  return { n: left.n * right.d + right.n * left.d, d: left.d * right.d };
}

function subtract(left: Rational, right: Rational): Rational {
  return { n: left.n * right.d - right.n * left.d, d: left.d * right.d };
}

function multiply(left: Rational, right: Rational): Rational {
  return { n: left.n * right.n, d: left.d * right.d };
}

function divide(left: Rational, right: Rational): Rational {
  if (right.n === 0n) throw new Error('A pricing divisor cannot be zero.');
  const negative = right.n < 0n;
  return {
    n: negative ? -left.n * right.d : left.n * right.d,
    d: negative ? -right.n * left.d : right.n * left.d,
  };
}

function roundCents(value: Rational): bigint {
  const scaled = value.n * 100n;
  const negative = scaled < 0n;
  const absolute = negative ? -scaled : scaled;
  let cents = absolute / value.d;
  if ((absolute % value.d) * 2n >= value.d) cents += 1n;
  return negative ? -cents : cents;
}

function fromCents(cents: bigint): Rational {
  return { n: cents, d: 100n };
}

function formatCents(cents: bigint): string {
  const negative = cents < 0n;
  const absolute = negative ? -cents : cents;
  return `${negative ? '-' : ''}${absolute / 100n}.${String(absolute % 100n).padStart(2, '0')}`;
}
