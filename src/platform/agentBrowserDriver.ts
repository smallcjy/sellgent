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
  private readonly connectedPorts = new Map<string, number>();

  constructor(options: AgentBrowserDriverOptions = {}) {
    this.execute = options.execute ?? browserExec;
    this.commandTimeout = options.commandTimeout ?? 30_000;
  }

  async connect(sessionName: string, endpoint: BrowserEndpoint, signal?: AbortSignal): Promise<void> {
    await this.requireSuccess('snapshot', [], { sessionName, signal }, ['--cdp', String(endpoint.port)]);
    this.connectedPorts.set(sessionName, endpoint.port);
  }

  async getConnectedEndpoint(sessionName: string, signal?: AbortSignal): Promise<BrowserEndpoint> {
    const port = this.connectedPorts.get(sessionName);
    if (port === undefined) throw new Error('Browser endpoint identity was unavailable');
    await this.requireSuccess('snapshot', [], { sessionName, signal }, ['--cdp', String(port)]);
    return { port, browserPath: '/devtools/browser/connected' };
  }

  async observe(ctx: BrowserCommandContext): Promise<PageObservation> {
    const snapshotResult = await this.requireSuccess('snapshot', [], ctx);
    const snapshot = normalizeSnapshot(snapshotResult.data);
    if (!snapshot) throw new Error('Browser observation was incomplete');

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
      targets: normalizeTargets(snapshotResult.data, snapshot.refs, identity.url),
      text: safeSemantics(snapshot),
    };
  }

  async highlightTarget(target: import('./browserDriver.js').BrowserTargetIdentity, ctx: BrowserCommandContext): Promise<import('./browserDriver.js').BrowserHighlightHandle> {
    const result = await this.requireSuccess('highlight_target', [target.observationId, target.targetToken], ctx);
    if (!isRecord(result.data) || typeof result.data.handle !== 'string') throw new Error('Browser highlight handle was unavailable');
    return { handle: result.data.handle };
  }

  async clearHighlight(handle: import('./browserDriver.js').BrowserHighlightHandle, ctx: BrowserCommandContext): Promise<'cleared' | 'stale'> {
    const result = await this.execute('clear_highlight', [handle.handle], this.execOptions(ctx));
    if (!result.success) return 'stale';
    return isRecord(result.data) && result.data.status === 'cleared' ? 'cleared' : 'stale';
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
    try {
      await this.requireSuccess('close', [], ctx);
    } finally {
      this.connectedPorts.delete(ctx.sessionName);
    }
  }

  private async action(command: 'open' | 'click' | 'fill', args: string[], ctx: BrowserCommandContext): Promise<BrowserActionResult> {
    try {
      const result = await this.execute(command, args, this.execOptions(ctx));
      return result.success ? { status: 'executed' } : { status: 'failed', error: result.error ?? 'Browser action failed' };
    } catch (error) {
      return { status: 'unknown', error: error instanceof Error ? error.message : 'Browser action outcome unknown' };
    }
  }

  private async requireSuccess(
    command: 'connect' | 'snapshot' | 'get' | 'close' | 'highlight_target',
    args: string[],
    ctx: BrowserCommandContext,
    globalArgs?: string[],
  ): Promise<{ data?: unknown }> {
    const execOptions = this.execOptions(ctx);
    const result = await this.execute(command, args, globalArgs ? { ...execOptions, globalArgs } : execOptions);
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
    const port = this.connectedPorts.get(ctx.sessionName);
    return {
      sessionName: ctx.sessionName,
      signal: ctx.signal,
      timeout: this.commandTimeout,
      ...(port === undefined ? {} : { globalArgs: ['--cdp', String(port)] }),
    };
  }
}

function normalizeTargets(value: unknown, refs: Record<string, BrowserSnapshot['refs'][string]>, url: string): Record<string, import('./browserDriver.js').BrowserTargetIdentity> | undefined {
  if (!isRecord(value) || !isRecord(value.refs)) return undefined;
  const observationId = stringField(value, 'observation_id');
  const documentGeneration = stringField(value, 'document_generation');
  if (!observationId || !documentGeneration) return undefined;
  const targets: Record<string, import('./browserDriver.js').BrowserTargetIdentity> = {};
  for (const [ref, raw] of Object.entries(value.refs)) {
    if (!isRecord(raw) || !refs[ref]) continue;
    const targetToken = stringField(raw, 'target_token');
    const nodeIdentity = stringField(raw, 'node_identity');
    if (!targetToken || !nodeIdentity) continue;
    targets[ref] = {
      observationId,
      documentGeneration,
      nodeIdentity,
      targetToken,
      semanticFingerprint: `${refs[ref].role}:${normalizeName(refs[ref].name)}`,
      pageDigest: digestPage(url),
    };
  }
  return Object.keys(targets).length ? targets : undefined;
}

function normalizeName(value: string | undefined): string { return (value ?? '').toLowerCase().trim().replace(/\s+/g, ' '); }
function digestPage(value: string): string { let hash = 2166136261; for (const char of value) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619); return (hash >>> 0).toString(16); }

function normalizeSnapshot(value: unknown): BrowserSnapshot | undefined {
  if (!isRecord(value) || !isRecord(value.refs)) return undefined;
  const refs: Record<string, BrowserSnapshot['refs'][string]> = {};
  for (const [ref, node] of Object.entries(value.refs)) {
    if (!isRecord(node) || typeof node.role !== 'string') continue;
    refs[ref] = {
      role: node.role,
      ...(typeof node.name === 'string' ? { name: node.name } : {}),
      ...(typeof node.value === 'string' ? { value: node.value } : {}),
    };
  }
  return {
    refs,
    ...(typeof value.origin === 'string' ? { origin: value.origin } : {}),
    ...(typeof value.url === 'string' ? { url: value.url } : {}),
    ...(typeof value.title === 'string' ? { title: value.title } : {}),
    ...(Array.isArray(value.text)
      ? { text: value.text.filter((item): item is string => typeof item === 'string') }
      : typeof value.snapshot === 'string' ? { text: snapshotText(value.snapshot) } : {}),
  };
}

function snapshotText(snapshot: string): string[] {
  const values: string[] = [];
  for (const line of snapshot.split(/\r?\n/)) {
    for (const match of line.matchAll(/"([^"]+)"|StaticText\s+(.+)$/g)) {
      const value = (match[1] ?? match[2])?.trim();
      if (value) values.push(value);
    }
  }
  return values;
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
