/**
 * navigate_to - Navigate to a specified URL
 *
 * One of the generic web operation tools. Allows agent to open any web page.
 */

import { z } from 'zod';
import type { Tool } from './registry.js';
import { browserExec } from '../platform/browserExec.js';

const NavigateArgsSchema = z.object({
  url: z.string().url('Invalid URL format'),
});

type NavigateArgs = z.infer<typeof NavigateArgsSchema>;

export const navigateTool: Tool<NavigateArgs> = {
  name: 'navigate_to',
  description: 'Navigate to a URL',
  kind: 'read',
  baseRisk: 'low',
  jsonSchema: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description: 'The URL to navigate to (must be valid http/https URL)',
      },
    },
    required: ['url'],
  },
  argsSchema: NavigateArgsSchema,

  async handler(args, stores) {
    // URL protocol validation
    const parsedUrl = new URL(args.url);
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      throw new Error(`Unsupported protocol: ${parsedUrl.protocol}`);
    }

    // Execute navigation
    const result = await browserExec('navigate', [args.url]);
    if (!result.success) {
      throw new Error(`Navigation failed: ${result.error || 'unknown error'}`);
    }

    return { success: true, url: args.url };
  },
};
