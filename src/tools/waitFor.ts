import { z } from 'zod';
import type { Tool } from './registry.js';

const waitForArgsSchema = z.object({ seconds: z.number().min(0).max(60) });
type WaitForArgs = z.infer<typeof waitForArgsSchema>;

/** The legacy element-query wait tool was removed with raw driver methods. */
export const waitForTool: Tool<WaitForArgs> = {
  name: 'wait_for',
  kind: 'read',
  description: 'Wait for a fixed duration',
  jsonSchema: { type: 'object', properties: { seconds: { type: 'number', minimum: 0, maximum: 60 } }, required: ['seconds'] },
  argsSchema: waitForArgsSchema,
  async handler(args) {
    await new Promise((resolve) => setTimeout(resolve, args.seconds * 1000));
    return { success: true, message: `Waited for ${args.seconds} seconds` };
  },
};
