/** The page state Memory needs for scoping and validating recalled evidence. */
export interface PageMemoryContext {
  currentUrl(signal?: AbortSignal): Promise<string>;
  structure(signal?: AbortSignal): Promise<{ text: string }>;
}
