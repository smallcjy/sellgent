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
/** Ends the turn with an answer for the user. */
export const FINISH_TOOL_NAME = 'finish';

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
