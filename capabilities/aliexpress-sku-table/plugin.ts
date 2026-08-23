import type { ChannelOutcome } from '../../src/harness/channel/channel.js';
import type {
  PageCapabilityPluginSource,
  PageCapabilityRuntimePort,
  PreparedCapabilityWrite,
} from '../../src/harness/capability/sdk/types.js';
import {
  isWindowedTextPlan,
  WindowedTextExecutor,
  windowedTextPlanState,
  type WindowedTextPlan,
  type WindowedTextRuntime,
} from './windowedText.js';

const operations = [
  {
    name: 'scan',
    effect: 'read',
    progress: 'Scan the editable table',
    tool: {
      name: 'browser_table_scan',
      description: 'Read the supported editable table without writing it.',
      parameters: { type: 'object', additionalProperties: false },
    },
  },
  {
    name: 'enumerate',
    effect: 'read',
    progress: 'Enumerate every table window',
    tool: {
      name: 'browser_table_enumerate',
      description: 'Enumerate every row of the supported virtual editable table without writing it.',
      parameters: { type: 'object', additionalProperties: false },
    },
  },
  {
    name: 'fill-text',
    effect: 'composite-write',
    progress: 'Fill text fields across the table',
    tool: {
      name: 'browser_table_fill_text',
      description: 'Fill supported text fields across every row of the current virtual table after confirmation and readback.',
      parameters: {
        type: 'object',
        properties: {
          values: {
            type: 'object',
            properties: {
              retail: { type: 'string' },
              declared: { type: 'string' },
              stock: { type: 'string' },
              weight: { type: 'string' },
              package: {
                type: 'array',
                items: { type: 'string' },
                minItems: 1,
                maxItems: 3,
              },
            },
            additionalProperties: false,
          },
          cells: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              properties: {
                rowKey: { type: 'string' },
                columnKey: { type: 'string' },
                slot: { type: 'integer', minimum: 0 },
                value: { type: 'string' },
              },
              required: ['rowKey', 'columnKey', 'value'],
              additionalProperties: false,
            },
          },
          matrix: {
            type: 'object',
            properties: {
              columnKeys: {
                type: 'array',
                minItems: 1,
                uniqueItems: true,
                items: { type: 'string' },
              },
              rows: {
                type: 'array',
                minItems: 1,
                items: {
                  type: 'object',
                  properties: {
                    rowKey: { type: 'string' },
                    values: { type: 'array', minItems: 1, items: { type: 'string' } },
                  },
                  required: ['rowKey', 'values'],
                  additionalProperties: false,
                },
              },
            },
            required: ['columnKeys', 'rows'],
            additionalProperties: false,
          },
          skipColumns: { type: 'array', items: { type: 'string' } },
          purpose: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    name: 'select-countries',
    effect: 'composite-write',
    progress: 'Select regional pricing countries',
    tool: {
      name: 'browser_regional_country_select',
      description: 'Replace the AliExpress regional-pricing country selection as one verified capability Action.',
      parameters: {
        type: 'object',
        properties: {
          countries: {
            type: 'array',
            minItems: 1,
            uniqueItems: true,
            items: { type: 'string' },
          },
          purpose: { type: 'string' },
        },
        required: ['countries'],
        additionalProperties: false,
      },
    },
  },
] as const;

const tableRuntime: WindowedTextRuntime = {
  kind: 'windowed-text',
  scan: 'operations/scan.page.js',
  scroll: 'operations/scroll.page.js',
  seek: 'operations/seek.page.js',
  text: 'operations/text.page.js',
  uniform: {
    retail: { column: 'retail', slots: 1 },
    declared: { column: 'declared', slots: 1 },
    stock: { column: 'stock', slots: 1 },
    weight: { column: 'weight', slots: 1 },
    package: { column: 'package', slots: 3 },
  },
};

const countryRuntime: WindowedTextRuntime = {
  kind: 'windowed-text',
  scan: 'operations/enumerate.page.js',
  scroll: 'operations/enumerate.page.js',
  seek: 'operations/enumerate.page.js',
  text: 'operations/enumerate.page.js',
  uniform: {},
  collection: { field: 'countries', row: 'regional-pricing', column: 'countries' },
  context: {
    token: '__SELLGENT_WINDOWED_CONTEXT__',
    value: 'aliexpress-regional-country-selection',
  },
};

export const aliexpressSkuTablePlugin = {
  directory: 'aliexpress-sku-table',
  implementationRevision: '1',
  promptPath: 'CAPABILITY.md',
  programPaths: [
    'operations/scan.page.js',
    'operations/enumerate.page.js',
    'operations/scroll.page.js',
    'operations/seek.page.js',
    'operations/text.page.js',
  ],
  definition: {
    kind: 'page',
    id: 'aliexpress-sku-table',
    description: 'Read and fill the virtual SKU table, including regional country selection, on AliExpress CSP product publish pages.',
    activation: {
      urlPatterns: ['https://csp.aliexpress.com/ait/cn_pop/item_product/product_publish*'],
      probeOperation: 'scan',
      assertions: [{ pointer: '/supported', equals: true }],
    },
    operations,
    verifications: [{
      operation: 'enumerate',
      assertions: [
        { pointer: '/ok', equals: true },
        { pointer: '/enumeratedRows', equalsPointer: '/totalRows' },
      ],
      facts: {
        totalRows: '/totalRows',
        enumeratedRows: '/enumeratedRows',
        virtual: '/virtual',
      },
    }],
  },
  create(resources, identity) {
    const pageIdentity = { id: identity.id, version: identity.version };
    return {
      async executeRead(port, operation, _input, signal) {
        const path = operation.name === 'scan'
          ? 'operations/scan.page.js'
          : operation.name === 'enumerate'
            ? 'operations/enumerate.page.js'
            : undefined;
        return path
          ? runPageProgram(port, resources.program(path), signal)
          : { kind: 'refused', message: 'This page capability operation is not a runnable read.' };
      },
      async prepareWrite(port, operation, input, signal) {
        const runtime = operation.name === 'fill-text'
          ? tableRuntime
          : operation.name === 'select-countries'
            ? countryRuntime
            : undefined;
        if (!runtime) {
          return { ok: false, message: 'This page capability operation is not a supported composite write.' };
        }
        const prepared = await new WindowedTextExecutor(port, resources).prepare(
          pageIdentity,
          operation.name,
          runtime,
          input,
          signal,
        );
        return prepared.ok
          ? { ok: true, plan: toPreparedWrite(prepared.plan) }
          : prepared;
      },
      async applyWrite(port, prepared, credential, signal) {
        if (!isWindowedTextPlan(prepared.opaquePlan)) {
          return { kind: 'refused', message: 'Invalid composite write manifest.' };
        }
        return new WindowedTextExecutor(port, resources).apply(
          prepared.opaquePlan,
          credential,
          signal,
        );
      },
    };
  },
} satisfies PageCapabilityPluginSource;

function toPreparedWrite(plan: WindowedTextPlan): PreparedCapabilityWrite {
  return {
    binding: plan.binding,
    pageDigest: plan.url,
    targets: plan.targets.map((target) => {
      const fieldLabel = target.slot === 0
        ? target.column
        : `${target.column}[${target.slot + 1}]`;
      return {
        id: target.id,
        verb: 'fill',
        args: ['fill', target.column, target.after],
        label: `${target.row} / ${fieldLabel}`,
        ...(target.exact ? {} : { groupLabel: fieldLabel }),
        before: target.before,
        after: target.after,
      };
    }),
    notes: [
      plan.intentionalSkips.length
        ? `Leaving these columns untouched without clicking: ${plan.intentionalSkips.join(', ')}.`
        : '',
      plan.skips.length
        ? `${plan.skips.length} requested non-text, readonly, or ambiguous cells will also be skipped without clicking.`
        : '',
    ].filter(Boolean),
    expectedBefore: windowedTextPlanState(plan, 'before'),
    expectedAfter: windowedTextPlanState(plan, 'after'),
    columnVerified: true,
    emptyMessage: plan.skips.length
      ? `No writable targets were found. ${plan.skips.length} requested targets were skipped without clicking.`
      : 'No writable targets were found.',
    opaquePlan: plan,
  };
}

async function runPageProgram(
  port: PageCapabilityRuntimePort,
  program: string,
  signal?: AbortSignal,
): Promise<ChannelOutcome> {
  return {
    kind: 'ran',
    verbClass: 'read',
    result: await port.runFixedProgram(program, signal),
  };
}
