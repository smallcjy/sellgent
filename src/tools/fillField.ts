import { z } from 'zod';
import type { Tool } from './registry.js';
import { locateElement } from '../skill/locator.js';
import type { BrowserSessionManager } from '../browser/browserSessionManager.js';
import { UnknownWriteError } from '../platform/writeOutcome.js';
import type { BrowserCommandPermit } from '../browser/sessionTypes.js';
import type { RuntimeInputRef } from '../authoring/ephemeralRuntimeInputChannel.js';

const FillFieldArgsSchema = z.object({
  element_description: z.string().min(1).refine((value) => !/^[#.][\w-]+$|^\[[\w-]+/.test(value) && !value.includes('>>'), { message: 'element_description must be natural language, not selector' }),
  value: z.string().min(1, 'value is required').optional(),
  runtime_input: z.object({ kind: z.literal('ephemeral_runtime_input'), opaqueId: z.string().uuid(), specName: z.string().min(1) }).strict().optional(),
  runtime_input_name: z.string().min(1).optional(),
}).refine(value => Number(value.value !== undefined) + Number(value.runtime_input !== undefined) + Number(value.runtime_input_name !== undefined) === 1, { message: 'Provide exactly one fill value source' });
type FillFieldArgs = z.infer<typeof FillFieldArgsSchema>;

export const fillFieldTool: Tool<FillFieldArgs> = {
  name: 'fill_field', description: 'Fill a form field with a value', kind: 'write', baseRisk: 'medium',
  jsonSchema: { type: 'object', properties: {
    element_description: { type: 'string', description: 'Natural language description of the field' },
    value: { type: 'string', description: 'Direct value only when no runtime input was declared.' },
    runtime_input: { type: 'object', description: 'Opaque one-shot runtime-input reference supplied by the runtime, never a user value.' },
  }, required: ['element_description'] },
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
    const value = resolveValue(args, deps);
    try {
      const result = await session.run({ kind: 'fill', ref: location.element.ref, value }, permit);
      if (result.status === 'unknown') throw new UnknownWriteError(result.error ?? 'Fill outcome unknown');
      return result.status === 'executed' ? { success: true, element: args.element_description } : { success: false, error: result.error ?? 'Fill failed' };
    } finally {
      if (args.runtime_input) deps.runtimeInputChannel?.dispose(args.runtime_input);
    }
  },
};

function resolveValue(args: FillFieldArgs, deps: { runtimeInputChannel?: { consumeOnce(ref: RuntimeInputRef, actionId: string): string }; execution?: { runId: string; actionId?: string } }): string {
  if (args.value !== undefined) return args.value;
  if (!args.runtime_input || !deps.runtimeInputChannel) throw new Error('Runtime input is unavailable');
  return deps.runtimeInputChannel.consumeOnce(args.runtime_input, deps.execution?.actionId ?? 'unbound-action');
}

function managedSession(deps: { browserSession?: BrowserSessionManager }): BrowserSessionManager {
  if (!deps.browserSession) throw new Error('Managed browser session is unavailable');
  return deps.browserSession;
}
function requirePermit(deps: { browserPermit?: BrowserCommandPermit }): BrowserCommandPermit {
  if (!deps.browserPermit) throw new Error('Managed browser command is unavailable');
  return deps.browserPermit;
}
