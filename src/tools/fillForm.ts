import { z } from 'zod';
import type { Tool } from './registry.js';

const fillFormArgsSchema = z.object({
  fields: z.array(z.object({ element_description: z.string().min(1), value: z.string().min(1) })).min(1),
});
type FillFormArgs = z.infer<typeof fillFormArgsSchema>;

/**
 * Legacy bulk filling depended on removed semantic lookup methods. Use one
 * fill_field call per field so every write reaches the shared gate.
 */
export const fillFormTool: Tool<FillFormArgs> = {
  name: 'fill_form', kind: 'write', description: 'Fill a group of form fields',
  jsonSchema: { type: 'object', properties: { fields: { type: 'array' } }, required: ['fields'] },
  argsSchema: fillFormArgsSchema,
  async handler() {
    throw new Error('fill_form is not available; use fill_field for each field');
  },
};
