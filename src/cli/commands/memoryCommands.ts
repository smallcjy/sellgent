import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { Session } from '../../harness/session/session.js';
import type { SessionStore } from '../../harness/session/sessionStore.js';
import type { TemplateStore } from '../../harness/memory/knowledge/templateStore.js';
import type { MemoryStore } from '../../harness/memory/storage/memoryStore.js';
import type { LlmClient } from '../../runtime/llm/types.js';
import { bold, cyan, dim, gray, green, glyph, yellow } from '../style.js';

export interface TemplateContext {
  name: string;
  data: string;
}

export interface MemoryCommandDeps {
  memory?: MemoryStore;
  templateStore?: TemplateStore;
  llm?: LlmClient;
  account?: string;
  session?: Session;
  sessionStore?: SessionStore;
  contextBudget: number;
  charsPerToken: number;
  ask(prompt: string): Promise<string>;
  signal?: AbortSignal;
}

/**
 * 处理 `/memory` 命令族并报告是否已消费输入。
 * Memory 不可用也视为已处理，避免同一命令继续落入模板或 Agent 执行路径。
 */
export async function handleMemoryCommand(
  instruction: string,
  deps: MemoryCommandDeps,
): Promise<boolean> {
  if (!instruction.startsWith('/memory')) return false;
  const memory = deps.memory;
  if (!memory) {
    console.log(dim('\nMemory is not available in this build.'));
    return true;
  }

  const arg = instruction.slice('/memory'.length).trim();
  if (arg === 'sessions') {
    await listSessions(deps.sessionStore);
    return true;
  }
  if (arg === 'template' || arg.startsWith('template ')) {
    await createTemplate(arg.slice('template'.length).trim(), deps);
    return true;
  }
  if (arg.startsWith('forget ')) {
    const id = arg.slice('forget '.length).trim();
    if (!id) {
      console.log(dim('\nUsage: /memory forget <id>'));
      return true;
    }
    const deleted = await memory.forget(id);
    console.log(dim(deleted ? `\nForgot memory ${id}.` : `\nMemory ${id} not found.`));
    return true;
  }
  if (arg === '' || arg === 'list') {
    await listMemories(memory);
    return true;
  }

  console.log(dim('\nUsage: /memory [list] | /memory forget <id> | /memory template [session-id] | /memory sessions\n'));
  return true;
}

export async function resolveTemplateInvocation(
  instruction: string,
  deps: Pick<MemoryCommandDeps, 'templateStore' | 'account'>,
): Promise<TemplateContext | undefined> {
  const parsed = parseTemplateInvocation(instruction);
  const name = parsed?.name ?? instruction.slice(1).split(/\s/)[0]!;
  if (!(await templateExists(name, deps.templateStore, deps.account))) {
    await reportUnknownCommand(name, deps.templateStore, deps.account);
    return undefined;
  }
  if (!parsed || !parsed.ok) {
    console.log(dim(`\n${parsed?.reason ?? 'Could not read that command.'}\n`));
    return undefined;
  }
  return { name: parsed.name, data: parsed.data };
}

async function listMemories(memory: MemoryStore): Promise<void> {
  const entries = await memory.all();
  if (entries.length === 0) {
    console.log(dim('\nNo memories stored yet.'));
    return;
  }

  console.log('');
  for (const entry of entries) {
    const kindLabel = entry.kind === 'site_knowledge'
      ? cyan('site')
      : entry.kind === 'route'
        ? yellow('route')
        : gray('strategy');
    const accountSuffix = entry.account ? dim(` · ${entry.account.split(/[/\\]/).pop()}`) : '';
    const timesSuffix = entry.timesSeen > 1 ? dim(` ×${entry.timesSeen}`) : '';
    console.log(`  ${green(glyph.bullet)} ${dim(entry.id.slice(0, 8))}  ${kindLabel}  ${dim(safeHostname(entry.origin))}${accountSuffix}${timesSuffix}`);
    if (entry.route) {
      console.log(`    ${bold(entry.route.goal)}`);
      console.log(`    ${entry.route.path}`);
      console.log(dim(`    landmarks: ${entry.route.landmarks.map((landmark) => `${landmark.role} "${landmark.name}"`).join(', ')}`));
    } else {
      console.log(`    ${entry.text}`);
      if (entry.trigger) console.log(dim(`    ← ${entry.trigger}`));
    }
    console.log('');
  }
  console.log(dim(`  ${entries.length} ${entries.length === 1 ? 'memory' : 'memories'}.`));
  console.log(dim('  Delete one with /memory forget <id>.\n'));
}

async function listSessions(sessionStore: SessionStore | undefined): Promise<void> {
  if (!sessionStore) {
    console.log(dim('\nSession history is not available in this build.\n'));
    return;
  }
  const sessions = await sessionStore.list();
  if (sessions.length === 0) {
    console.log(dim('\nNo past sessions.\n'));
    return;
  }
  console.log('');
  for (const session of sessions) {
    const when = session.lastActiveAt.slice(0, 16).replace('T', ' ');
    console.log(`  ${green(glyph.bullet)} ${dim(session.id.slice(0, 8))}  ${bold(session.name)}  ${dim(`${session.turnCount} turns · ${when}`)}`);
  }
  console.log(dim('\n  Template one with /memory template <id>.\n'));
}

/**
 * 从当前或指定历史 Session 蒸馏模板。先在预算内压缩 transcript，再要求模型给出可验证
 * 的模板候选；询问最终名称后写入 TemplateStore。
 */
async function createTemplate(sessionId: string, deps: MemoryCommandDeps): Promise<void> {
  if (!deps.templateStore || !deps.llm || !deps.account) {
    console.log(dim('\nTemplate creation requires template store, LLM, and account.\n'));
    return;
  }
  const messages = await messagesToTemplate(sessionId, deps.session, deps.sessionStore);
  if (!messages) return;

  const { compressTranscript } = await import('../../harness/memory/distillation/transcript.js');
  const { distillTemplate } = await import('../../harness/memory/distillation/template.js');
  // 蒸馏器还要注入自己的 Prompt 并生成模板，因此 transcript 最多占用半个回合预算。
  const compressed = compressTranscript(messages, {
    budget: Math.floor(deps.contextBudget / 2),
    charsPerToken: deps.charsPerToken,
  });
  if (!compressed.text.trim()) {
    console.log(dim('\nThat session has nothing in it to template.\n'));
    return;
  }
  if (!compressed.origin) {
    console.log(dim('\nCannot tell which site that session worked on, so there is'));
    console.log(dim('nowhere to file the template. Nothing was saved.\n'));
    return;
  }

  const scope = compressed.droppedTurns > 0
    ? `${compressed.turnCount} turns (the earliest ${compressed.droppedTurns} did not fit)`
    : `${compressed.turnCount} turns`;
  console.log(dim(`\nReading ${scope} of ${safeHostname(compressed.origin)}…`));
  const induced = await distillTemplate({
    transcript: compressed.text,
    account: deps.account,
    origin: compressed.origin,
    knowledgeUsed: compressed.knowledgeUsed,
    capabilitiesUsed: compressed.capabilitiesUsed,
  }, deps.llm, deps.signal);
  if (!induced.keep) {
    console.log(dim(`\nNot stored as a template: ${induced.reason}\n`));
    return;
  }
  if (induced.stages.length > 0) {
    console.log(`\n${bold('Recognised:')}`);
    for (const stage of induced.stages) console.log(`  ${green(glyph.bullet)} ${stage}`);
  }
  if (compressed.knowledgeUsed.length > 0) console.log(dim(`  knowledge: ${compressed.knowledgeUsed.join(', ')}`));
  if (compressed.capabilitiesUsed.length > 0) console.log(dim(`  page capabilities: ${compressed.capabilitiesUsed.join(', ')}`));

  const answer = await deps.ask(`Template name? (suggested: ${induced.suggestedName}) `);
  const finalName = answer.trim() || induced.suggestedName;
  await deps.templateStore.write(deps.account, finalName, induced.markdown);
  console.log(dim(`\n✓ Template saved: ${finalName}`));
  console.log(dim(`  Run it with /${finalName} followed by your data, in plain language`));
  console.log(dim(`  Edit it in memory/templates/, it is plain markdown.\n`));
}

async function messagesToTemplate(
  sessionId: string,
  session: Session | undefined,
  sessionStore: SessionStore | undefined,
): Promise<ChatCompletionMessageParam[] | undefined> {
  if (!sessionId) {
    const messages = session?.snapshot();
    if (!messages || messages.length === 0) {
      console.log(dim('\nThis session is empty. Teach a task first, then run'));
      console.log(dim('/memory template — or template an earlier session with'));
      console.log(dim('/memory sessions.\n'));
      return undefined;
    }
    return messages;
  }
  if (!sessionStore) {
    console.log(dim('\nSession history is not available in this build.\n'));
    return undefined;
  }
  const matches = (await sessionStore.list()).filter((saved) => saved.id.startsWith(sessionId));
  if (matches.length === 0) {
    console.log(dim(`\nNo session starts with "${sessionId}". See /memory sessions.\n`));
    return undefined;
  }
  if (matches.length > 1) {
    console.log(dim(`\n"${sessionId}" matches ${matches.length} sessions. Use more characters.\n`));
    return undefined;
  }
  const messages = await sessionStore.loadById(matches[0]!.id);
  if (!messages || messages.length === 0) {
    console.log(dim(`\nSession ${matches[0]!.id.slice(0, 8)} could not be read.\n`));
    return undefined;
  }
  return messages;
}

function parseTemplateInvocation(instruction: string):
  | { ok: true; name: string; data: string }
  | { ok: false; name: string; reason: string }
  | undefined {
  const match = /^\/(\S+)\s*([\s\S]*)$/.exec(instruction);
  if (!match) return undefined;
  const name = match[1]!.trim();
  const data = match[2]!.trim();
  if (!data) {
    return {
      ok: false,
      name,
      reason: `The template "${name}" needs its data on the same line.\n` +
        'Write it however you would say it, for example:\n' +
        `  /${name} sku列表：1602A 成本4.4元 重量31g；1602B 成本7元 重量37g`,
    };
  }
  return { ok: true, name, data };
}

async function templateExists(name: string, templateStore?: TemplateStore, account?: string): Promise<boolean> {
  return Boolean(templateStore && account && await templateStore.read(account, name));
}

async function reportUnknownCommand(name: string, templateStore?: TemplateStore, account?: string): Promise<void> {
  console.log(dim(`\nThere is no command or template called "${name}".`));
  const templates = templateStore && account ? await templateStore.list(account) : [];
  if (templates.length > 0) {
    console.log(dim(`\nYour templates: ${templates.map((template) => `/${template.name}`).join(', ')}`));
    console.log(dim('Run one with /<name> followed by your data, in plain language.'));
  } else {
    console.log(dim('\nYou have no templates yet. Teach a task, then save it'));
    console.log(dim('with /memory template.'));
  }
  console.log(dim('\nCommands: /memory · /permission · /profile · /resume\n'));
}

function safeHostname(origin: string): string {
  try {
    return new URL(origin).hostname;
  } catch {
    return origin;
  }
}
