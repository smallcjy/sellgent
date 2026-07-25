/**
 * click_element - Click a page element
 *
 * One of the generic web operation tools. Allows agent to click buttons, links, etc.
 */

import { z } from 'zod';
import type { Tool } from './registry.js';
import { locateElement } from '../skill/locator.js';
import { browserExec } from '../platform/browserExec.js';

const ClickElementArgsSchema = z.object({
  element_description: z.string().min(1).refine(
    (val) => !val.match(/^[#.][\w-]+$|^\[[\w-]+/) && !val.includes('>>'),
    { message: 'element_description must be natural language, not selector' }
  ),
});

type ClickElementArgs = z.infer<typeof ClickElementArgsSchema>;

export const clickElementTool: Tool<ClickElementArgs> = {
  name: 'click_element',
  description: 'Click an element on the current page',
  kind: 'write',
  baseRisk: 'medium',
  jsonSchema: {
    type: 'object',
    properties: {
      element_description: {
        type: 'string',
        description: 'Natural language description of the element (e.g., "submit button")',
      },
    },
    required: ['element_description'],
  },
  argsSchema: ClickElementArgsSchema,

  async handler(args, stores) {
    // 1. Validate input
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

    // 3. Locate element
    const element = await locateElement(
      args.element_description,
      { url_pattern: '*' },
      snapshotResult.data
    );

    if (!element) {
      return {
        success: false,
        error: `Element not found: ${args.element_description}`,
      };
    }

    // 4. Execute click
    const result = await browserExec('click', [element.ref]);
    if (!result.success) {
      return {
        success: false,
        error: result.error || 'Click operation failed',
      };
    }

    return {
      success: true,
      element: args.element_description,
    };
  },
};
