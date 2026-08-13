/** 将旧 JSONL 数据源导入 SQLite 的结果。 */
export interface JsonlMigrationResult {
  sourcePresent: boolean;
  imported: number;
  existing: number;
  skipped: boolean;
}
