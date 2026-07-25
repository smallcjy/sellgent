// agent-browser CLI interaction types (v0.6.0)

/**
 * Result returned by agent-browser commands (unified shape for all commands).
 *
 * All commands (open/snapshot/click/fill/eval/close) return this structure:
 * - success: true indicates browser-level command execution succeeded
 * - success: false indicates browser-level failure (timeout, element not found, etc.)
 *
 * Business-level success (e.g., "did the price update work?") is determined by
 * interpreting the data field, not by this success flag.
 */
export interface BrowserResult {
  /** Whether the browser command executed successfully (browser-level, not business-level). */
  success: boolean;

  /** Data returned by the command (e.g., BrowserSnapshot for snapshot, empty object for close). */
  data?: any;

  /** Error message if command failed (e.g., "timeout", "element not found"). */
  error?: string;
}

/**
 * Page snapshot returned by the snapshot command.
 *
 * Represents the accessibility tree of the current page in simplified form,
 * suitable for LLM understanding and element location.
 */
export interface BrowserSnapshot {
  /** Current page origin (protocol + host). Legacy snapshots may omit this when url is present. */
  origin?: string;

  /** Current page URL and title when supplied by the managed observer. */
  url?: string;
  title?: string;

  /** Redacted visible/accessibility text supplied by managed observation. */
  text?: readonly string[];

  /** Element references map (ref id -> node). */
  refs: Record<string, SnapshotNode>;

  /** Lifecycle metadata (browser launch/restore status). */
  lifecycle?: {
    effectiveLaunch?: {
      browserLaunched: boolean;
      engine: string;
      launchHash: number;
    };
    launched: boolean;
    relaunchedBrowser: boolean;
    restartedBackground: boolean;
    restoreStatus: string;
    reused: boolean;
    saveStatus: string;
  };
}

/**
 * Single node in the accessibility tree.
 *
 * Used by agent-browser snapshot output to describe interactive elements.
 * The ref field is used by click/fill commands to target specific elements.
 */
export interface SnapshotNode {
  /** ARIA role (e.g., "button", "textbox", "link"). */
  role: string;

  /** Accessible name (button text, input label, link text). */
  name?: string;

  /** Current value (input content, select option). */
  value?: string;

  /** Bounding box [x, y, width, height] in CSS pixels (only with --boxes flag). */
  box?: [number, number, number, number];
}
