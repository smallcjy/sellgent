import { Session } from '../../harness/session/session.js';
import type { SessionStore } from '../../harness/session/sessionStore.js';
import { systemPrompt } from '../../harness/kernel/prompt.js';
import { bold, cyan, dim } from '../style.js';

/**
 * 显式选择并恢复一个完整用户回合。读取失败或取消时返回 undefined，调用方必须保留当前
 * Session 与其持久化绑定，不能先切换活动会话再尝试加载。
 */
export async function resumeSession(
  sessionStore: SessionStore | undefined,
  ask: (prompt: string) => Promise<string>,
): Promise<Session | undefined> {
  if (!sessionStore) {
    console.log(dim('\nSaved conversations are not available in this build.\n'));
    return undefined;
  }

  const sessions = (await sessionStore.list()).filter((session) => session.turnCount > 0);
  if (sessions.length === 0) {
    console.log(dim('\nThere are no saved conversations to resume.\n'));
    return undefined;
  }

  console.log(`\n${bold('Past conversations:')}`);
  for (const [index, saved] of sessions.entries()) {
    const name = saved.name || '(unnamed conversation)';
    console.log(`  ${cyan(String(index + 1))}  ${formatSessionTime(saved.lastActiveAt)}  ${saved.turnCount} turns  ${name}`);
  }

  const answer = (await ask('Select a conversation number, or press Enter to cancel: ')).trim();
  if (answer === '') {
    console.log(dim('\nResume cancelled.\n'));
    return undefined;
  }

  const selectedIndex = Number(answer) - 1;
  if (!Number.isInteger(selectedIndex) || selectedIndex < 0 || selectedIndex >= sessions.length) {
    console.log(dim('\nThat is not a conversation in the list.\n'));
    return undefined;
  }

  const selected = sessions[selectedIndex]!;
  const messages = await sessionStore.loadById(selected.id);
  if (!messages) {
    console.log(dim('\nThat conversation could not be read. The current conversation is unchanged.\n'));
    return undefined;
  }

  const resumed = Session.restore(systemPrompt(), messages);
  console.log(dim(`\nResumed "${selected.name || 'unnamed conversation'}" (${resumed.turnCount()} turns).\n`));
  return resumed;
}

function formatSessionTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toISOString().slice(0, 16).replace('T', ' ');
}
