/**
 * fill_field - Fill a form field with a value
 *
 * One of the generic web operation tools. Allows agent to input data into form fields.
 */

import { z } from 'zod';
import type { Tool } from './registry.js';
import { locateElement } from '../skill/locator.js';
import { browserExec } from '../platform/browserExec.js';

const FillFieldArgsSchema = z.object({
  element_description: z.string().min(1).refine(
    (val) => !val.match(/^[#.][\w-]+$|^\[[\w-]+/) && !val.includes('>>'),
    { message: 'element_description must be natural language, not selector' }
  ),
  value: z.string().min(1, 'value is required'),
});

type FillFieldArgs = z.infer<typeof FillFieldArgsSchema>;

export const fillFieldTool: Tool<FillFieldArgs> = {
  name: 'fill_field',
  description: 'Fill a form field with a value',
  kind: 'write',
  baseRisk: 'medium',
  jsonSchema: {
    type: 'object',
    properties: {
      element_description: {
        type: 'string',
        description: 'Natural language description of the field (e.g., "price input box")',
      },
      value: {
        type: 'string',
        description: 'The value to fill in the field',
      },
    },
    required: ['element_description', 'value'],
  },
  argsSchema: FillFieldArgsSchema,

  async handler(args, stores) {
    // 1. Validate input (deterministic code, acceptance #8)
    if (args.element_description.startsWith('#') || args.element_description.startsWith('.')) {
      return {
        success: false,
        error: 'element_description must be natural language, not selector',
      };
    }

    // 2. Capture page snapshot
    const snapshotResult = await browserExec('snapshot', []);
    if (!snapshotResult.success || !snapshotResult.data) {
      throw new Error('Failed to capture page snapshot');
    }

    // 3. Locate element (using locateElement, acceptance #5)
    const element = await locateElement(
      args.element_description,
      { url_pattern: '*' }, // fill_field doesn't depend on Skill hints
      snapshotResult.data
    );

    if (!element) {
      return {
        success: false,
        error: `Element not found: ${args.element_description}`,
      };
    }

    // 4. Execute fill (reuse v0.6.0 browserExec, invariant 3)
    const result = await browserExec('fill', [element.ref, args.value]);
    if (!result.success) {
      return {
        success: false,
        error: result.error || 'Fill operation failed',
      };
    }

    return {
      success: true,
      element: args.element_description,
    };
  },
};
