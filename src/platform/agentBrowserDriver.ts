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
    const snapshotResult = await this.requireSuccess('snapshot', [], ctx);
    const snapshot = snapshotResult.data as BrowserSnapshot | undefined;
    if (!snapshot || !snapshot.refs) throw new Error('Browser observation was incomplete');

    // These are managed, read-only agent-browser commands. Do not use eval to recover page state.
    const [tab, url, title] = await Promise.all([
      this.optionalData('tab', [], ctx),
      this.optionalData('get', ['url'], ctx),
      this.optionalData('get', ['title'], ctx),
    ]);
    const identity = pageIdentity(snapshot, tab, url, title);
    if (!identity.url) throw new Error('Browser observation was missing the current URL');

    return {
      complete: true,
      url: identity.url,
      origin: originOf(identity.url),
      title: identity.title,
      refs: snapshot.refs,
      text: safeSemantics(snapshot),
    };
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

  private async optionalData(command: 'tab' | 'get', args: string[], ctx: BrowserCommandContext): Promise<unknown> {
    try {
      const result = await this.execute(command, args, this.execOptions(ctx));
      return result.success ? result.data : undefined;
    } catch {
      return undefined;
    }
  }

  private execOptions(ctx: BrowserCommandContext): BrowserExecOptions {
    return { sessionName: ctx.sessionName, signal: ctx.signal, timeout: this.commandTimeout };
  }
}

function pageIdentity(snapshot: BrowserSnapshot, tab: unknown, url: unknown, title: unknown): { url?: string; title?: string } {
  const tabRecord = selectedTab(tab);
  return {
    url: stringValue(url) ?? stringField(tabRecord, 'url') ?? snapshot.url ?? snapshot.origin,
    title: stringValue(title) ?? stringField(tabRecord, 'title') ?? snapshot.title,
  };
}

function selectedTab(value: unknown): Record<string, unknown> | undefined {
  if (Array.isArray(value)) return value.find(isRecord) ?? value[0] as Record<string, unknown> | undefined;
  if (!isRecord(value)) return undefined;
  if (Array.isArray(value.tabs)) {
    return value.tabs.find((tab) => isRecord(tab) && tab.active === true) as Record<string, unknown> | undefined
      ?? value.tabs.find(isRecord) as Record<string, unknown> | undefined;
  }
  return value;
}

function safeSemantics(snapshot: BrowserSnapshot): readonly string[] | undefined {
  const semantics = [
    ...(snapshot.text ?? []),
    ...Object.values(snapshot.refs).flatMap((node) => [node.role, node.name]),
  ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
  return semantics.length > 0 ? semantics : undefined;
}

function originOf(url: string): string | undefined {
  try { return new URL(url).origin; } catch { return undefined; }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : isRecord(value) ? stringField(value, 'url') ?? stringField(value, 'value') : undefined;
}

function stringField(value: Record<string, unknown> | undefined, key: string): string | undefined {
  const candidate = value?.[key];
  return typeof candidate === 'string' && candidate.trim() ? candidate : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
