import type { ChatCompletionTool } from 'openai/resources/chat/completions';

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

export const TOOLS: ChatCompletionTool[] = [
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
        'Run multiple browser writes with one approval. Pass an array of commands, each ' +
        'formatted as in the `browser` tool. The user sees one card covering all writes. ' +
        'Only fill, type, select, clear, and upload can be batched — these are the verbs ' +
        'proven not to restructure the page mid-batch. The first failure stops the batch. ' +
        'Use this when you have multiple values to fill on the same stable page: snapshot ' +
        'once, then batch-fill every field. Do NOT re-snapshot between batch items.',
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
