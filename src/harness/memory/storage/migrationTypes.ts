/** Result of importing the legacy JSONL source into SQLite. */
export interface JsonlMigrationResult {
  sourcePresent: boolean;
  imported: number;
  existing: number;
  skipped: boolean;
}

