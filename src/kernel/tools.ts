import type { ChatCompletionTool } from 'openai/resources/chat/completions';
import type { Channel, ChannelOutcome } from '../channel/channel.js';
import { classify } from '../channel/verbs.js';
import {
  appendCapabilityExperience,
  evaluateCapabilityOperation,
  INSTALLED_PAGE_CAPABILITIES,
  type CapabilityVerification,
} from '../perception/capabilities.js';
import { debugLog } from '../logging/debug.js';

/**
 * The tool surface the model sees: one channel, plus finishing.
 *
 * Six typed tools became one. The old shape charged six files per capability
 * (definition, schema, gate rule, preview, result mapping, test) and then
 * charged them again whenever the browser gained a feature — which is why
 * `extractData.ts` was an empty `export {}` and most of the browser's
 * capabilities were never reachable at all.
 *
 * Capability descriptions now live in the prompt, where keeping up with
 * upstream is an edit to prose. This file only has to stay stable.
 */

/** The channel. `command` is the model's subcommand as an argv array. */
export const BROWSER_TOOL_NAME = 'browser';
/** Batch of browser writes, approved with one card. */
export const BROWSER_BATCH_TOOL_NAME = 'browser_batch';
/**
 * Pick an option out of a dropdown, as one action.
 *
 * The fourth tool, and the argument for it is the same one that admitted
 * `knowledge`: it is O(1), not O(N). This does not wrap a browser capability —
 * there is no `choose` verb upstream — it wraps a *shape of interaction* that
 * recurs on every page ever built: click something open, read what appeared,
 * click one of them, sometimes confirm. That shape does not multiply as the
 * browser gains features, so it costs one tool once.
 *
 * Why it cannot be left to the model: the option's ref does not exist until the
 * dropdown is open. So the model has to snapshot to learn it — and a snapshot is
 * the one operation measured to renumber every ref it is holding. Four
 * round-trips per selection, and the refs for the next row invalidated by the
 * third. Measured on one real run: 96 clicks, most of them in exactly this
 * pattern, 23.0s of latency each before the click even dispatched.
 *
 * Inside this tool the same snapshots still happen — they just happen in our
 * code, between the two clicks, where they cost no model round-trip and no
 * refs the model was relying on.
 */
export const BROWSER_CHOOSE_TOOL_NAME = 'browser_choose';
/** Read a large editable table without asking the model to enumerate its cells. */
export const BROWSER_TABLE_SCAN_TOOL_NAME = 'browser_table_scan';
/** Enumerate every rendered window of a virtual editable table without writing it. */
export const BROWSER_TABLE_ENUMERATE_TOOL_NAME = 'browser_table_enumerate';
/** Fill supported text fields across every row of the current virtual table. */
export const BROWSER_TABLE_FILL_TEXT_TOOL_NAME = 'browser_table_fill_text';
/** Ends the turn with an answer for the user. */
export const FINISH_TOOL_NAME = 'finish';
/**
 * Reads one of the user's knowledge documents by name.
 *
 * A third tool, added knowingly. The argument above for collapsing six tools
 * into one channel is about *browser capabilities*: those are O(N) and grow
 * every time upstream ships a feature, so wrapping each one costs six files
 * forever. Knowledge does not behave that way — it is "read one by name" no
 * matter how large the corpus gets, so it stays O(1) and the argument does not
 * reach it.
 *
 * It cannot ride the browser channel: that channel only speaks browser
 * (invariant 5), and a document on disk is not a browser command.
 *
 * See doc/decisions/knowledge-on-demand.md.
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
      name: BROWSER_BATCH_TOOL_NAME,
      description:
        'Run multiple writes to stable, non-table controls with one approval. Pass an array ' +
        'of commands formatted as in the `browser` tool. The user sees one card covering all ' +
        'writes. Only fill, type, select, clear, and upload can be batched; the first failure ' +
        'stops the batch. Never use this for a table, data grid, SKU list, pricing matrix, or ' +
        'virtualized rows — use the browser_table tools instead, even when those tools report ' +
        'an unsupported control.',
      parameters: {
        type: 'object',
        properties: {
          commands: {
            type: 'array',
            items: {
              type: 'array',
              items: { type: 'string' },
              minItems: 1,
            },
            minItems: 2,
            description:
              'Array of commands, each as a separate array of strings. Example: ' +
              '[["fill","@e22","V1"],["fill","@e23","V2"],["fill","@e24","V3"]].',
          },
          purpose: {
            type: 'string',
            description:
              'One short line describing what this batch accomplishes. Shown to the user above the batch card.',
          },
        },
        required: ['commands'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: BROWSER_CHOOSE_TOOL_NAME,
      description:
        'Choose an option from a dropdown, in one call. Give the dropdown\'s own ref and the ' +
        'option as the text it shows on the page; if the dropdown is a modal that needs a ' +
        'confirm button, name that too. The runtime opens the dropdown, finds the option, ' +
        'clicks it, confirms, and returns a fresh snapshot — you do not snapshot in between. ' +
        'Use this instead of click → snapshot → click → snapshot whenever you are picking a ' +
        'listed option. Do not use it to open a menu you only want to look at: use `browser` ' +
        'with ["click", ...] for that.',
      parameters: {
        type: 'object',
        properties: {
          trigger: {
            type: 'string',
            description:
              "The dropdown's own element reference, from a snapshot. Example: \"@e56\".",
          },
          option: {
            type: 'string',
            description:
              'The option to choose, exactly as the page shows it. Example: "普货". Not a ref — ' +
              'the option does not exist until the dropdown opens.',
          },
          confirm: {
            type: 'string',
            description:
              'Only for a dropdown that opens a dialog: the confirm button\'s visible text, ' +
              'e.g. "确定". Leave this out when picking the option commits it directly.',
          },
          purpose: {
            type: 'string',
            description:
              'One short line on what this selection is for. Shown to the user on the card.',
          },
        },
        required: ['trigger', 'option'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: BROWSER_TABLE_SCAN_TOOL_NAME,
      description:
        'Read the structure of the editable table on the current page. This is the first tool ' +
        'for any table, data grid, SKU, inventory, or pricing request, especially when a full ' +
        'snapshot would omit virtualized rows or be too large. ' +
        'It changes nothing. It returns detected columns, rendered rows with stable row keys, ' +
        'the page-reported total row count when available, and whether the table is virtualized. ' +
        'It only reports a table when row and column addresses are unambiguous.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: BROWSER_TABLE_ENUMERATE_TOOL_NAME,
      description:
        'Traverse every window of the current virtualized editable table and return all unique ' +
        'row keys. Use after browser_table_scan whenever the user needs the complete table row ' +
        'set; do not manually scroll and inspect snapshots or use browser_batch. It scrolls only ' +
        'the table viewport, never clicks or edits the page. It reports success only when its ' +
        'unique row count exactly equals the page-reported total; otherwise it returns an ' +
        'incomplete result.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: BROWSER_TABLE_FILL_TEXT_TOOL_NAME,
      description:
        'The mandatory write tool for text inputs in every editable table, data grid, SKU, ' +
        'inventory, or pricing matrix, including virtualized and regional-price tables. It first ' +
        'reads every requested cell, shows one confirmation for the exact changes, writes only ' +
        'supported textbox and textarea controls, and reads all written cells back. Unsupported ' +
        'controls are skipped and reported; they are never clicked. Values are strings exactly ' +
        'as the page should receive them. If this tool cannot prove full coverage or a control ' +
        'is unsupported, report that exact limitation; never fall back to snapshot refs or ' +
        'browser_batch for table cells. For different values per cell, use cells for sparse ' +
        'changes or matrix for a dense grid. Use rowKey and columnKey exactly as the table ' +
        'reader returned them. Every exact cell is bound individually before confirmation; ' +
        'never invent row or column keys.',
      parameters: {
        type: 'object',
        properties: {
          values: {
            type: 'object',
            properties: {
              retail: { type: 'string' },
              declared: { type: 'string' },
              stock: { type: 'string' },
              weight: { type: 'string' },
              package: {
                type: 'array',
                items: { type: 'string' },
                minItems: 1,
                maxItems: 3,
              },
            },
            additionalProperties: false,
            description: 'Optional uniform values for supported base-SKU columns only.',
          },
          cells: {
            type: 'array',
            minItems: 1,
            description: 'Exact text cells. All cells must belong to one scanned table grid.',
            items: {
              type: 'object',
              properties: {
                rowKey: { type: 'string', description: 'Exact semantic row key returned by browser_table_scan.' },
                columnKey: { type: 'string', description: 'Exact semantic column key returned by browser_table_scan, e.g. country:美国.' },
                slot: { type: 'integer', minimum: 0, description: 'Zero-based text-input slot within the cell. Omit for ordinary single-input cells.' },
                value: { type: 'string', description: 'Exact value for this one cell.' },
              },
              required: ['rowKey', 'columnKey', 'value'],
              additionalProperties: false,
            },
          },
          matrix: {
            type: 'object',
            description: 'Compact exact binding for a dense table such as SKU by country price.',
            properties: {
              columnKeys: {
                type: 'array',
                minItems: 1,
                uniqueItems: true,
                items: { type: 'string' },
                description: 'Ordered semantic column keys returned by the table reader.',
              },
              rows: {
                type: 'array',
                minItems: 1,
                items: {
                  type: 'object',
                  properties: {
                    rowKey: { type: 'string', description: 'Exact semantic row key returned by the table reader.' },
                    values: {
                      type: 'array',
                      minItems: 1,
                      items: { type: 'string' },
                      description: 'Values in exactly the same order and count as matrix.columnKeys.',
                    },
                  },
                  required: ['rowKey', 'values'],
                  additionalProperties: false,
                },
              },
            },
            required: ['columnKeys', 'rows'],
            additionalProperties: false,
          },
          skipColumns: {
            type: 'array',
            items: { type: 'string' },
            description: 'Columns intentionally not handled, reported on the confirmation card and result.',
          },
          purpose: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: KNOWLEDGE_TOOL_NAME,
      description:
        "Read one of the user's knowledge documents by name. The names available are listed " +
        'for you each round; this returns the full text of one. Use it when the task turns on ' +
        'a rule the user has written down — pricing, category conventions — rather than ' +
        'guessing at it. Reading changes nothing and needs no approval.',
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
      name: FINISH_TOOL_NAME,
      description:
        'End the turn and tell the user the outcome. Use this when the task is done, when it ' +
        'cannot be done, or when you need something only they can supply. State what you ' +
        'observed on the page — not a status code.',
      parameters: {
        type: 'object',
        properties: {
          outcome: {
            type: 'string',
            enum: ['done', 'blocked'],
            description: '"done" if the page shows the task completed; "blocked" otherwise.',
          },
          summary: {
            type: 'string',
            description:
              'Plain language, for someone who does not read code. If blocked, name the step ' +
              'it stopped at and what the page shows now.',
          },
        },
        required: ['outcome', 'summary'],
        additionalProperties: false,
      },
    },
  },
];

const PRIVATE_CAPABILITY_TOOL_NAMES = new Set(
  INSTALLED_PAGE_CAPABILITIES.flatMap((capability) => (
    capability.operations.map((operation) => operation.tool)
  )),
);

const BASE_TOOLS = ALL_TOOLS.filter(
  (tool) => !PRIVATE_CAPABILITY_TOOL_NAMES.has(tool.function.name),
);

function toolsForInstalledCapability(
  capability: (typeof INSTALLED_PAGE_CAPABILITIES)[number],
): readonly ChatCompletionTool[] {
  const names = new Set(capability.operations.map((operation) => operation.tool));
  const tools = ALL_TOOLS.filter((tool) => names.has(tool.function.name));
  if (tools.length !== names.size) {
    const available = new Set(tools.map((tool) => tool.function.name));
    const missing = [...names].filter((name) => !available.has(name));
    throw new Error(`Capability ${capability.id} requests unsupported tools: ${missing.join(', ')}.`);
  }
  return tools;
}

/**
 * A trusted page capability discovered from a shipped filesystem artifact.
 * Page text can never add one: the artifact provides only validated metadata
 * and fixed programs loaded at startup.
 */
export interface PageCapability {
  readonly id: string;
  readonly version: string;
  readonly source: 'filesystem';
  readonly prompt: string;
  readonly tools: readonly ChatCompletionTool[];
  readonly operations: (typeof INSTALLED_PAGE_CAPABILITIES)[number]['operations'];
  readonly verifications: readonly CapabilityVerification[];
  readonly matches: (url: string) => boolean;
  readonly isActive: (url: string, channel: Channel, signal?: AbortSignal) => Promise<boolean>;
}

/** A capability set proved for one browser page generation. */
export interface ActiveCapabilitySet {
  readonly generation: number;
  readonly url: string;
  readonly capabilities: readonly PageCapability[];
  readonly toolNames: ReadonlySet<string>;
  readonly settling: boolean;
}

export type CapabilityResolution =
  | { readonly kind: 'resolved'; readonly active: ActiveCapabilitySet }
  | { readonly kind: 'reused'; readonly active: ActiveCapabilitySet }
  | { readonly kind: 'unavailable'; readonly active: ActiveCapabilitySet };

export interface CapabilityManagerDeps {
  readonly channel: Channel;
  readonly currentUrl: (signal?: AbortSignal) => Promise<string | undefined>;
}

/** All executable page capabilities discovered from the shipped artifact directory. */
export const PAGE_CAPABILITIES: readonly PageCapability[] = Object.freeze(
  INSTALLED_PAGE_CAPABILITIES.map((capability) => ({
    id: capability.id,
    version: capability.version,
    source: capability.source,
    prompt: capability.prompt,
    tools: toolsForInstalledCapability(capability),
    operations: capability.operations,
    verifications: capability.verifications,
    matches: capability.matches,
    isActive: capability.isActive,
  })),
);

/**
 * Page-scoped working memory for installed procedural capabilities.
 *
 * The model gets prompts and tools from one immutable set. A private tool call
 * made from that response consults the same set unless a navigation or write
 * advanced the page generation, in which case the manager resolves a new one.
 */
export class CapabilityManager {
  private generation = 0;
  private active: ActiveCapabilitySet | undefined;
  private stale = false;
  private settling = false;

  constructor(private readonly deps: CapabilityManagerDeps) {}

  async resolve(signal?: AbortSignal): Promise<CapabilityResolution> {
    let url: string | undefined;
    try {
      url = await this.deps.currentUrl(signal);
    } catch {
      return { kind: 'unavailable', active: this.emptySet() };
    }

    if (!url) return { kind: 'unavailable', active: this.emptySet() };
    if (this.active?.url === url && !this.stale) return { kind: 'reused', active: this.active };

    if (!this.stale) this.generation++;
    try {
      const capabilities = await activePageCapabilities(url, this.deps.channel, signal);
      const candidates = PAGE_CAPABILITIES.filter((capability) => capability.matches(url));
      const settling = capabilities.length < candidates.length;
      this.active = {
        generation: this.generation,
        url,
        capabilities,
        toolNames: new Set(capabilities.flatMap((capability) => (
          capability.tools.map((tool) => tool.function.name)
        ))),
        settling,
      };
      this.settling = settling;
      this.stale = false;
      return { kind: 'resolved', active: this.active };
    } catch {
      // An unavailable probe removes the affordance for this decision without
      // turning capability retrieval into a dependency of the browser loop.
      return { kind: 'unavailable', active: this.emptySet(url) };
    }
  }

  /** Invalidates the page working memory after a known navigation or write. */
  invalidate(): void {
    this.generation++;
    this.stale = true;
  }

  /** Record a browser outcome so the manager, not the kernel, owns invalidation policy. */
  observe(command: readonly string[], outcome: ChannelOutcome): void {
    if (outcome.kind !== 'ran') return;
    if (
      classify(command) === 'write'
      || changesBrowsingContext(command)
      || (this.settling && mayAdvancePageEvidence(command))
    ) this.invalidate();
  }

  /**
   * Reuses a response's active set while its generation is current; otherwise
   * refreshes once and admits the private tool only if its owner is still live.
   */
  async allows(
    disclosed: ActiveCapabilitySet,
    toolName: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const current = await this.resolve(signal);
    return current.active.toolNames.has(toolName)
      && (current.active === disclosed || current.active.generation !== disclosed.generation);
  }

  /**
   * Persist only an operation outcome that its artifact explicitly declares
   * verifiable. Failure to remember never interrupts the user's task.
   */
  async recordVerifiedOperation(
    capability: PageCapability,
    toolName: string,
    outcome: ChannelOutcome,
  ): Promise<void> {
    const operation = capability.operations.find((candidate) => candidate.tool === toolName);
    if (!operation) return;
    const experience = evaluateCapabilityOperation(capability, operation.name, outcome);
    if (!experience) return;
    try {
      await appendCapabilityExperience(experience);
      debugLog(
        `Capability experience recorded: ${experience.capability.id}@${experience.capability.version} `
        + `${experience.verification.operation} `
        + `${experience.verification.enumeratedRows}/${experience.verification.totalRows} read-only`,
      );
    } catch {
      // Experience is an accelerant. Losing one sample cannot break the task.
    }
  }

  private emptySet(url = ''): ActiveCapabilitySet {
    return { generation: this.generation, url, capabilities: [], toolNames: new Set(), settling: false };
  }
}

function changesBrowsingContext(command: readonly string[]): boolean {
  const verb = command[0];
  if (verb === 'tab') return command[1] === 'new' || command[1] === 'select';
  return verb === 'open' || verb === 'goto' || verb === 'navigate'
    || verb === 'back' || verb === 'forward' || verb === 'reload';
}

function mayAdvancePageEvidence(command: readonly string[]): boolean {
  const verb = command[0];
  return verb === 'snapshot' || verb === 'wait' || verb === 'scroll' || verb === 'scrollintoview';
}

/** Resolve the capability records whose independent page evidence is live now. */
export async function activePageCapabilities(
  url: string,
  channel: Channel,
  signal?: AbortSignal,
): Promise<readonly PageCapability[]> {
  const active: PageCapability[] = [];
  for (const capability of PAGE_CAPABILITIES) {
    if (!capability.matches(url)) continue;
    if (await capability.isActive(url, channel, signal)) active.push(capability);
  }
  return active;
}

/** Compose the model tool surface from the base channel and the active trusted records. */
export function toolsForCapabilities(capabilities: readonly PageCapability[]): ChatCompletionTool[] {
  return [...BASE_TOOLS, ...capabilities.flatMap((capability) => capability.tools)];
}

/** The capability whose private tool the model is attempting to invoke, if any. */
export function capabilityForTool(name: string): PageCapability | undefined {
  return PAGE_CAPABILITIES.find((capability) => (
    capability.tools.some((tool) => tool.function.name === name)
  ));
}
