/** One tool call requested by the model. Part of the LLM wire protocol, not the kernel. */
export interface ToolCall {
  /** OpenAI tool call id; results must be written back against it. */
  id: string;
  /** Tool name. */
  name: string;
  /** Raw argument string as emitted by the model (JSON text, possibly malformed). */
  rawArguments: string;
}
