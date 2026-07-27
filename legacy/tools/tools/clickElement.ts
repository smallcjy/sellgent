import { z } from 'zod';
import type { Tool } from './registry.js';
import { locateElement } from '../skill/locator.js';
import type { BrowserSessionManager } from '../browser/browserSessionManager.js';
import { UnknownWriteError } from '../platform/writeOutcome.js';
import type { BrowserCommandPermit } from '../browser/sessionTypes.js';

const ClickElementArgsSchema = z.object({
  element_description: z.string().min(1).refine((value) => !/^[#.][\w-]+$|^\[[\w-]+/.test(value) && !value.includes('>>'), { message: 'element_description must be natural language, not selector' }),
});
type ClickElementArgs = z.infer<typeof ClickElementArgsSchema>;

export const clickElementTool: Tool<ClickElementArgs> = {
  name: 'click_element', description: 'Click an element on the current page', kind: 'write', baseRisk: 'medium',
  jsonSchema: { type: 'object', properties: { element_description: { type: 'string', description: 'Natural language description of the element' } }, required: ['element_description'] },
  argsSchema: ClickElementArgsSchema,
  async handler(args, deps) {
    const session = managedSession(deps);
    const permit = requirePermit(deps);
    const page = await session.observe(permit);
    const location = await locateElement({
      action: 'click',
      description: args.element_description,
      pageHints: { url_pattern: '*' },
      snapshot: { origin: page.origin ?? page.url, refs: { ...page.refs } },
    });
    if (location.status !== 'found') {
      return { success: false, error: location.status === 'ambiguous' ? 'Multiple matching elements were found' : `Element not found: ${args.element_description}` };
    }
    if (deps.execution?.approvedBrowserTarget
      && (deps.execution.approvedBrowserTarget.action !== 'click' || deps.execution.approvedBrowserTarget.fingerprint !== location.element.fingerprint)) {
      return { success: false, error: 'Browser target changed after confirmation' };
    }
    const result = await session.run({ kind: 'click', ref: location.element.ref }, permit);
    if (result.status === 'unknown') throw new UnknownWriteError(result.error ?? 'Click outcome unknown');
    return result.status === 'executed' ? { success: true, element: args.element_description } : { success: false, error: result.error ?? 'Click failed' };
  },
};

function managedSession(deps: { browserSession?: BrowserSessionManager }): BrowserSessionManager {
  if (!deps.browserSession) throw new Error('Managed browser session is unavailable');
  return deps.browserSession;
}
function requirePermit(deps: { browserPermit?: BrowserCommandPermit }): BrowserCommandPermit {
  if (!deps.browserPermit) throw new Error('Managed browser command is unavailable');
  return deps.browserPermit;
}
