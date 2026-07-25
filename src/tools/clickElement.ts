import { z } from 'zod';
import type { Tool } from './registry.js';
import { locateElement } from '../skill/locator.js';
import type { BrowserCommandContext, BrowserDriver } from '../platform/browserDriver.js';

const ClickElementArgsSchema = z.object({
  element_description: z.string().min(1).refine((value) => !/^[#.][\w-]+$|^\[[\w-]+/.test(value) && !value.includes('>>'), { message: 'element_description must be natural language, not selector' }),
});
type ClickElementArgs = z.infer<typeof ClickElementArgsSchema>;

export const clickElementTool: Tool<ClickElementArgs> = {
  name: 'click_element', description: 'Click an element on the current page', kind: 'write', baseRisk: 'medium',
  jsonSchema: { type: 'object', properties: { element_description: { type: 'string', description: 'Natural language description of the element' } }, required: ['element_description'] },
  argsSchema: ClickElementArgsSchema,
  async handler(args, deps) {
    const { browser, ctx } = managedBrowser(deps);
    const page = await browser.observe(ctx);
    const element = await locateElement(args.element_description, { url_pattern: '*' }, { origin: page.origin ?? page.url, refs: { ...page.refs } });
    if (!element) return { success: false, error: `Element not found: ${args.element_description}` };
    const result = await browser.click(element.ref, ctx);
    return result.status === 'executed' ? { success: true, element: args.element_description } : { success: false, error: result.error ?? 'Click outcome unknown' };
  },
};

function managedBrowser(deps: { browser?: unknown; browserContext?: BrowserCommandContext }): { browser: BrowserDriver; ctx: BrowserCommandContext } {
  if (!deps.browser || !deps.browserContext) throw new Error('Managed browser session is unavailable');
  return { browser: deps.browser as BrowserDriver, ctx: deps.browserContext };
}
