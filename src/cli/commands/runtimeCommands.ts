import type { PermissionLevel } from '../../runtime/config/config.js';
import { bold, cyan, dim, gray, green, glyph, red, yellow } from '../style.js';

const LEVEL_ORDER: readonly PermissionLevel[] = [
  'default',
  'accept-writes',
  'full-access',
];

export interface PermissionControl {
  current(): PermissionLevel;
  describe(level?: PermissionLevel): string;
  set(level: PermissionLevel): void;
}

export interface ProfileControl {
  current(): string;
  set(path: string): void;
}

export interface RuntimeCommandDeps {
  permissions?: PermissionControl;
  profile?: ProfileControl;
  ask(prompt: string): Promise<string>;
}

/** 路由仅影响运行时配置的斜杠命令；未识别命令返回 false，交回 Agent 指令路径。 */
export async function handleRuntimeCommand(
  instruction: string,
  deps: RuntimeCommandDeps,
): Promise<boolean> {
  if (instruction.startsWith('/permission')) {
    await handlePermission(instruction, deps);
    return true;
  }
  if (instruction.startsWith('/profile')) {
    await handleProfile(instruction, deps.profile);
    return true;
  }
  return false;
}

export function renderPermissionBanner(permissions?: PermissionControl): string[] {
  const level = permissions?.current() ?? 'default';
  const description = permissions?.describe(level) ?? 'every change asks you first.';
  return level === 'full-access'
    ? [`  ${yellow(glyph.bullet)} ${yellow(bold('full-access'))} ${yellow('— ' + description)}`]
    : [`  ${green(glyph.bullet)} ${dim(`${level} — ${description}`)}`];
}

async function handlePermission(instruction: string, deps: RuntimeCommandDeps): Promise<void> {
  const permissions = deps.permissions;
  if (!permissions) {
    console.log(dim('\nPermission levels are not available in this build.'));
    return;
  }

  const arg = instruction.slice('/permission'.length).trim();
  const current = permissions.current();
  if (arg === '') {
    console.log(permissionHelp(current, permissions));
    return;
  }

  const requested = LEVEL_ORDER.find((level) => level === arg.toLowerCase());
  if (!requested) {
    console.log(
      dim(`\n"${arg}" is not a permission level. Try one of: `) + LEVEL_ORDER.join(', '),
    );
    return;
  }
  if (requested === current) {
    console.log(dim(`\nAlready at ${bold(current)} — ${permissions.describe(current)}`));
    return;
  }

  const loosening = LEVEL_ORDER.indexOf(requested) > LEVEL_ORDER.indexOf(current);
  // 放宽权限必须在旧级别仍生效时确认；收紧权限可立即执行。
  if (loosening) {
    console.log(
      '\n' +
        (requested === 'full-access'
          ? yellow(`  ${glyph.bullet} full-access — ${permissions.describe(requested)}\n`) +
            yellow('     Nothing will stop to ask you, whatever the agent decides to do.')
          : dim(`  ${glyph.bullet} ${requested} — ${permissions.describe(requested)}`)),
    );
    const answer = await deps.ask(`  Switch from ${current} to ${requested}? [y/N] `);
    if (answer.trim().toLowerCase() !== 'y') {
      console.log(dim(`  Left at ${current}.`));
      return;
    }
  }

  permissions.set(requested);
  console.log(
    (requested === 'full-access' ? yellow('\n') : dim('\n')) +
      `Permission level: ${current} → ${bold(requested)}\n` +
      dim(`  ${permissions.describe(requested)}`),
  );
}

function permissionHelp(current: PermissionLevel, permissions: PermissionControl): string {
  const lines = ['', `Permission level: ${bold(current)}`, ''];
  for (const level of LEVEL_ORDER) {
    const marker = level === current ? green(glyph.bullet) : gray(glyph.bullet);
    lines.push(`  ${marker} ${level.padEnd(14)} ${dim(permissions.describe(level))}`);
  }
  lines.push('', dim('  Change it with /permission <level>.'), '');
  return lines.join('\n');
}

async function handleProfile(instruction: string, profile?: ProfileControl): Promise<void> {
  if (!profile) {
    console.log(dim('\nProfile management is not available in this build.'));
    return;
  }

  const arg = instruction.slice('/profile'.length).trim();
  const current = profile.current();
  if (arg === '') {
    console.log(`\n${bold('Current profile:')}`);
    console.log(`  ${cyan(current)}`);
    console.log(dim('\nThis is where Chrome stores your login session and cookies.'));
    console.log(dim('Change it with /profile <path>, or use "default" for the built-in profile.\n'));
    return;
  }

  const requested = arg.trim();
  if (requested === current) {
    console.log(dim(`\nAlready using profile: ${current}`));
    return;
  }

  try {
    profile.set(requested);
    console.log(`\n${green('✓')} Profile updated: ${dim(current)} → ${bold(cyan(requested))}`);
    console.log(dim('  Saved to .env — this will apply automatically on next startup.'));
    console.log(dim('  Close any open browser window to use the new profile immediately.\n'));
  } catch (error) {
    console.log(red(`\n✗ Failed to save profile: ${error instanceof Error ? error.message : String(error)}\n`));
  }
}
