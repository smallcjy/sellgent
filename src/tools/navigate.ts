import { z } from 'zod';
import type { Tool } from './registry.js';

const NavigateArgsSchema = z.object({ url: z.string().url('Invalid URL format') });
type NavigateArgs = z.infer<typeof NavigateArgsSchema>;

export const navigateTool: Tool<NavigateArgs> = {
  name: 'navigate_to',
  description: 'Navigate to a URL',
  kind: 'read',
  baseRisk: 'low',
  jsonSchema: { type: 'object', properties: { url: { type: 'string', description: 'An HTTP or HTTPS URL' } }, required: ['url'] },
  argsSchema: NavigateArgsSchema,
  async handler(args, deps) {
    const url = new URL(args.url);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error(`Unsupported protocol: ${url.protocol}`);
    const browser = requireBrowser(deps);
    const result = await browser.open(args.url, requireContext(deps));
    if (result.status !== 'executed') throw new Error(result.error ?? 'Navigation outcome unknown');
    return { success: true, url: args.url };
  },
};

function requireBrowser(deps: { browser?: unknown }): import('../platform/browserDriver.js').BrowserDriver {
  if (!deps.browser) throw new Error('Managed browser session is unavailable');
  return deps.browser as import('../platform/browserDriver.js').BrowserDriver;
}
function requireContext(deps: { browserContext?: import('../platform/browserDriver.js').BrowserCommandContext }): import('../platform/browserDriver.js').BrowserCommandContext {
  if (!deps.browserContext) throw new Error('Managed browser command context is unavailable');
  return deps.browserContext;
}
