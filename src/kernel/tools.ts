import type { ChatCompletionTool } from 'openai/resources/chat/completions';
import type { ChannelOutcome } from '../channel/channel.js';
import { classify } from '../channel/verbs.js';
import {
  appendCapabilityExperience,
  evaluateCapabilityOperation,
  FilesystemCapabilityRegistry,
  type CapabilityLoadDiagnostic,
  type CapabilityOperation,
  type CapabilityRegistry,
  type CapabilityRegistrySnapshot,
  type InstalledPageCapability,
} from '../perception/capabilities.js';
import type { CapabilityRuntime } from '../capability/runtime.js';
import { debugLog } from '../logging/debug.js';

/**
 * The tool surface the model sees: one browser channel, bounded semantic
 * reads, a few stable interaction shapes, and finishing.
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
 * A dedicated tool, and the argument for it is the same one that admitted
 * semantic reads: it is O(1), not O(N). This does not wrap a browser capability —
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
/** Ends the turn with an answer for the user. */
export const FINISH_TOOL_NAME = 'finish';
/** Finds scoped memory and knowledge by meaning, without requiring a document name. */
export const RETRIEVE_EVIDENCE_TOOL_NAME = 'retrieve_evidence';
/**
 * Reads one of the user's knowledge documents by name.
 *
 * A dedicated semantic tool, added knowingly. The argument above for collapsing six tools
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
      name: BROWSER_BATCH_TOOL_NAME,
      description:
        'Run multiple writes to stable controls with one approval. Pass an array ' +
        'of commands formatted as in the `browser` tool. The user sees one card covering all ' +
        'writes. Only fill, type, select, clear, and upload can be batched; the first failure ' +
        'stops the batch. For a repeated or virtualized control surface, use an active page ' +
        'capability when one is available instead of binding transient snapshot refs.',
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

const BASE_TOOLS = ALL_TOOLS;
const PAGE_CAPABILITY_REGISTRY: CapabilityRegistry = new FilesystemCapabilityRegistry(
  undefined,
  new Set(BASE_TOOLS.map((tool) => tool.function.name)),
);

function toolsForInstalledCapability(
  capability: InstalledPageCapability,
): readonly ChatCompletionTool[] {
  return capability.operations.map((operation) => toolForOperation(operation));
}

function toolForOperation(operation: CapabilityOperation): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: operation.tool.name,
      description: operation.tool.description,
      parameters: operation.tool.parameters as ChatCompletionTool['function']['parameters'],
    },
  };
}

/**
 * A trusted page capability discovered from a shipped filesystem artifact.
 * Page text can never add one: the artifact provides only validated metadata
 * and fixed programs loaded from the trusted local directory.
 */
export type PageCapability = InstalledPageCapability;

/** A capability set proved for one browser page generation. */
export interface ActiveCapabilitySet {
  readonly generation: number;
  readonly registryGeneration: number;
  readonly url: string;
  readonly capabilities: readonly PageCapability[];
  readonly toolNames: ReadonlySet<string>;
  readonly diagnostics: readonly CapabilityLoadDiagnostic[];
  readonly settling: boolean;
}

export type CapabilityResolution =
  | { readonly kind: 'resolved'; readonly active: ActiveCapabilitySet }
  | { readonly kind: 'reused'; readonly active: ActiveCapabilitySet }
  | { readonly kind: 'unavailable'; readonly active: ActiveCapabilitySet };

export interface CapabilityManagerDeps {
  readonly runtime: CapabilityRuntime;
  readonly currentUrl: (signal?: AbortSignal) => Promise<string | undefined>;
  readonly registry?: CapabilityRegistry;
}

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
  private readonly registry: CapabilityRegistry;

  constructor(private readonly deps: CapabilityManagerDeps) {
    this.registry = deps.registry ?? PAGE_CAPABILITY_REGISTRY;
  }

  async resolve(signal?: AbortSignal): Promise<CapabilityResolution> {
    const registry = this.registry.refresh();
    let url: string | undefined;
    try {
      url = await this.deps.currentUrl(signal);
    } catch {
      return { kind: 'unavailable', active: this.emptySet('', registry) };
    }

    if (!url) return { kind: 'unavailable', active: this.emptySet('', registry) };
    if (
      this.active?.url === url
      && this.active.registryGeneration === registry.generation
      && !this.stale
    ) return { kind: 'reused', active: this.active };

    if (!this.stale) this.generation++;
    try {
      const capabilities = await activePageCapabilities(
        url,
        registry.capabilities,
        this.deps.runtime,
        signal,
      );
      const candidates = registry.capabilities.filter((capability) => capability.matches(url));
      const settling = capabilities.length < candidates.length;
      this.active = {
        generation: this.generation,
        registryGeneration: registry.generation,
        url,
        capabilities,
        toolNames: new Set(capabilities.flatMap((capability) => (
          capability.operations.map((operation) => operation.tool.name)
        ))),
        diagnostics: registry.diagnostics,
        settling,
      };
      this.settling = settling;
      this.stale = false;
      return { kind: 'resolved', active: this.active };
    } catch {
      // An unavailable probe removes the affordance for this decision without
      // turning capability retrieval into a dependency of the browser loop.
      return { kind: 'unavailable', active: this.emptySet(url, registry) };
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
    const disclosedCapability = capabilityForTool(toolName, disclosed.capabilities);
    const currentCapability = capabilityForTool(toolName, current.active.capabilities);
    return disclosedCapability !== undefined
      && currentCapability !== undefined
      && currentCapability.id === disclosedCapability.id
      && currentCapability.fingerprint === disclosedCapability.fingerprint;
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
    const operation = capability.operations.find((candidate) => candidate.tool.name === toolName);
    if (!operation) return;
    const experience = evaluateCapabilityOperation(capability, operation.name, outcome);
    if (!experience) return;
    try {
      await appendCapabilityExperience(experience);
      debugLog(
        `Capability experience recorded: ${experience.capability.id}#${experience.capability.fingerprint.slice(0, 12)} `
        + `${experience.verification.operation} read-only`,
      );
    } catch {
      // Experience is an accelerant. Losing one sample cannot break the task.
    }
  }

  private emptySet(url: string, registry: CapabilityRegistrySnapshot): ActiveCapabilitySet {
    return {
      generation: this.generation,
      registryGeneration: registry.generation,
      url,
      capabilities: [],
      toolNames: new Set(),
      diagnostics: registry.diagnostics,
      settling: false,
    };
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
  capabilities: readonly PageCapability[],
  runtime: CapabilityRuntime,
  signal?: AbortSignal,
): Promise<readonly PageCapability[]> {
  const active: PageCapability[] = [];
  for (const capability of capabilities) {
    if (!capability.matches(url)) continue;
    try {
      if (await runtime.isActive(capability, signal)) active.push(capability);
    } catch {
      // One faulty probe removes only its own affordance for this round.
    }
  }
  return active;
}

/** Compose the model tool surface from the base channel and the active trusted records. */
export function toolsForCapabilities(capabilities: readonly PageCapability[]): ChatCompletionTool[] {
  return [...BASE_TOOLS, ...capabilities.flatMap((capability) => toolsForInstalledCapability(capability))];
}

/** The capability whose private tool the model is attempting to invoke, if any. */
export function capabilityForTool(
  name: string,
  capabilities: readonly PageCapability[],
): PageCapability | undefined {
  return capabilities.find((capability) => (
    capability.operations.some((operation) => operation.tool.name === name)
  ));
}
