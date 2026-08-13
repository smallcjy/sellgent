/**
 * route 不能只按 origin 召回：同一站点可能同时存在上架、退款、改库存等多条路径，必须继续
 * 匹配用户目标。本地 route 语料很小时采用确定性词重叠，并且只返回一条或不返回；误召回会
 * 给真实账号一张错误地图，漏召回则只是让 Agent 重新探索，两种代价并不对称。
 */

import type { MemoryEntry } from '../storage/memoryStore.js';

/**
 * 请求必须覆盖的目标实词比例。阈值刻意偏高，使边界情况倾向漏召回而非误召回；前者只增加
 * 一次页面探索，后者可能让 Agent 在真实账号上沿错误路径行动。
 */
const MIN_SCORE = 0.4;

/**
 * 不携带目标区分度的停用词。列表刻意保持短小，只排除会抬高所有候选分数的通用词。
 */
const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'to', 'of', 'in', 'on', 'at', 'for', 'with',
  'from', 'by', 'as', 'is', 'are', 'be', 'it', 'this', 'that', 'then',
  'do', 'does', 'my', 'me', 'i', 'please', 'help', 'want', 'need', 'can', 'you',
  '的', '了', '我', '把', '给', '帮', '要', '在', '和', '与', '并', '个', '下', '一',
]);

/**
 * 将文本拆成可比较 token。拉丁字母和数字保留完整词，CJK 按单字切分；后者会产生部分误中，
 * 但对当前小型 route 语料足够确定，也避免为了有限语料引入分词依赖。
 */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  // 拉丁字母/数字连续片段，或单个 CJK 字符。
  const pattern = /[a-z0-9]+|[一-鿿]/gi;
  for (const match of text.toLowerCase().matchAll(pattern)) {
    const token = match[0];
    if (token.length === 1 && /[a-z0-9]/i.test(token)) continue; // 单个拉丁字符通常没有检索意义。
    if (STOPWORDS.has(token)) continue;
    out.push(token);
  }
  return out;
}

/**
 * 计算请求对已存目标的覆盖率，范围为 0–1。分母使用目标 token，而非请求 token：请求会携带
 * “改为 5499”等本轮具体值，route 目标刻意不保存这些值，不能因此被降低匹配分数。
 */
export function goalScore(request: string, goal: string): number {
  const goalTokens = new Set(tokenize(goal));
  if (goalTokens.size === 0) return 0;

  const requestTokens = new Set(tokenize(request));
  let hits = 0;
  for (const token of goalTokens) {
    if (requestTokens.has(token)) hits++;
  }
  return hits / goalTokens.size;
}

/**
 * 返回唯一最佳 route；没有候选达到阈值时返回 undefined。不给模型一组相互竞争的地图；
 * 同分时依赖 Store 的最新优先顺序，使重新教授的 landmark 优先于旧记录。
 */
export function bestRoute(
  request: string,
  candidates: readonly MemoryEntry[],
): { entry: MemoryEntry; score: number } | undefined {
  let best: { entry: MemoryEntry; score: number } | undefined;

  for (const entry of candidates) {
    const goal = entry.route?.goal;
    if (!goal) continue;
    const score = goalScore(request, goal);
    if (score < MIN_SCORE) continue;
    if (!best || score > best.score) best = { entry, score };
  }

  return best;
}
