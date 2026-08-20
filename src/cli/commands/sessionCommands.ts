import { Session } from '../../harness/session/session.js';
import type { SessionStore } from '../../harness/session/sessionStore.js';
import type {
  DurableRunMeta,
  RunStore,
} from '../../harness/durable/run.js';
import { systemPrompt } from '../../harness/kernel/prompt.js';
import { bold, cyan, dim } from '../style.js';

/** `/resume` 选择的 Session，以及可选的 active Run。 */
export type ResumeSelection = {
  session: Session;
  sessionId: string;
  runId?: string;
};

/**
 * 显式选择历史 Session 或 active Run。读取失败或取消时返回 undefined，调用方必须保留
 * 当前 Session 与持久化绑定，不能先切换活动会话再尝试加载。
 */
export async function resumeSession(
  sessionStore: SessionStore | undefined,
  runStore: RunStore | undefined,
  ask: (prompt: string) => Promise<string>,
): Promise<ResumeSelection | undefined> {
  if (!sessionStore) {
    console.log(dim('\nSaved conversations are not available in this build.\n'));
    return undefined;
  }

  let activeRuns: DurableRunMeta[];
  try {
    activeRuns = runStore ? await runStore.listActive() : [];
  } catch {
    console.log(dim('\nInterrupted tasks could not be read. The current conversation is unchanged.\n'));
    return undefined;
  }
  const activeSessionIds = new Set(activeRuns.map((run) => run.sessionId));
  const sessions = (await sessionStore.list()).filter(
    (session) => session.turnCount > 0 && !activeSessionIds.has(session.id),
  );
  if (activeRuns.length === 0 && sessions.length === 0) {
    console.log(dim('\nThere are no saved conversations to resume.\n'));
    return undefined;
  }

  let option = 1;
  if (activeRuns.length > 0) {
    console.log(`\n${bold('Interrupted tasks:')}`);
    for (const run of activeRuns) {
      console.log(
        `  ${cyan(String(option++))}  ${formatSessionTime(run.updatedAt)}  `
        + `${run.wait?.kind === 'approval'
          ? 'waiting for approval'
          : run.wait?.kind === 'user_input'
            ? 'waiting for input'
            : `round ${run.round}`}  `
        + displayInstruction(run),
      );
    }
  }
  if (sessions.length > 0) console.log(`\n${bold('Past conversations:')}`);
  for (const saved of sessions) {
    const name = saved.name || '(unnamed conversation)';
    console.log(`  ${cyan(String(option++))}  ${formatSessionTime(saved.lastActiveAt)}  ${saved.turnCount} turns  ${name}`);
  }

  const answer = (await ask('Select a conversation number, or press Enter to cancel: ')).trim();
  if (answer === '') {
    console.log(dim('\nResume cancelled.\n'));
    return undefined;
  }

  const selectedIndex = Number(answer) - 1;
  const total = activeRuns.length + sessions.length;
  if (!Number.isInteger(selectedIndex) || selectedIndex < 0 || selectedIndex >= total) {
    console.log(dim('\nThat is not a conversation in the list.\n'));
    return undefined;
  }

  if (selectedIndex < activeRuns.length) {
    const selected = activeRuns[selectedIndex]!;
    const messages = await sessionStore.loadById(selected.sessionId, selected.id);
    if (!messages) {
      console.log(dim('\nThat interrupted task could not be read. The current conversation is unchanged.\n'));
      return undefined;
    }
    return {
      session: Session.restore(systemPrompt(), messages),
      sessionId: selected.sessionId,
      runId: selected.id,
    };
  }

  const selected = sessions[selectedIndex - activeRuns.length]!;
  const messages = await sessionStore.loadById(selected.id);
  if (!messages) {
    console.log(dim('\nThat conversation could not be read. The current conversation is unchanged.\n'));
    return undefined;
  }

  const resumed = Session.restore(systemPrompt(), messages);
  console.log(dim(`\nResumed "${selected.name || 'unnamed conversation'}" (${resumed.turnCount()} turns).\n`));
  return { session: resumed, sessionId: selected.id };
}

function displayInstruction(run: DurableRunMeta): string {
  const singleLine = run.instruction.replace(/\s+/g, ' ').trim();
  return singleLine.length > 60 ? `${singleLine.slice(0, 60)}…` : singleLine;
}

function formatSessionTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toISOString().slice(0, 16).replace('T', ' ');
}
