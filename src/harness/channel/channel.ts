import {
  execChannel,
  ChannelAbortError,
  ChannelExecutionError,
  type ChannelResult,
} from './exec.js';
import { classify, unclassifiedMessage, type VerbClass } from './verbs.js';
import {
  type ApprovalCredential,
  type ApprovalMode,
  type ApprovalReference,
  isValidCredential,
  consumeCredential,
} from '../gate/credential.js';
import type {
  SensitivityReason,
  WriteSensitivity,
} from '../gate/sensitivity.js';
import type { PermissionLevel } from '../../runtime/config/config.js';

/**
 * 浏览器通道的唯一入口：先分类，再执行或拒绝。
 *
 * 读取可直接执行；写入必须携带 Gate 签发的一次性 ApprovalCredential；未分类命令
 * 一律拒绝。credential 没有公开构造方式，因此绕过批准写入在调用处即无法通过类型检查。
 */

export interface ChannelConfig {
  binaryPath: string;
  sessionName: string;
  timeoutMs: number;
  maxOutput: number;
  /** 复用的 Chrome profile，用于保留登录态。 */
  profile?: string;
  /** 是否显示浏览器窗口，而非无头运行。 */
  headed?: boolean;
  /** 传给 Chrome 本身的启动参数，见 STEALTH_ARGS。 */
  chromeArgs?: readonly string[];
}

/**
 * 应用于所有会话的 Chrome 启动参数。
 *
 * 该参数避免 `navigator.webdriver === true` 导致登录站点限制访问。它属于运行时配置，
 * 模型不能提供或拼接启动参数；额外参数应通过 BROWSER_CHROME_ARGS 配置。
 */
export const STEALTH_ARGS = [
  '--disable-blink-features=AutomationControlled',
] as const;

/**
 * 已批准写入携带的审计元数据，供 Kernel 落盘。
 *
 * 数据必须从实际消费的 credential 复制，不能由调用方重新推断；后者会制造第二个
 * 决策源，使审计结论与真正执行的批准发生漂移。
 */
export interface WriteAudit {
  credentialId: string;
  /**
   * 目标表格列是否参与 credential 绑定。false 表示目标没有可绑定列，而非跳过检查；
   * 审计据此区分“列级强绑定”和“仅 role/name 绑定”。
   */
  columnVerified: boolean;
  before: unknown;
  after: unknown;
  /** human 表示用户确认，auto 表示当前权限级别自动放行。 */
  approvalMode: ApprovalMode;
  /** 执行当时生效的权限级别。 */
  permissionLevel: PermissionLevel;
  /** Gate 在确认前判定的普通或敏感写入。 */
  sensitivity: WriteSensitivity;
  /** 敏感原因；普通写入不存在该字段。 */
  sensitivityReason?: SensitivityReason;
  /** human approval 在 Run State 中的稳定引用。 */
  approvalReference?: ApprovalReference;
}

/**
 * credential 值落盘前的替代文本。
 *
 * 确认卡必须展示真实值供用户判断，但审计日志不能明文保存 credential、token 或密码；
 * 前者读取内存中的 intent，后者只读取此脱敏结果。
 */
const REDACTED = '<redacted: credential value>';

export type FailureClass = 'perception' | 'location' | 'execution' | 'intent';

export type Verdict =
  | { ok: true; observed: string }
  | { ok: false; failure: FailureClass; observed: string; nextStep: string };

type RanChannelOutcome = {
  kind: 'ran';
  verbClass: VerbClass;
  result: ChannelResult;
  audit?: WriteAudit;
};

type RefusedChannelOutcome = { kind: 'refused'; reason?: string; message: string };

export type ChannelOutcome = RanChannelOutcome | RefusedChannelOutcome;

/** 已对页面进行写后回读验证的结果。 */
export type VerifiedChannelOutcome =
  | (RanChannelOutcome & { verdict: Verdict })
  | RefusedChannelOutcome;

export type FixedProgramRunner = (
  program: string,
  signal?: AbortSignal,
) => Promise<ChannelResult>;

export type ApprovedFixedProgramResult<T> =
  | { ok: true; value: T; audit: WriteAudit }
  | { ok: false; reason: 'invalid_credential' | 'binding_mismatch' };

/**
 * Channel 对 Kernel 暴露统一的浏览器执行边界，将模型请求限制为已分类的 argv，
 * 并隔离只读、已批准写入和内部 probe。
 * Channel 不决定是否向用户确认；它只验证 Gate 签发的 credential、消费后执行，并返回原始浏览器事实。
 *
 * @remarks
 * agent-browser session 独立于 Sellgent 进程，并由稳定 sessionName 在后续进程中重连；
 * session 不存在时，第一条浏览器命令会创建新 Chrome。进程 teardown 不得隐式调用
 * {@link Channel.close}，否则尚未提交的页面状态会在 durable Run 恢复前丢失。
 */
export class Channel {
  /** 构造时设置或随后通过 set-profile 更新的 profile。 */
  private sessionProfile: string | undefined;
  /** 通过 set-state 设置的认证状态文件。 */
  private sessionState: string | undefined;
  /**
   * 是否有命令真正到达浏览器。未 dispatch 的会话没有 daemon 可关闭，close 据此避免
   * 为一个从未打开页面的会话额外启动二进制。
   */
  private dispatched = false;

  constructor(private readonly config: ChannelConfig) {
    this.sessionProfile = config.profile;
  }

  get sessionName(): string {
    return this.config.sessionName;
  }

  /** 更新后续浏览器命令使用的 profile。 */
  setProfile(profile: string | undefined): void {
    this.sessionProfile = profile;
  }

  /**
   * 执行读取。写命令会被 classify 导向拒绝分支，并且该方法没有可携带批准的参数。
   */
  async read(argv: readonly string[], signal?: AbortSignal): Promise<ChannelOutcome> {
    // meta 命令在 dispatch 前配置 Channel 会话，不会传给 agent-browser。
    const meta = this.handleMeta(argv);
    if (meta !== null) return meta;

    const verbClass = classify(argv);

    if (verbClass === 'unclassified') {
      return {
        kind: 'refused',
        reason: 'unclassified',
        message: unclassifiedMessage(argv),
      };
    }
    if (verbClass === 'write') {
      return {
        kind: 'refused',
        reason: 'write_needs_approval',
        message:
          `"${argv[0]}" changes something on the page. ` +
          `Send this command to the gate for user approval.`,
      };
    }

    const result = await this.run(argv, signal ? { signal } : {});
    return { kind: 'ran', verbClass, result };
  }

  /**
   * 执行已批准写入。调用必须携带仅 Gate 可签发的 ApprovalCredential；执行前验证并
   * 消费它，以阻止重放。
   */
  async write(
    argv: readonly string[],
    credential: ApprovalCredential,
    signal?: AbortSignal,
  ): Promise<ChannelOutcome> {
    if (!isValidCredential(credential)) {
      return {
        kind: 'refused',
        message: 'Invalid or already-used approval credential.',
      };
    }

    consumeCredential(credential);
    const result = await this.run(argv, signal ? { signal } : {});

    return {
      kind: 'ran',
      verbClass: 'write',
      result,
      audit: writeAudit(credential),
    };
  }

  /**
   * 模型未直接请求的内部读取，用于写前取值或写后验证。与 read 分开，使审计能够区分
   * “模型主动查看”和“系统执行校验”。
   */
  async probe(argv: readonly string[], signal?: AbortSignal): Promise<ChannelOutcome> {
    if (classify(argv) !== 'read') {
      return {
        kind: 'refused',
        message: 'A probe must be a read command.',
      };
    }
    const result = await this.run(argv, { json: true, signal });
    return { kind: 'ran', verbClass: 'read', result };
  }

  /** 执行已安装且可信的页面程序，用于确定性读取或探测。 */
  async runFixedProgram(program: string, signal?: AbortSignal): Promise<ChannelResult> {
    return this.run(['eval', program], {
      json: true,
      ...(signal ? { signal } : {}),
    });
  }

  /**
   * 使用一个已绑定 credential 打开短生命周期的固定程序执行器。credential 在回调获得
   * 写入能力前即被消费；回调返回后执行器立即失效，不能被保存后复用。
   */
  async withApprovedFixedProgramExecution<T>(
    credential: ApprovalCredential,
    binding: { target: string; pageDigest: string },
    task: (run: FixedProgramRunner) => Promise<T>,
  ): Promise<ApprovedFixedProgramResult<T>> {
    if (!isValidCredential(credential)) {
      return { ok: false, reason: 'invalid_credential' };
    }
    if (
      credential.target !== binding.target
      || credential.pageDigest !== binding.pageDigest
    ) {
      return { ok: false, reason: 'binding_mismatch' };
    }

    consumeCredential(credential);
    let active = true;
    const run: FixedProgramRunner = async (program, signal) => {
      if (!active) throw new Error('Approved fixed-program executor has expired.');
      return this.run(['eval', program], {
        json: true,
        ...(signal ? { signal } : {}),
      });
    };

    try {
      return {
        ok: true,
        value: await task(run),
        audit: writeAudit(credential),
      };
    } finally {
      active = false;
    }
  }

  /**
   * 显式关闭该 Channel 持有的浏览器会话。此操作是系统资源清理而非用户账号写入，
   * 因此不经过 Gate；会话已消失时忽略错误。
   */
  async close(): Promise<void> {
    if (!this.dispatched) return;
    try {
      await execChannel(['close'], {
        binaryPath: this.config.binaryPath,
        sessionName: this.config.sessionName,
        timeoutMs: 5_000,
      });
    } catch {
      // 会话可能已被外部关闭，此时无需继续处理。
    }
  }

  private async run(
    argv: readonly string[],
    opts: { json?: boolean; signal?: AbortSignal } = {},
  ): Promise<ChannelResult> {
    this.dispatched = true;
    const result = await execChannel(argv, {
      binaryPath: this.config.binaryPath,
      sessionName: this.config.sessionName,
      timeoutMs: this.config.timeoutMs,
      maxOutput: this.config.maxOutput,
      contentBoundaries: true,
      ...(this.sessionProfile ? { profile: this.sessionProfile } : {}),
      ...(this.sessionState ? { state: this.sessionState } : {}),
      ...(this.config.headed ? { headed: true } : {}),
      ...(this.config.chromeArgs?.length ? { chromeArgs: this.config.chromeArgs } : {}),
      ...(opts.json ? { json: true } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });

    // 上一个 Chrome 正在退出但尚未释放 SingletonLock 时，新进程会在写入
    // DevToolsActivePort 前提前退出。立即重试仍会撞锁，因此在 Channel 内等待锁释放后
    // 只重试一次，避免把瞬态竞争暴露给只会立即重试的模型。
    if (
      result.exitCode === 1 &&
      result.stderr.includes('Chrome exited early') &&
      result.stderr.includes('exit code: 0') &&
      result.stderr.includes('DevToolsActivePort')
    ) {
      // 持有进程退出后 SingletonLock 链接会消失；使用有界轮询等待。
      const lockCleared = await this.waitForProfileLock(10_000, opts.signal);
      if (!lockCleared) {
        // 超时后仍持锁说明并非瞬态退出竞争，保留原始错误。
        return result;
      }

      // 锁已释放，仅重试一次。
      return execChannel(argv, {
        binaryPath: this.config.binaryPath,
        sessionName: this.config.sessionName,
        timeoutMs: this.config.timeoutMs,
        maxOutput: this.config.maxOutput,
        contentBoundaries: true,
        ...(this.sessionProfile ? { profile: this.sessionProfile } : {}),
        ...(this.sessionState ? { state: this.sessionState } : {}),
        ...(this.config.headed ? { headed: true } : {}),
        ...(this.config.chromeArgs?.length ? { chromeArgs: this.config.chromeArgs } : {}),
        ...(opts.json ? { json: true } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    }

    return result;
  }

  /**
   * 等待 Chrome 释放 SingletonLock。锁不存在或在超时前消失时返回 true；
   * 超时仍持有则返回 false，每 500ms 轮询一次。
   */
  private async waitForProfileLock(
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!this.sessionProfile) {
      // 未配置 profile 时无法定位锁文件，按无锁处理。
      return true;
    }

    const { existsSync } = await import('node:fs');
    const { join } = await import('node:path');
    const lockPath = join(this.sessionProfile, 'SingletonLock');

    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (signal?.aborted) return false;
      if (!existsSync(lockPath)) return true;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return false;
  }

  /**
   * 不触达浏览器的 Channel meta 命令。处理成功返回 ChannelOutcome，未匹配返回 null。
   *
   * --profile 与 --state 在 agent-browser 中是必须位于命令前的全局参数，模型无权
   * 拼接全局参数，因此通过受控 meta 命令更新会话配置。
   */
  private handleMeta(argv: readonly string[]): ChannelOutcome | null {
    const verb = argv[0];

    if (verb === 'set-profile') {
      const name = argv[1]?.trim();
      if (!name) {
        return ok('set-profile requires a profile name. Example: ["set-profile", "Default"]');
      }
      this.sessionProfile = name;
      return ok(
        `Profile set to "${name}". ` +
        `The next browser open will use this Chrome profile. ` +
        `If a browser window is already open in this session, close it first.`,
      );
    }

    if (verb === 'set-state') {
      const path = argv[1]?.trim();
      if (!path) {
        return ok('set-state requires a file path. Example: ["set-state", "./auth.json"]');
      }
      this.sessionState = path;
      return ok(
        `Auth state file set to "${path}". ` +
        `The next browser open will load cookies and storage from this file.`,
      );
    }

    return null;
  }
}

export { ChannelAbortError, ChannelExecutionError };
export type { ChannelResult, VerbClass };

/** 为 meta 命令构造纯文本读取结果。 */
function ok(text: string): ChannelOutcome {
  return {
    kind: 'ran',
    verbClass: 'read',
    result: { exitCode: 0, stdout: text, stderr: '' },
  };
}

function writeAudit(credential: ApprovalCredential): WriteAudit {
  const redact = credential.sensitivityReason === 'credential';
  return {
    credentialId: credential.id,
    columnVerified: credential.columnVerified,
    before: redact ? REDACTED : credential.before,
    after: redact ? REDACTED : credential.after,
    approvalMode: credential.approvalMode,
    permissionLevel: credential.permissionLevel,
    sensitivity: credential.sensitivity,
    ...(credential.sensitivityReason
      ? { sensitivityReason: credential.sensitivityReason }
      : {}),
    ...(credential.approvalReference
      ? { approvalReference: { ...credential.approvalReference } }
      : {}),
  };
}
