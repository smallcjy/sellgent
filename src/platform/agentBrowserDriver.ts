import type { BrowserSnapshot } from './browser.js';
import type {
  BrowserActionResult,
  BrowserCommandContext,
  BrowserDriver,
  BrowserEndpoint,
  PageObservation,
} from './browserDriver.js';
import { browserExec, type BrowserExecOptions } from './browserExec.js';

export interface AgentBrowserDriverOptions {
  commandTimeout?: number;
  execute?: typeof browserExec;
}

/** agent-browser adapter for the managed-session contract only. */
export class AgentBrowserDriver implements BrowserDriver {
  private readonly execute: typeof browserExec;
  private readonly commandTimeout: number;

  constructor(options: AgentBrowserDriverOptions = {}) {
    this.execute = options.execute ?? browserExec;
    this.commandTimeout = options.commandTimeout ?? 30_000;
  }

  async connect(sessionName: string, endpoint: BrowserEndpoint, signal?: AbortSignal): Promise<void> {
    await this.requireSuccess('connect', [String(endpoint.port)], { sessionName, signal });
  }

  async getConnectedEndpoint(sessionName: string, signal?: AbortSignal): Promise<BrowserEndpoint> {
    const result = await this.requireSuccess('get', ['browser'], { sessionName, signal });
    const data = result.data as { port?: unknown; browserPath?: unknown; wsPath?: unknown } | undefined;
    const port = typeof data?.port === 'number' ? data.port : undefined;
    const browserPath = typeof data?.browserPath === 'string'
      ? data.browserPath
      : typeof data?.wsPath === 'string' ? data.wsPath : undefined;
    if (port === undefined || browserPath === undefined) throw new Error('Browser endpoint identity was unavailable');
    return { port, browserPath };
  }

  async observe(ctx: BrowserCommandContext): Promise<PageObservation> {
    const result = await this.requireSuccess('snapshot', [], ctx);
    const snapshot = result.data as BrowserSnapshot | undefined;
    if (!snapshot || typeof snapshot.origin !== 'string' || !snapshot.refs) throw new Error('Browser observation was incomplete');
    return { complete: true, url: snapshot.origin, origin: snapshot.origin, refs: snapshot.refs };
  }

  async open(url: string, ctx: BrowserCommandContext): Promise<BrowserActionResult> {
    return this.action('open', [url], ctx);
  }

  async click(ref: string, ctx: BrowserCommandContext): Promise<BrowserActionResult> {
    return this.action('click', [ref], ctx);
  }

  async fill(ref: string, value: string, ctx: BrowserCommandContext): Promise<BrowserActionResult> {
    return this.action('fill', [ref, value], ctx);
  }

  async disconnect(ctx: BrowserCommandContext): Promise<void> {
    await this.requireSuccess('close', [], ctx);
  }

  private async action(command: 'open' | 'click' | 'fill', args: string[], ctx: BrowserCommandContext): Promise<BrowserActionResult> {
    try {
      const result = await this.execute(command, args, this.execOptions(ctx));
      return result.success ? { status: 'executed' } : { status: 'failed', error: result.error ?? 'Browser action failed' };
    } catch (error) {
      return { status: 'unknown', error: error instanceof Error ? error.message : 'Browser action outcome unknown' };
    }
  }

  private async requireSuccess(command: 'connect' | 'snapshot' | 'get' | 'close', args: string[], ctx: BrowserCommandContext): Promise<{ data?: unknown }> {
    const result = await this.execute(command, args, this.execOptions(ctx));
    if (!result.success) throw new Error(result.error ?? `Browser ${command} failed`);
    return result;
  }

  private execOptions(ctx: BrowserCommandContext): BrowserExecOptions {
    return { sessionName: ctx.sessionName, signal: ctx.signal, timeout: this.commandTimeout };
  }
}
