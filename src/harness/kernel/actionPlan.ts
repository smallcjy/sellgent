import type { LlmResponse, ToolCall } from '../../runtime/llm/types.js';
import { classify, unclassifiedMessage } from '../channel/verbs.js';
import {
  durableActionPlanDigest,
  type DurableActionPlan,
  type DurablePlannedAction,
  type DurableToolContract,
  type UnsignedDurableActionPlan,
} from '../durable/actionPlan.js';
import {
  capabilityForId,
  type ActiveCapabilitySet,
} from '../memory/capability/manager.js';
import type { CapabilityRuntime } from '../memory/capability/runtime.js';
import {
  BROWSER_BATCH_TOOL_NAME,
  BROWSER_CAPABILITY_TOOL_NAME,
  BROWSER_CHOOSE_TOOL_NAME,
  BROWSER_TOOL_NAME,
  COMPLETE_TASK_TOOL_NAME,
  KNOWLEDGE_TOOL_NAME,
  REPORT_BLOCKED_TOOL_NAME,
  REQUEST_INPUT_TOOL_NAME,
  RETRIEVE_EVIDENCE_TOOL_NAME,
} from './tools.js';
import { parseBrowserCall } from './toolProtocol.js';

type PlanProblem = { code: string; message: string };

const PARALLEL_BROWSER_READS = new Set([
  'get',
  'is',
  'read',
  'diff',
  'console',
  'errors',
]);

const IDEMPOTENT_BROWSER_WRITES = new Set([
  'fill',
  'clear',
  'select',
  'check',
  'uncheck',
]);

/**
 * 将完整模型响应一次性编译为可持久化计划；返回前不触发任何工具、Gate 或审计副作用。
 *
 * @param response - 已完整收流的模型响应。
 * @param active - 生成该响应时向模型披露的冻结 Capability 集合。
 * @param runtime - 仅用于纯参数校验和 Capability 绑定，不执行页面程序。
 */
export function compileActionPlan(
  response: LlmResponse,
  active: ActiveCapabilitySet,
  runtime: CapabilityRuntime,
): DurableActionPlan {
  const calls = response.toolCalls;
  const duplicate = duplicateCallId(calls);
  if (duplicate) {
    return rejected(calls, {
      code: 'duplicate_call_id',
      message: `Tool call ID "${duplicate}" appears more than once.`,
    });
  }
  if (calls.some((call) => !call.id.trim())) {
    return rejected(calls, {
      code: 'invalid_call_id',
      message: 'Every tool call must have a non-empty call ID.',
    });
  }

  if (calls.length === 0) {
    const semanticText = response.text ?? '';
    return semanticText.trim()
      ? signed({
          version: 1,
          kind: 'semantic_response',
          summary: semanticText,
        })
      : rejected(calls, {
          code: 'empty_model_response',
          message: 'The model response contained neither text nor tool calls.',
        });
  }

  const inputCalls = calls.filter((call) => call.name === REQUEST_INPUT_TOOL_NAME);
  if (inputCalls.length > 0) {
    if (calls.length !== 1 || inputCalls.length !== 1) {
      return rejected(calls, {
        code: 'input_request_mixed_with_actions',
        message: 'request_input must be the only tool call in a model response.',
      });
    }
    const request = parseInputRequest(inputCalls[0]!);
    if (!request.ok) return rejected(calls, request.problem);
    return signed({
      version: 1,
      kind: 'input_request',
      toolCallId: inputCalls[0]!.id,
      question: request.question,
      ...(request.context ? { context: request.context } : {}),
    });
  }

  const completionCalls = calls.filter((call) => (
    call.name === COMPLETE_TASK_TOOL_NAME || call.name === REPORT_BLOCKED_TOOL_NAME
  ));
  if (completionCalls.length > 0) {
    if (calls.length !== 1 || completionCalls.length !== 1) {
      return rejected(calls, {
        code: 'completion_mixed_with_actions',
        message: 'complete_task and report_blocked must each be the only tool call in a model response.',
      });
    }
    const call = completionCalls[0]!;
    const completion = parseCompletionRequest(call);
    if (!completion.ok) return rejected(calls, completion.problem);
    const source = call.name === COMPLETE_TASK_TOOL_NAME
      ? COMPLETE_TASK_TOOL_NAME
      : REPORT_BLOCKED_TOOL_NAME;
    return signed({
      version: 1,
      kind: 'completion_request',
      source,
      toolCallId: call.id,
      outcome: call.name === COMPLETE_TASK_TOOL_NAME ? 'done' : 'blocked',
      summary: completion.summary,
      evidenceIds: completion.evidenceIds,
    });
  }

  if (calls.some((call) => call.name === 'finish')) {
    return rejected(calls, {
      code: 'legacy_finish_removed',
      message: 'finish is no longer executable; use complete_task, report_blocked, or request_input.',
    });
  }

  const actions: DurablePlannedAction[] = [];
  for (let index = 0; index < calls.length; index++) {
    const compiled = compileAction(calls[index]!, index, active, runtime);
    if (!compiled.ok) return rejected(calls, compiled.problem);
    actions.push(compiled.action);
  }

  const writes = actions.filter((action) => action.contract.risk === 'gated_write');
  if (writes.length > 1) {
    return rejected(calls, {
      code: 'multiple_gated_writes',
      message: 'A model response may contain at most one gated write.',
    });
  }
  if (writes.length === 1 && actions.length !== 1) {
    return rejected(calls, {
      code: 'gated_write_mixed_with_actions',
      message: 'A gated write must be the only tool call in a model response.',
    });
  }

  return signed({
    version: 1,
    kind: 'actions',
    actions,
    waves: executionWaves(actions),
  });
}

function compileAction(
  call: ToolCall,
  index: number,
  active: ActiveCapabilitySet,
  runtime: CapabilityRuntime,
): { ok: true; action: DurablePlannedAction } | { ok: false; problem: PlanProblem } {
  if (call.name === BROWSER_TOOL_NAME) {
    const parsed = parseStrictBrowserCall(call.rawArguments);
    if (!parsed.ok) return parsed;
    const verbClass = classify(parsed.command);
    if (verbClass === 'unclassified') {
      return {
        ok: false,
        problem: { code: 'unclassified_browser_command', message: unclassifiedMessage(parsed.command) },
      };
    }
    return {
      ok: true,
      action: {
        index,
        callId: call.id,
        toolName: call.name,
        invocation: { kind: 'browser', command: parsed.command, purpose: parsed.purpose },
        contract: browserContract(parsed.command, verbClass),
      },
    };
  }

  if (call.name === KNOWLEDGE_TOOL_NAME) {
    const parsed = parseSingleString(call.rawArguments, 'name');
    if (!parsed.ok) return parsed;
    return {
      ok: true,
      action: {
        index,
        callId: call.id,
        toolName: call.name,
        invocation: { kind: 'knowledge', name: parsed.value },
        contract: {
          risk: 'pass_through',
          concurrency: 'serial',
          resources: [{ key: 'knowledge_store', access: 'read' }],
          idempotency: 'idempotent',
        },
      },
    };
  }

  if (call.name === RETRIEVE_EVIDENCE_TOOL_NAME) {
    const parsed = parseSingleString(call.rawArguments, 'query');
    if (!parsed.ok) return parsed;
    return {
      ok: true,
      action: {
        index,
        callId: call.id,
        toolName: call.name,
        invocation: { kind: 'retrieve_evidence', query: parsed.value },
        contract: {
          risk: 'pass_through',
          concurrency: 'serial',
          resources: [{ key: 'memory_store', access: 'read' }],
          idempotency: 'idempotent',
        },
      },
    };
  }

  if (call.name === BROWSER_CAPABILITY_TOOL_NAME) {
    const parsed = parseCapabilityCall(call.rawArguments);
    if (!parsed.ok) return parsed;
    const capability = capabilityForId(parsed.capabilityId, active.capabilities);
    if (!capability) {
      return {
        ok: false,
        problem: {
          code: 'inactive_page_capability',
          message: `Page capability "${parsed.capabilityId}" is not active in this model round.`,
        },
      };
    }
    const resolved = runtime.resolveOperation(
      capability,
      parsed.operationName,
      JSON.stringify(parsed.input),
    );
    if (!resolved.ok) {
      return {
        ok: false,
        problem: { code: 'invalid_capability_arguments', message: resolved.message },
      };
    }
    const operation = resolved.invocation.operation;
    const write = operation.effect === 'composite-write';
    return {
      ok: true,
      action: {
        index,
        callId: call.id,
        toolName: call.name,
        invocation: {
          kind: 'capability',
          toolName: operation.tool.name,
          capabilityId: capability.id,
          fingerprint: capability.fingerprint,
          operationName: operation.name,
          input: resolved.invocation.input,
        },
        contract: {
          risk: write ? 'gated_write' : 'pass_through',
          concurrency: 'serial',
          resources: [{ key: 'browser_session', access: write ? 'write' : 'read' }],
          idempotency: write ? 'unknown' : 'idempotent',
        },
      },
    };
  }

  if (call.name === BROWSER_BATCH_TOOL_NAME || call.name === BROWSER_CHOOSE_TOOL_NAME) {
    return {
      ok: false,
      problem: {
        code: 'unsupported_durable_write',
        message: `${call.name} has no durable single-action contract and cannot execute.`,
      },
    };
  }

  return {
    ok: false,
    problem: { code: 'unknown_tool', message: `There is no disclosed tool named "${call.name}".` },
  };
}

function parseCapabilityCall(raw: string):
  | {
      ok: true;
      capabilityId: string;
      operationName: string;
      input: Record<string, unknown>;
    }
  | { ok: false; problem: PlanProblem } {
  let value: unknown;
  try {
    value = JSON.parse(raw || '{}');
  } catch {
    return {
      ok: false,
      problem: { code: 'invalid_capability_call', message: 'browser_capability arguments must be valid JSON.' },
    };
  }
  if (!isPlainObject(value)) {
    return {
      ok: false,
      problem: { code: 'invalid_capability_call', message: 'browser_capability arguments must be an object.' },
    };
  }
  const keys = Object.keys(value);
  const extra = keys.filter((key) => !['capability', 'operation', 'input'].includes(key));
  const input = value.input;
  if (
    extra.length > 0
    || typeof value.capability !== 'string'
    || !value.capability.trim()
    || typeof value.operation !== 'string'
    || !value.operation.trim()
    || !isPlainObject(input)
  ) {
    return {
      ok: false,
      problem: {
        code: 'invalid_capability_call',
        message:
          'browser_capability requires only capability, operation, and an object input.',
      },
    };
  }
  return {
    ok: true,
    capabilityId: value.capability.trim(),
    operationName: value.operation.trim(),
    input,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function browserContract(
  command: readonly string[],
  verbClass: 'read' | 'write',
): DurableToolContract {
  const verb = command[0]!;
  if (verbClass === 'write') {
    return {
      risk: 'gated_write',
      concurrency: 'serial',
      resources: [
        { key: 'browser_session', access: 'write' },
        ...(verb === 'download' ? [{ key: 'filesystem', access: 'write' } as const] : []),
      ],
      idempotency: IDEMPOTENT_BROWSER_WRITES.has(verb) ? 'idempotent' : 'non_idempotent',
    };
  }

  const parallel = isParallelBrowserObservation(command);
  const writesFile = verb === 'screenshot' || verb === 'pdf';
  return {
    risk: 'pass_through',
    concurrency: parallel ? 'parallel_safe' : 'serial',
    resources: [
      { key: 'browser_session', access: parallel ? 'read' : 'write' },
      ...(writesFile ? [{ key: 'filesystem', access: 'write' } as const] : []),
    ],
    idempotency: parallel ? 'idempotent' : 'unknown',
  };
}

/** 只有不移动页面、不改变 viewport、Gate witness 或文件系统的观察能并发。 */
export function isParallelBrowserObservation(command: readonly string[]): boolean {
  const verb = command[0];
  return Boolean(
    verb
    && (
      PARALLEL_BROWSER_READS.has(verb)
      || (verb === 'network' && ['requests', 'request', 'har'].includes(command[1] ?? ''))
    )
  );
}

function parseStrictBrowserCall(raw: string):
  | { ok: true; command: string[]; purpose: string }
  | { ok: false; problem: PlanProblem } {
  const parsedObject = strictObject(raw, new Set(['command', 'purpose']));
  if (!parsedObject.ok) return parsedObject;
  const parsed = parseBrowserCall(raw);
  if (!parsed.ok) {
    return { ok: false, problem: { code: 'invalid_browser_arguments', message: parsed.message } };
  }
  if ('purpose' in parsedObject.value && typeof parsedObject.value.purpose !== 'string') {
    return {
      ok: false,
      problem: { code: 'invalid_browser_arguments', message: '"purpose" must be a string.' },
    };
  }
  return parsed;
}

function parseSingleString(raw: string, field: 'name' | 'query'):
  | { ok: true; value: string }
  | { ok: false; problem: PlanProblem } {
  const parsed = strictObject(raw, new Set([field]));
  if (!parsed.ok) return parsed;
  const value = parsed.value[field];
  if (typeof value !== 'string' || !value.trim()) {
    return {
      ok: false,
      problem: { code: 'invalid_tool_arguments', message: `"${field}" must be a non-empty string.` },
    };
  }
  return { ok: true, value: value.trim() };
}

function parseCompletionRequest(call: ToolCall):
  | { ok: true; summary: string; evidenceIds: string[] }
  | { ok: false; problem: PlanProblem } {
  const complete = call.name === COMPLETE_TASK_TOOL_NAME;
  const parsed = strictObject(
    call.rawArguments,
    complete ? new Set(['summary', 'evidence_ids']) : new Set(['summary']),
  );
  if (!parsed.ok) return parsed;
  const summary = parsed.value.summary;
  const evidenceIds = parsed.value.evidence_ids;
  const validEvidenceIds = Array.isArray(evidenceIds)
    && evidenceIds.length > 0
    && evidenceIds.every((id): id is string => (
      typeof id === 'string' && Boolean(id.trim())
    ));
  if (
    typeof summary !== 'string'
    || !summary.trim()
    || (
      complete
      && (
        !validEvidenceIds
      )
    )
  ) {
    return {
      ok: false,
      problem: {
        code: 'invalid_completion_arguments',
        message: complete
          ? 'complete_task requires a non-empty summary and at least one Task evidence ID.'
          : 'report_blocked requires a non-empty summary.',
      },
    };
  }
  return {
    ok: true,
    summary: summary.trim(),
    evidenceIds: complete && validEvidenceIds
      ? [...new Set(evidenceIds.map((id: string) => id.trim()))].sort()
      : [],
  };
}

function parseInputRequest(call: ToolCall):
  | { ok: true; question: string; context?: string }
  | { ok: false; problem: PlanProblem } {
  const parsed = strictObject(call.rawArguments, new Set(['question', 'context']));
  if (!parsed.ok) return parsed;
  const question = parsed.value.question;
  const context = parsed.value.context;
  if (
    typeof question !== 'string'
    || !question.trim()
    || (context !== undefined && (typeof context !== 'string' || !context.trim()))
  ) {
    return {
      ok: false,
      problem: {
        code: 'invalid_input_request',
        message: 'request_input requires a non-empty question and an optional non-empty context.',
      },
    };
  }
  return {
    ok: true,
    question: question.trim(),
    ...(typeof context === 'string' ? { context: context.trim() } : {}),
  };
}

function strictObject(
  raw: string,
  fields: ReadonlySet<string>,
): { ok: true; value: Record<string, unknown> } | { ok: false; problem: PlanProblem } {
  let value: unknown;
  try {
    value = JSON.parse(raw || '{}');
  } catch {
    return {
      ok: false,
      problem: { code: 'invalid_json', message: 'Tool arguments must be valid JSON.' },
    };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      ok: false,
      problem: { code: 'invalid_tool_arguments', message: 'Tool arguments must be a JSON object.' },
    };
  }
  const object = value as Record<string, unknown>;
  const extras = Object.keys(object).filter((key) => !fields.has(key));
  if (extras.length > 0) {
    return {
      ok: false,
      problem: {
        code: 'invalid_tool_arguments',
        message: `Tool arguments contain unsupported fields: ${extras.join(', ')}.`,
      },
    };
  }
  return { ok: true, value: object };
}

function executionWaves(actions: readonly DurablePlannedAction[]): string[][] {
  const waves: string[][] = [];
  let parallel: DurablePlannedAction[] = [];
  const flush = () => {
    if (parallel.length > 0) waves.push(parallel.map((action) => action.callId));
    parallel = [];
  };
  for (const action of actions) {
    if (action.contract.concurrency === 'serial') {
      flush();
      waves.push([action.callId]);
      continue;
    }
    if (parallel.some((candidate) => resourcesConflict(candidate, action))) flush();
    parallel.push(action);
  }
  flush();
  return waves;
}

function resourcesConflict(left: DurablePlannedAction, right: DurablePlannedAction): boolean {
  return left.contract.resources.some((leftClaim) => (
    right.contract.resources.some((rightClaim) => (
      leftClaim.key === rightClaim.key
      && (leftClaim.access === 'write' || rightClaim.access === 'write')
    ))
  ));
}

function duplicateCallId(calls: readonly ToolCall[]): string | undefined {
  const seen = new Set<string>();
  for (const call of calls) {
    if (seen.has(call.id)) return call.id;
    seen.add(call.id);
  }
  return undefined;
}

function rejected(calls: readonly ToolCall[], problem: PlanProblem): DurableActionPlan {
  return signed({
    version: 1,
    kind: 'rejected',
    code: problem.code,
    message: problem.message,
    callIds: calls.map((call) => call.id),
  });
}

function signed(plan: UnsignedDurableActionPlan): DurableActionPlan {
  return { ...plan, digest: durableActionPlanDigest(plan) } as DurableActionPlan;
}
