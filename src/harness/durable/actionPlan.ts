import { createHash } from 'node:crypto';
import type { LlmResponse } from '../../runtime/llm/types.js';
import type { JsonValue } from '../memory/capability/types.js';

/** 工具调用是否可以绕过 Gate、必须经 Gate，或因未知风险而拒绝。 */
export type ToolRiskClass = 'pass_through' | 'gated_write' | 'deny';

/** 工具调用在资源无冲突时是否允许进入并行执行波次。 */
export type ToolConcurrency = 'parallel_safe' | 'serial';

/** 重复执行同一规范化调用是否会扩大其外部副作用。 */
export type ToolIdempotency = 'idempotent' | 'non_idempotent' | 'unknown';

/**
 * 一个工具调用对稳定运行时资源的访问声明。
 *
 * @property key - 不包含临时 browser ref 的逻辑资源身份。
 * @property access - read/read 可以共存；任一 write 会与同 key 的其他访问冲突。
 */
export type ToolResourceClaim = {
  key: string;
  access: 'read' | 'write';
};

/**
 * 计划编译后冻结的四轴工具契约。
 *
 * @property risk - Gate 准入分类；只有 gated_write 能形成 Durable Action。
 * @property concurrency - 无资源冲突时的并发资格。
 * @property resources - 调度时参与读写冲突判断的稳定资源集合。
 * @property idempotency - 恢复判断的输入，不单独构成重试授权。
 */
export type DurableToolContract = {
  risk: ToolRiskClass;
  concurrency: ToolConcurrency;
  resources: ToolResourceClaim[];
  idempotency: ToolIdempotency;
};

/** 已严格解析、可跨进程恢复的工具参数。 */
export type DurableToolInvocation =
  | { kind: 'browser'; command: string[]; purpose: string }
  | { kind: 'knowledge'; name: string }
  | { kind: 'retrieve_evidence'; query: string }
  | {
      kind: 'capability';
      toolName: string;
      capabilityId: string;
      fingerprint: string;
      /** 新通用入口按 artifact operation 绑定；缺失表示旧 Run 仍按私有工具名恢复。 */
      operationName?: string;
      input: JsonValue;
    };

/**
 * 模型工具调用在执行前形成的规范化 Action。
 *
 * @property index - 原始 tool_calls 中的稳定顺序。
 * @property callId - 与模型协议 tool result 配对的调用 ID。
 * @property toolName - 模型请求的工具名。
 * @property invocation - 已严格解析的 typed invocation。
 * @property contract - 独立冻结的风险、并发、资源和幂等属性。
 */
export type DurablePlannedAction = {
  index: number;
  callId: string;
  toolName: string;
  invocation: DurableToolInvocation;
  contract: DurableToolContract;
};

/** 单个模型 checkpoint 原子持久化的规范化计划。 */
export type DurableActionPlan =
  | {
      version: 1;
      kind: 'semantic_response';
      digest: string;
      summary: string;
    }
  | {
      version: 1;
      kind: 'completion_request';
      digest: string;
      source: 'complete_task' | 'report_blocked';
      toolCallId: string;
      outcome: 'done' | 'blocked';
      summary: string;
      evidenceIds: string[];
    }
  /** 只为已落盘 Run 提供读取兼容；新模型响应不能再编译出该分支。 */
  | {
      version: 1;
      kind: 'terminal';
      digest: string;
      source: 'finish_tool' | 'model_response';
      toolCallId?: string;
      outcome: 'done' | 'blocked';
      summary: string;
    }
  | {
      version: 1;
      kind: 'input_request';
      digest: string;
      toolCallId: string;
      question: string;
      context?: string;
    }
  | {
      version: 1;
      kind: 'actions';
      digest: string;
      actions: DurablePlannedAction[];
      waves: string[][];
    }
  | {
      version: 1;
      kind: 'rejected';
      digest: string;
      code: string;
      message: string;
      callIds: string[];
    };

/** 计算 digest 前的计划形状；显式展开联合，避免 `Omit` 丢失分支字段。 */
export type UnsignedDurableActionPlan =
  | Omit<Extract<DurableActionPlan, { kind: 'semantic_response' }>, 'digest'>
  | Omit<Extract<DurableActionPlan, { kind: 'completion_request' }>, 'digest'>
  | Omit<Extract<DurableActionPlan, { kind: 'terminal' }>, 'digest'>
  | Omit<Extract<DurableActionPlan, { kind: 'input_request' }>, 'digest'>
  | Omit<Extract<DurableActionPlan, { kind: 'actions' }>, 'digest'>
  | Omit<Extract<DurableActionPlan, { kind: 'rejected' }>, 'digest'>;

/** 对不含 digest 的规范化计划生成稳定内容摘要。 */
export function durableActionPlanDigest(
  plan: UnsignedDurableActionPlan,
): string {
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex');
}

/**
 * 在 RunStore 接收模型 checkpoint 时重新验证计划与原始响应的结构绑定。
 *
 * @param response - 同一模型响应中的文本与原始工具调用。
 * @param plan - Kernel 已编译的规范化计划。
 * @returns 不合法时的稳定原因；合法时返回 undefined。
 */
export function durableActionPlanProblem(
  response: Pick<LlmResponse, 'text' | 'toolCalls'>,
  plan: DurableActionPlan,
): string | undefined {
  const calls = response.toolCalls;
  if (plan.version !== 1) return 'the normalized plan has an unsupported version';
  const { digest: _digest, ...unsigned } = plan;
  if (durableActionPlanDigest(unsigned) !== plan.digest) {
    return 'the normalized plan digest does not match its content';
  }

  const callIds = calls.map((call) => call.id);
  if (new Set(callIds).size !== callIds.length) {
    return 'the model response contains duplicate tool call IDs';
  }

  if (plan.kind === 'semantic_response') {
    if (calls.length > 0) return 'a semantic response contains tool calls';
    if (!plan.summary.trim()) return 'a semantic response has no text';
    return plan.summary === response.text
      ? undefined
      : 'a semantic response does not match the model text';
  }

  if (plan.kind === 'terminal') {
    if (plan.source !== 'finish_tool' && plan.source !== 'model_response') {
      return 'a terminal plan has an invalid source';
    }
    if (!plan.summary.trim()) return 'a terminal plan has no summary';
    if (plan.outcome !== 'done' && plan.outcome !== 'blocked') {
      return 'a terminal plan has an invalid outcome';
    }
    if (plan.source === 'model_response') {
      return calls.length === 0 && plan.toolCallId === undefined
        ? undefined
        : 'an implicit terminal plan contains a tool call binding';
    }
    return calls.length === 1
      && calls[0]?.id === plan.toolCallId
      && calls[0]?.name === 'finish'
      ? undefined
      : 'an explicit terminal plan is not bound to one finish call';
  }

  if (plan.kind === 'completion_request') {
    if (!plan.summary.trim()) return 'a completion request has no summary';
    const expectedTool = plan.outcome === 'done' ? 'complete_task' : 'report_blocked';
    if (
      (plan.source === 'complete_task') !== (plan.outcome === 'done')
      || (plan.source === 'report_blocked') !== (plan.outcome === 'blocked')
    ) return 'a completion request source does not match its outcome';
    if (
      plan.evidenceIds.some((id) => !id.trim())
      || !sameStrings(plan.evidenceIds, [...new Set(plan.evidenceIds)].sort())
    ) return 'a completion request has invalid or unordered evidence IDs';
    if (plan.outcome === 'done' && plan.evidenceIds.length === 0) {
      return 'a success completion request has no task evidence';
    }
    if (plan.outcome === 'blocked' && plan.evidenceIds.length > 0) {
      return 'a blocked completion request cannot claim success evidence';
    }
    return calls.length === 1
      && calls[0]?.id === plan.toolCallId
      && calls[0]?.name === expectedTool
      ? undefined
      : `a completion request is not bound to one ${expectedTool} call`;
  }

  if (plan.kind === 'input_request') {
    if (!plan.question.trim()) return 'an input request has no question';
    if (plan.context !== undefined && !plan.context.trim()) {
      return 'an input request has an empty context';
    }
    return calls.length === 1
      && calls[0]?.id === plan.toolCallId
      && calls[0]?.name === 'request_input'
      ? undefined
      : 'an input request is not bound to one request_input call';
  }

  const plannedIds = plan.kind === 'actions'
    ? plan.actions.map((action) => action.callId)
    : plan.callIds;
  if (!sameStrings(callIds, plannedIds)) {
    return 'the normalized plan does not preserve every tool call in order';
  }

  if (plan.kind === 'rejected') {
    return plan.code.trim() && plan.message.trim()
      ? undefined
      : 'a rejected plan has no stable code or message';
  }

  if (plan.actions.length === 0) return 'an executable action plan is empty';
  for (let index = 0; index < plan.actions.length; index++) {
    const action = plan.actions[index]!;
    const call = calls[index]!;
    if (
      action.index !== index
      || action.callId !== call.id
      || action.toolName !== call.name
    ) return 'a normalized action is not bound to its source tool call';
    if (action.contract.resources.length === 0) {
      return `action ${action.callId} has no resource scope`;
    }
    if (
      !['pass_through', 'gated_write', 'deny'].includes(action.contract.risk)
      || !['parallel_safe', 'serial'].includes(action.contract.concurrency)
      || !['idempotent', 'non_idempotent', 'unknown'].includes(action.contract.idempotency)
    ) return `action ${action.callId} has an invalid tool contract`;
    if (
      action.contract.resources.some((resource) => (
        !resource.key.trim() || (resource.access !== 'read' && resource.access !== 'write')
      ))
    ) return `action ${action.callId} has an invalid resource claim`;
    if (
      action.contract.risk === 'gated_write'
      && action.contract.concurrency !== 'serial'
    ) return `gated write ${action.callId} is not serial`;
    if (!invocationMatchesTool(action)) {
      return `action ${action.callId} invocation does not match its tool`;
    }
  }

  const writes = plan.actions.filter((action) => action.contract.risk === 'gated_write');
  if (writes.length > 1) return 'an action plan contains more than one gated write';
  if (writes.length === 1 && plan.actions.length !== 1) {
    return 'a gated write is mixed with other actions';
  }
  if (plan.actions.some((action) => action.contract.risk === 'deny')) {
    return 'an executable action plan contains a denied tool';
  }
  const waveIds = plan.waves.flat();
  if (!sameStrings(waveIds, callIds)) {
    return 'the execution waves do not preserve every action in order';
  }
  for (const wave of plan.waves) {
    if (wave.length === 0) return 'the execution plan contains an empty wave';
    const actions = wave.map((id) => plan.actions.find((action) => action.callId === id)!);
    if (
      actions.length > 1
      && actions.some((action) => action.contract.concurrency !== 'parallel_safe')
    ) return 'a serial action appears in a parallel wave';
    if (hasResourceConflict(actions)) {
      return 'an execution wave contains conflicting resource claims';
    }
  }
  return undefined;
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function invocationMatchesTool(action: DurablePlannedAction): boolean {
  switch (action.invocation.kind) {
    case 'browser':
      return action.toolName === 'browser' && action.invocation.command.length > 0;
    case 'knowledge':
      return action.toolName === 'knowledge' && Boolean(action.invocation.name.trim());
    case 'retrieve_evidence':
      return action.toolName === 'retrieve_evidence' && Boolean(action.invocation.query.trim());
    case 'capability':
      return (
        action.toolName === action.invocation.toolName
        || (
          action.toolName === 'browser_capability'
          && Boolean(action.invocation.operationName?.trim())
        )
      )
        && Boolean(action.invocation.capabilityId)
        && Boolean(action.invocation.fingerprint);
  }
}

function hasResourceConflict(actions: readonly DurablePlannedAction[]): boolean {
  const claims = new Map<string, 'read' | 'write'>();
  for (const action of actions) {
    for (const resource of action.contract.resources) {
      const existing = claims.get(resource.key);
      if (existing && (existing === 'write' || resource.access === 'write')) return true;
      claims.set(resource.key, resource.access);
    }
  }
  return false;
}
