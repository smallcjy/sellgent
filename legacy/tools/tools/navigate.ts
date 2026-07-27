import { z } from 'zod';
import type { Tool } from './registry.js';
import type { BrowserSessionManager } from '../browser/browserSessionManager.js';
import type { BrowserCommandPermit } from '../browser/sessionTypes.js';

const NavigateArgsSchema = z.object({ url: z.string().url('Invalid URL format') });
type NavigateArgs = z.infer<typeof NavigateArgsSchema>;

export const navigateTool: Tool<NavigateArgs> = {
  name: 'navigate_to',
  description: 'Navigate to a URL',
  kind: 'page_write',
  baseRisk: 'low',
  jsonSchema: { type: 'object', properties: { url: { type: 'string', description: 'An HTTP or HTTPS URL' } }, required: ['url'] },
  argsSchema: NavigateArgsSchema,
  async handler(args, deps) {
    const url = new URL(args.url);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error(`Unsupported protocol: ${url.protocol}`);
    const session = requireSession(deps);
    const result = await session.run({ kind: 'open', url: args.url }, requirePermit(deps));
    if (result.status !== 'executed') throw new Error(result.error ?? 'Navigation outcome unknown');
    return { success: true, url: args.url };
  },
};

function requireSession(deps: { browserSession?: BrowserSessionManager }): BrowserSessionManager {
  if (!deps.browserSession) throw new Error('Managed browser session is unavailable');
  return deps.browserSession;
}
function requirePermit(deps: { browserPermit?: BrowserCommandPermit }): BrowserCommandPermit {
  if (!deps.browserPermit) throw new Error('Managed browser command is unavailable');
  return deps.browserPermit;
}
