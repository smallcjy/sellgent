import { z } from 'zod';
import type { Tool } from './registry.js';
import { locateElement } from '../skill/locator.js';
import type { BrowserCommandContext, BrowserDriver } from '../platform/browserDriver.js';

const FillFieldArgsSchema = z.object({
  element_description: z.string().min(1).refine((value) => !/^[#.][\w-]+$|^\[[\w-]+/.test(value) && !value.includes('>>'), { message: 'element_description must be natural language, not selector' }),
  value: z.string().min(1, 'value is required'),
});
type FillFieldArgs = z.infer<typeof FillFieldArgsSchema>;

export const fillFieldTool: Tool<FillFieldArgs> = {
  name: 'fill_field', description: 'Fill a form field with a value', kind: 'write', baseRisk: 'medium',
  jsonSchema: { type: 'object', properties: { element_description: { type: 'string', description: 'Natural language description of the field' }, value: { type: 'string', description: 'Value to fill in the field' } }, required: ['element_description', 'value'] },
  argsSchema: FillFieldArgsSchema,
  async handler(args, deps) {
    if (/^[#.][\w-]+$|^\[[\w-]+/.test(args.element_description) || args.element_description.includes('>>')) {
      return { success: false, error: 'element_description must be natural language, not selector' };
    }
    const { browser, ctx } = managedBrowser(deps);
    const page = await browser.observe(ctx);
    const element = await locateElement(args.element_description, { url_pattern: '*' }, { origin: page.origin ?? page.url, refs: { ...page.refs } });
    if (!element) return { success: false, error: `Element not found: ${args.element_description}` };
    const result = await browser.fill(element.ref, args.value, ctx);
    return result.status === 'executed' ? { success: true, element: args.element_description } : { success: false, error: result.error ?? 'Fill outcome unknown' };
  },
};

function managedBrowser(deps: { browser?: unknown; browserContext?: BrowserCommandContext }): { browser: BrowserDriver; ctx: BrowserCommandContext } {
  if (!deps.browser || !deps.browserContext) throw new Error('Managed browser session is unavailable');
  return { browser: deps.browser as BrowserDriver, ctx: deps.browserContext };
}
