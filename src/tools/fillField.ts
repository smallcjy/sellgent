import { z } from 'zod';
import type { Tool } from './registry.js';
import { locateElement } from '../skill/locator.js';
import type { BrowserSessionManager } from '../browser/browserSessionManager.js';
import { UnknownWriteError } from '../platform/writeOutcome.js';
import type { BrowserCommandPermit } from '../browser/sessionTypes.js';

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
    const session = managedSession(deps);
    const permit = requirePermit(deps);
    const page = await session.observe(permit);
    const location = await locateElement({
      action: 'fill',
      description: args.element_description,
      pageHints: { url_pattern: '*' },
      snapshot: { origin: page.origin ?? page.url, refs: { ...page.refs } },
    });
    if (location.status !== 'found') {
      return { success: false, error: location.status === 'ambiguous' ? 'Multiple matching fields were found' : `Element not found: ${args.element_description}` };
    }
    if (deps.execution?.approvedBrowserTarget
      && (deps.execution.approvedBrowserTarget.action !== 'fill' || deps.execution.approvedBrowserTarget.fingerprint !== location.element.fingerprint)) {
      return { success: false, error: 'Browser target changed after confirmation' };
    }
    const result = await session.run({ kind: 'fill', ref: location.element.ref, value: args.value }, permit);
    if (result.status === 'unknown') throw new UnknownWriteError(result.error ?? 'Fill outcome unknown');
    return result.status === 'executed' ? { success: true, element: args.element_description } : { success: false, error: result.error ?? 'Fill failed' };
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
