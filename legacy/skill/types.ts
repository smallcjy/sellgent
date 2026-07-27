/**
 * Skill execution engine core types (v0.7.0 CP1).
 *
 * Skill = goal definition + constraints + domain knowledge.
 * NOT a fixed step sequence, but a target-driven execution spec.
 */

/**
 * Skill definition loaded from YAML.
 *
 * Specifies what the agent should achieve (goal), where it operates (page_hints),
 * and what constraints apply (confirmation requirements, forbidden actions).
 */
export interface SkillDefinition {
  /** Skill identifier (unique within a skill set). */
  name: string;

  /**
   * Natural language objective (NOT a step sequence).
   * Example: "Submit the product form with provided data"
   * Anti-example: "Step 1: click button, Step 2: fill form"
   */
  goal: string;

  /** Page context hints to help agent understand where it operates. */
  page_hints: {
    /** URL pattern with wildcard support (e.g., "https://example.com/products/*"). */
    url_pattern: string;

    /** Optional key elements to help agent recognize the page. */
    key_elements?: Array<{
      /** Human-readable description (e.g., "Submit button"). */
      description: string;
      /** Natural-language semantic hint; locator expressions are forbidden. */
      hint: string;
    }>;
  };

  /** Operational constraints (confirmation gates, forbidden actions). */
  constraints: {
    /** Operation types requiring human confirmation (e.g., ["click_submit", "fill_price"]). */
    require_confirmation?: string[];
    /** Operation types forbidden by policy (e.g., ["navigate_away"]). */
    forbidden_actions?: string[];
    /** Typed semantic placeholders. Runtime values are never persisted in a Skill. */
    runtime_inputs?: RuntimeInputSpec[];
  };
}

/** A runtime value that a Skill may request through a separate ephemeral channel. */
export interface RuntimeInputSpec {
  name: string;
  purpose: string;
  sensitivity: 'ordinary' | 'personal_or_business';
}

/**
 * Result of a skill execution session.
 *
 * Captures success/failure, termination reason, execution trace,
 * and optional error details.
 */
export interface SkillResult {
  /** Whether the goal was achieved. */
  success: boolean;

  /** Why the execution terminated. */
  reason: 'goal_achieved' | 'target_not_achieved' | 'failed' | 'error' | 'unknown' | 'recovery_required';

  /** Number of decision-execution rounds performed. */
  rounds: number;

  /** Full execution history (chronological trace). */
  history: ExecutionStep[];

  /** Error message if reason === 'error'. */
  error?: string;
  /** A target correction created a revised authoring candidate; the old action was not executed. */
  authoring?: { status: 'candidate_ready' | 'clarifying' | 'failed'; candidateId?: string; revision?: number; preview?: string; message?: string; reason?: string };
}

/**
 * Single decision-execution step in the skill execution loop.
 *
 * Records what the agent decided to do, what tool it called,
 * and what the result was.
 */
export interface ExecutionStep {
  /** Round number (1-indexed). */
  round: number;

  /** Page URL at the time of decision. */
  pageUrl: string;

  /** Agent's decision for this round. */
  decision: {
    /** Tool to invoke. */
    toolName: string;
    /** Tool arguments. */
    args: any;
    /** Optional reasoning (if LLM provided explanation). */
    reasoning?: string;
  };

  /** Execution result. */
  result: {
    /** Whether tool execution succeeded. */
    success: boolean;
    /** Error message if failed. */
    error?: string;
  };

  /** Timestamp (ms since epoch). */
  timestamp: number;
}
