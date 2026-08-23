import type { ChatCompletionTool } from 'openai/resources/chat/completions';
import { PluginCapabilityRegistry } from '../artifact-store/capabilityRegistry.js';
import type {
  CapabilityRegistry,
  InstalledCapability,
} from '../capability/sdk/types.js';

/**
 * 模型可见的稳定工具面：一个浏览器通道、少量语义读取，以及显式暂停/完成控制工具。
 *
 * 浏览器能力不按功能逐个包装成 typed tool，否则每新增一种上游能力都要同步 schema、
 * Gate、预览和结果映射。能力说明放在 Prompt 中，工具协议本身保持稳定。
 */

/** 浏览器通道；command 是模型给出的子命令 argv 数组。 */
export const BROWSER_TOOL_NAME = 'browser';
/** 调用已披露 Page 或 Domain Capability 中的命名操作。 */
export const BROWSER_CAPABILITY_TOOL_NAME = 'browser_capability';
/** 挂起当前任务并等待用户补充一个非敏感事实或选择。 */
export const REQUEST_INPUT_TOOL_NAME = 'request_input';
/** 提交带持久外部证据的成功候选；只有 Completion Gate 能将其变成终态。 */
export const COMPLETE_TASK_TOOL_NAME = 'complete_task';
/** 提交已知外部障碍候选；它仍须通过 Action/Audit 一致性检查。 */
export const REPORT_BLOCKED_TOOL_NAME = 'report_blocked';
/** 按语义检索当前作用域内的 Memory 与知识，无需指定文档名。 */
export const RETRIEVE_EVIDENCE_TOOL_NAME = 'retrieve_evidence';
/**
 * 按名称读取用户知识文档。
 *
 * 知识读取无论语料规模如何都只有“按名称读取”这一种稳定语义，因此保留独立工具；
 * 它不能复用 Browser Channel，因为本地文档不是浏览器命令，不能破坏 Channel 边界。
 */
export const KNOWLEDGE_TOOL_NAME = 'knowledge';

const ALL_TOOLS: ChatCompletionTool[] = [
  {
    type: 'function',
    function: {
      name: BROWSER_TOOL_NAME,
      description:
        'Run one browser command. Pass the command as an array of strings: the verb first, ' +
        'then its arguments — for example ["snapshot","-i"] or ["get","value","@e4"]. ' +
        'Reads run immediately and return the browser output verbatim. Commands that change ' +
        'the page require the user to approve them first. Do not pass global flags.',
      parameters: {
        type: 'object',
        properties: {
          command: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            description:
              'The browser command as separate strings, e.g. ["fill","@e4","5499"].',
          },
          purpose: {
            type: 'string',
            description:
              'One short line on what you are trying to learn or change. Shown to the user.',
          },
        },
        required: ['command'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: BROWSER_CAPABILITY_TOOL_NAME,
      description:
        'Invoke one operation from a disclosed Page or Domain capability. Use the exact ' +
        'capability ID and operation name from the capability instructions. Domain reads run ' +
        'deterministic plugin code without a browser. Page reads use the live page; Page writes ' +
        'execute as one manifest-bound durable Action through the Gate. Never translate a ' +
        'capability operation into transient browser refs.',
      parameters: {
        type: 'object',
        properties: {
          capability: {
            type: 'string',
            description: 'Exact disclosed capability ID, for example "aliexpress-sku-table".',
          },
          operation: {
            type: 'string',
            description: 'Exact operation name from that capability, for example "scan" or "fill-text".',
          },
          input: {
            type: 'object',
            description: 'Arguments defined by the selected operation. Use {} when it takes no arguments.',
          },
        },
        required: ['capability', 'operation', 'input'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: RETRIEVE_EVIDENCE_TOOL_NAME,
      description:
        'Find memory and knowledge evidence relevant to a need on the current site. Navigate ' +
        'to the relevant site first because account and origin scope are resolved from the live ' +
        'page. Describe what you need to know, not a document name or search syntax. This performs ' +
        'one bounded retrieval round and may return no evidence. It reads only and needs no approval.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              'A concise semantic description of the evidence needed. Preserve exact product names, SKUs, field names, and error codes when known.',
          },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: KNOWLEDGE_TOOL_NAME,
      description:
        "Read one of the user's knowledge documents by exact name. Use this only when the " +
        'user or an explicitly invoked template supplied that name. For semantic discovery ' +
        'when no exact name is known, use retrieve_evidence instead. Reading changes nothing ' +
        'and needs no approval.',
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'The document name, exactly as listed. For example: 定价知识.',
          },
        },
        required: ['name'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: REQUEST_INPUT_TOOL_NAME,
      description:
        'Pause this task when one specific non-sensitive fact or choice from the user is required. ' +
        'Ask one concrete question. The answer resumes this same task. Do not use this for passwords, ' +
        'tokens, verification codes, approval, or a known external blocker.',
      parameters: {
        type: 'object',
        properties: {
          question: {
            type: 'string',
            description: 'The one concrete question the user can answer in this conversation.',
          },
          context: {
            type: 'string',
            description: 'Optional short explanation of why this answer is needed.',
          },
        },
        required: ['question'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: COMPLETE_TASK_TOOL_NAME,
      description:
        'Request task completion only after external browser evidence shows the requested outcome. ' +
        'Cite one or more exact Task evidence IDs returned by successful browser observations or ' +
        'verified writes in the current Durable Run. Historical evidence IDs from earlier Runs are ' +
        'expired; obtain a fresh snapshot, get, or is result when the current Run has no Task evidence. ' +
        'This request is checked against live page state, every Action, and audit records before it ' +
        'can succeed. It must be the only tool call in the response.',
      parameters: {
        type: 'object',
        properties: {
          summary: {
            type: 'string',
            description:
              'Plain-language outcome supported by the cited external evidence.',
          },
          evidence_ids: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            description: 'Exact Task evidence IDs from prior tool results in this current Durable Run.',
          },
        },
        required: ['summary', 'evidence_ids'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: REPORT_BLOCKED_TOOL_NAME,
      description:
        'Report a known external obstacle only when no available action can continue the task. ' +
        'If the user can provide one missing non-sensitive fact or choice, use request_input. ' +
        'This request still checks every durable Action and audit record and must be the only tool ' +
        'call in the response.',
      parameters: {
        type: 'object',
        properties: {
          summary: {
            type: 'string',
            description:
              'Name the blocked step, the known external obstacle, and what was actually observed.',
          },
        },
        required: ['summary'],
        additionalProperties: false,
      },
    },
  },
];

const BASE_TOOLS = ALL_TOOLS;
export const CAPABILITY_REGISTRY: CapabilityRegistry = new PluginCapabilityRegistry();

/** Capability 说明随页面变化，模型可调用的工具协议保持稳定。 */
export function toolsForCapabilities(
  _capabilities: readonly InstalledCapability[],
): ChatCompletionTool[] {
  return [...BASE_TOOLS];
}
