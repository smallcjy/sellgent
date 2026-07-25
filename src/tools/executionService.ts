import { confirmOperation, confirmStrong, decoratePreviewWithRisk, type AskFn, type OperationPreview } from '../confirm/confirm.js';
import { gateDecision, type GateSubject, type RiskThresholds } from '../agent/gate.js';
import type { Policy } from '../agent/policy.js';
import { UnknownWriteError } from '../platform/writeOutcome.js';
import type { BrowserCommandPermit } from '../browser/sessionTypes.js';
import { OperationLog, type ActionSource } from '../logging/operationLog.js';
import type { Tool, ToolDeps, ToolRegistry } from './registry.js';

export interface ToolExecutionRequest {
  actionId: string;
  runId: string;
  source: ActionSource;
  rawInstructionDigest: string;
  toolCallId: string;
  toolName: string;
  rawArguments: string | unknown;
  browserPermit?: BrowserCommandPermit;
  signal?: AbortSignal;
}

export type ToolExecutionResult =
  | { status: 'executed'; content: string }
  | { status: 'cancelled' | 'stale' | 'blocked' | 'failed'; reason: string; content: string }
  | { status: 'replan_required'; reason: 'human_intervention_resumed'; freshObservation: unknown; content: string }
  | { status: 'unknown'; reason: string; content: string };

export interface ToolExecutionControl {
  authorize(tool: Tool<any>, permit: BrowserCommandPermit | undefined, signal?: AbortSignal): ToolExecutionResult | { ok: true };
}

export interface ToolExecutionServiceDeps {
  registry: ToolRegistry;
  toolDeps: ToolDeps;
  policy: Policy;
  thresholds: RiskThresholds;
  ask: AskFn;
  log: OperationLog;
  control: ToolExecutionControl;
}

export class ToolExecutionService {
  constructor(private readonly deps: ToolExecutionServiceDeps) {}

  async execute(request: ToolExecutionRequest): Promise<ToolExecutionResult>;
  async execute(requests: ToolExecutionRequest[]): Promise<ToolExecutionResult[]>;
  async execute(request: ToolExecutionRequest | ToolExecutionRequest[]): Promise<ToolExecutionResult | ToolExecutionResult[]> {
    if (Array.isArray(request)) {
      const results: ToolExecutionResult[] = [];
      for (const item of request) results.push(await this.executeOne(item));
      return results;
    }
    return this.executeOne(request);
  }

  private async executeOne(request: ToolExecutionRequest): Promise<ToolExecutionResult> {
    const prepared = this.prepare(request);
    if ('result' in prepared) return this.terminal(request, prepared.result);

    const authorized = this.deps.control.authorize(prepared.tool, request.browserPermit, request.signal);
    if (!('ok' in authorized && authorized.ok)) return this.terminal(request, authorized as ToolExecutionResult);

    if (prepared.tool.kind === 'read') return this.executeHandler(request, prepared.tool, prepared.args);

    const subject = await this.loadSubject(prepared.tool, prepared.args);
    const gate = gateDecision(prepared.tool, prepared.args, subject, this.deps.policy, this.deps.thresholds);
    const preview = decoratePreviewWithRisk(
      this.buildPreview(prepared.tool, prepared.args, subject),
      gate.effectiveRisk,
      gate.sensitive,
    );
    if (!(await this.confirm(gate.decision, preview))) {
      return this.terminal(request, this.result('cancelled', 'human_denied'));
    }

    const reauthorized = this.deps.control.authorize(prepared.tool, request.browserPermit, request.signal);
    if (!('ok' in reauthorized && reauthorized.ok)) return this.terminal(request, reauthorized as ToolExecutionResult);
    return this.executeHandler(request, prepared.tool, prepared.args, subject, gate);
  }

  private prepare(request: ToolExecutionRequest): { tool: Tool<any>; args: any } | { result: ToolExecutionResult } {
    const tool = this.deps.registry.get(request.toolName);
    if (!tool) return { result: this.result('failed', `Unknown tool: ${request.toolName}`) };
    let raw: unknown = request.rawArguments;
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw); } catch { return { result: this.result('failed', 'Invalid tool arguments JSON') }; }
    }
    const parsed = tool.argsSchema.safeParse(raw);
    if (!parsed.success) return { result: this.result('failed', `Invalid tool arguments: ${parsed.error.message}`) };
    return { tool, args: parsed.data };
  }

  private async loadSubject(tool: Tool<any>, args: any): Promise<GateSubject> {
    try {
      if (tool.loadSubject) return await tool.loadSubject(args, this.deps.toolDeps);
      if (tool.loadCurrent) return { kind: 'product', current: await tool.loadCurrent(args, this.deps.toolDeps) as any };
      const productId = args?.productId;
      if (typeof productId === 'string') return { kind: 'product', current: await this.deps.toolDeps.product.get(productId) ?? undefined };
    } catch { /* subject failures intentionally become unknown */ }
    return { kind: 'unknown' };
  }

  private buildPreview(tool: Tool<any>, args: any, subject: GateSubject): OperationPreview {
    if (tool.buildPreview) return tool.buildPreview(args, subject);
    if (subject.kind === 'browser') {
      const target = subject.element?.description ?? 'Unknown element';
      return { kind: 'browser', action: tool.name === 'fill_field' ? 'Fill field' : 'Click element', page: `${subject.page.origin}${subject.page.path}`, target, change: tool.name === 'fill_field' ? '<REDACTED VALUE>' : 'Click' };
    }
    return { kind: 'browser', action: 'Click element', page: 'Unknown page', target: 'Unknown element', change: '<REDACTED>' };
  }

  private async confirm(decision: 'auto_approve' | 'confirm' | 'double_confirm' | 'deny', preview: OperationPreview): Promise<boolean> {
    if (decision === 'auto_approve') return true;
    if (decision === 'deny') return false;
    if (!(await confirmOperation(preview, this.deps.ask))) return false;
    return decision !== 'double_confirm' || confirmStrong(preview, this.deps.ask);
  }

  private async executeHandler(request: ToolExecutionRequest, tool: Tool<any>, args: any, subject?: GateSubject, gate?: ReturnType<typeof gateDecision>): Promise<ToolExecutionResult> {
    try {
      const value = await tool.handler(args, this.deps.toolDeps);
      return this.terminal(request, { status: 'executed', content: JSON.stringify(value) }, tool, args, subject, gate);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const result = error instanceof UnknownWriteError
        ? this.result('unknown', message)
        : this.result('failed', message);
      return this.terminal(request, result, tool, args, subject, gate);
    }
  }

  private result(status: Exclude<ToolExecutionResult['status'], 'executed' | 'replan_required'>, reason: string): ToolExecutionResult {
    return { status, reason, content: status === 'unknown' ? 'The operation outcome is unknown. Do not retry automatically.' : reason } as ToolExecutionResult;
  }

  private async terminal(request: ToolExecutionRequest, result: ToolExecutionResult, tool?: Tool<any>, args?: unknown, subject?: GateSubject, gate?: ReturnType<typeof gateDecision>): Promise<ToolExecutionResult> {
    await this.deps.log.append({
      recordType: 'write_operation', actionId: request.actionId, runId: request.runId, source: request.source,
      timestamp: new Date().toISOString(), rawInstruction: request.rawInstructionDigest,
      toolCall: { name: tool?.name ?? request.toolName, args: args ?? request.rawArguments },
      before: subject ?? null, after: null,
      status: result.status === 'executed' ? 'executed' : result.status === 'cancelled' ? 'cancelled' : result.status === 'unknown' ? 'unknown' : 'failed',
      ...(gate ? { risk: gate.effectiveRisk, decision: gate.decision } : {}),
      ...(result.status === 'executed' ? {} : { error: 'reason' in result ? result.reason : 'execution_failed' }),
    });
    return result;
  }
}
