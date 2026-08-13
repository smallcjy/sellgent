import type { MemoryEntry } from './memoryStore.js';

/** 忽略大小写和首尾空白比较 Memory 文本。 */
export function normalizeMemoryText(text: string): string {
  return text.trim().toLowerCase();
}

/**
 * 根据成功/失败历史判断是否召回。使用不足三次的新 Memory 需要获得验证机会；已有足够
 * 样本且失败率超过 50% 时过滤，避免持续注入弊大于利的内容。
 */
export function shouldRecallMemory(entry: MemoryEntry): boolean {
  const success = entry.successCount ?? 0;
  const failure = entry.failureCount ?? 0;
  const total = success + failure;

  if (total < 3) return true; // New memory, give it chances
  const failureRate = failure / total;
  return failureRate < 0.5; // Stop recalling if it fails more than it succeeds
}

/** 记录必须包含召回所依赖的字段，否则不可使用。 */
export function isValidMemoryEntry(entry: MemoryEntry): boolean {
  const base =
    typeof entry?.id === 'string' &&
    typeof entry?.text === 'string' &&
    entry.text.trim() !== '' &&
    typeof entry?.origin === 'string' &&
    (entry.kind === 'site_knowledge' ||
      entry.kind === 'working_strategy' ||
      entry.kind === 'route') &&
    typeof entry?.learnedAt === 'string';
  if (!base) return false;

  // 无 landmark 的 route 无法检查过期；手改或半写记录必须直接丢弃，不能当作永久有效。
  if (entry.kind === 'route') {
    const r = entry.route;
    return (
      !!r &&
      typeof r.goal === 'string' &&
      r.goal.trim() !== '' &&
      typeof r.path === 'string' &&
      r.path.trim() !== '' &&
      typeof r.capturedAt === 'string' &&
      Array.isArray(r.landmarks) &&
      r.landmarks.length > 0 &&
      r.landmarks.every(
        (l) => typeof l?.role === 'string' && typeof l?.name === 'string' && l.name.trim() !== '',
      )
    );
  }
  return true;
}
