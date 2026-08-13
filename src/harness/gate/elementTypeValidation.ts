/**
 * 在确认卡出现前校验写入动词与元素角色是否相容，避免把文本写入下拉框等无效目标。
 * 只有已解析出的明确冲突才拒绝；角色探测失败表示未知，不能作为拒绝依据。
 */

import type { Perception } from '../perception/perception.js';
import { debugLog } from '../../runtime/logging/debug.js';

export type ValidationResult =
  | { valid: true }
  | { valid: false; reason: string; suggestions?: string[] };

/** 会向元素输入自由文本的动词。 */
const TEXT_ENTRY_VERBS = new Set(['fill', 'type']);

/**
 * 可接受自由文本的角色。`combobox` 即使可能可编辑也刻意排除，因为 ARIA role 无法证明
 * 存在文本输入；安全失败方向是让模型改用 `select` 重新观察。
 */
const TEXT_ENTRY_ROLES = new Set(['textbox', 'searchbox', 'textarea', 'input', 'spinbutton']);

/** 从固定集合选择值的角色 */
const SELECTION_ROLES = new Set([
  'combobox',
  'select',
  'listbox',
  'option',
  'menu',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'radio',
  'radiogroup',
  'checkbox',
  'switch',
  'slider',
  'tab',
]);

/** 模型可使用的两种元素引用形式。 */
const REF_PATTERN = /^@?e\d+$/;

/**
 * 校验文本输入命令的目标角色。非 ref、非文本动词或无法解析角色时保持放行，避免将探测
 * 故障误判为页面不允许操作。
 */
export async function validateElementType(
  command: readonly string[],
  perception: Perception,
  signal?: AbortSignal,
): Promise<ValidationResult> {
  const verb = command[0];
  const target = command[1];

  if (!verb || !TEXT_ENTRY_VERBS.has(verb)) return { valid: true };
  if (!target?.trim() || !REF_PATTERN.test(target.trim())) return { valid: true };

  const description = await perception.describe(target, signal);
  const role = description?.role?.toLowerCase();

  if (!role) {
    // 未解析到角色不是冲突；保留诊断以区分“校验通过”和“校验器未获得事实”。
    debugLog(`[elementType] role unresolved for ${target}; ${verb} passed unchecked`);
    return { valid: true };
  }

  if (SELECTION_ROLES.has(role)) {
    // 下拉框标签可能只是当前值，因此仅以 reads 呈现，不声称它是元素名称。
    const label = description?.label;
    const reads = label && label.toLowerCase() !== role ? ` (reads "${label}")` : '';
    return {
      valid: false,
      reason:
        `${target} is ${article(role)} ${role}${reads}, not a text field, so "${verb}" cannot ` +
        `enter text there. ${capitalize(article(role))} ${role} only accepts one of its ` +
        `existing options.`,
      suggestions: [
        `To choose an option: ["select", "${target}", "<option text>"] — or ["click", "${target}"], ` +
          `then snapshot and click the option you want.`,
        `To enter free text: it belongs in a different element. Take ["snapshot", "-i"] and look for ` +
          `a textbox — on a form row these sit side by side, and the text field is usually the ` +
          `one after the dropdown.`,
      ],
    };
  }

  if (!TEXT_ENTRY_ROLES.has(role)) {
    debugLog(`[elementType] ${verb} at unlisted role "${role}" for ${target}; allowed`);
  }

  return { valid: true };
}

/**
 * 尽力列出当前页面的文本字段，为拒绝结果提供可行动的替代目标。解析失败只省略建议，
 * 不撤销已经由元素角色证明的拒绝。
 */
export async function findNearbyTextboxes(
  perception: Perception,
  signal?: AbortSignal,
  limit = 6,
): Promise<string[]> {
  try {
    const observation = await perception.structure(signal);
    const refs = parseRefs(observation.text);

    const found: string[] = [];
    for (const [ref, entry] of refs) {
      const role = entry.role?.toLowerCase();
      if (!role || !TEXT_ENTRY_ROLES.has(role)) continue;
      found.push(entry.name ? `@${ref} — ${role} "${entry.name}"` : `@${ref} — ${role}`);
      if (found.length >= limit) break;
    }
    return found;
  } catch {
    return [];
  }
}

/** 为模型读取的英文拒绝文案选择不定冠词。 */
function article(word: string): string {
  return /^[aeiou]/i.test(word) ? 'an' : 'a';
}

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/**
 * 从 JSON envelope 或渲染文本中解析 ref 映射，隔离 `read` 与 `probe` 的传输格式差异。
 */
function parseRefs(
  text: string,
): Map<string, { role?: string; name?: string }> {
  const out = new Map<string, { role?: string; name?: string }>();
  if (!text) return out;

  const start = text.indexOf('{');
  if (start !== -1) {
    try {
      const parsed = JSON.parse(text.slice(start)) as {
        data?: { refs?: Record<string, { name?: unknown; role?: unknown }> };
      };
      const refs = parsed?.data?.refs;
      if (refs) {
        for (const [ref, entry] of Object.entries(refs)) {
          out.set(ref, {
            ...(typeof entry.role === 'string' ? { role: entry.role } : {}),
            ...(typeof entry.name === 'string' && entry.name.trim()
              ? { name: entry.name.trim() }
              : {}),
          });
        }
        return out;
      }
    } catch {
      // 非 JSON envelope 时继续按渲染文本解析。
    }
  }

  // 渲染文本允许 ref 前存在其他属性，也允许元素没有 accessible name。
  for (const line of text.split('\n')) {
    const match = /^\s*-?\s*([a-zA-Z]+)\s*(?:"((?:[^"\\]|\\.)*)")?[^\[]*\[[^\]]*\bref=(e\d+)\b/.exec(
      line,
    );
    if (!match) continue;
    const [, role, name, ref] = match;
    out.set(ref!, {
      ...(role ? { role } : {}),
      ...(name?.trim() ? { name: name.replace(/\\(.)/g, '$1').trim() } : {}),
    });
  }
  return out;
}
