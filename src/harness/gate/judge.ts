import type { ChannelResult, FailureClass, Verdict } from '../channel/channel.js';
export type { FailureClass, Verdict } from '../channel/channel.js';

/**
 * 主循环的判断阶段。四类失败不是严重级别，而是四种不同恢复动作：perception 需要换一种
 * 观察方式，location 需要刷新 ref，execution 需要改变执行方式，intent 表示页面已发生
 * 未获批准的变化，必须停止并交还用户，不能自行修正。
 *
 * 只看退出码无法识别 intent：浏览器可能返回成功，但字段实际被清空或改成其他值。
 */

/** 从批准 credential 继承的写入承诺。 */
export interface WriteClaim {
  /** 写入目标元素，例如 @e2。 */
  target?: string | undefined;
  /** 写入前从页面回读的值。 */
  before?: unknown;
  /** 获批准写入的目标值。 */
  after?: unknown;
}

/**
 * 判断已经执行的命令。readback 是写后内部 probe 读取的目标值；“读到空值”与“无法回读”
 * 必须区分，前者可能是执行失败，后者只能记为未验证成功，不能凭空制造失败。
 * stateChange 对无赋值 verb 做同样工作，通过 click 前后可观察控件状态判断是否生效。
 */
export function judge(
  command: readonly string[],
  result: ChannelResult,
  claim?: WriteClaim,
  readback?: { attempted: boolean; value?: unknown },
  stateChange?: StateChange,
): Verdict {
  const failed = result.exitCode !== 0 && result.exitCode !== null;
  const text = `${result.stdout}\n${result.stderr}`;

  // 非零退出表示浏览器拒绝执行；保留其更具体的原始说明，只从中派生失败类别。
  if (failed) return classifyError(command, text);

  // 以下均为退出码 0；命令只声称成功，最终由页面事实判断。
  if (claim && readback?.attempted) {
    return judgeReadback(command, claim, readback.value);
  }

  // 无值可比较时，仅对可读取状态的 click 类控件比较前后状态。
  if (stateChange?.attempted) {
    return judgeStateChange(command, stateChange);
  }

  return { ok: true, observed: firstLine(text) || 'the command reported success' };
}

/**
 * click 类 verb 前后的控件可观察状态。verb 无可读状态、目标不是有状态控件或任一 probe
 * 失败时 attempted=false；只有两侧都真实读取后才比较。
 */
/**
 * click 类 verb 可判断的单元素状态，仅包含无需 snapshot 即可 probe 的 checked 和
 * aria-expanded。字段可选，以区分“无此状态”和 false。
 */
export type ClickableState = { checked?: boolean; expanded?: boolean };

export interface StateChange {
  attempted: boolean;
  /** 使该操作可判断的 role，用于生成说明。 */
  role?: string;
  before?: ClickableState;
  after?: ClickableState;
}

/**
 * 判断 click 是否改变目标控件。只覆盖 click 本应改变自身状态的 role；普通按钮的效果
 * 发生在页面其他位置，按钮自身不能证明成功或失败，因此保持未验证而不是臆造失败。
 */
function judgeStateChange(
  command: readonly string[],
  change: StateChange,
): Verdict {
  const verb = command[0]!;
  const target = command[1] ?? 'the target';
  const before = change.before ?? {};
  const after = change.after ?? {};

  // check/uncheck 已声明目标状态，应按最终状态判断；对已勾选项再次 check 虽无变化，
  // 但页面仍符合请求，应判成功。
  if (verb === 'check' || verb === 'uncheck') {
    const want = verb === 'check';
    if (after.checked === undefined) {
      return { ok: true, observed: `${target} was ${verb}ed; its state could not be read back` };
    }
    if (after.checked === want) {
      return { ok: true, observed: `${target} is now ${want ? 'checked' : 'unchecked'}, as approved` };
    }
    return {
      ok: false,
      failure: 'execution',
      observed:
        `The command reported success, but ${target} is still ` +
        `${after.checked ? 'checked' : 'unchecked'} instead of ${want ? 'checked' : 'unchecked'}`,
      nextStep:
        'The page accepted the command and ignored it. The control may be ' +
        'disabled, covered by an overlay, or driven by a label elsewhere. ' +
        'Snapshot the area and look for what actually toggles it; do not resend.',
    };
  }

  if (sameState(before, after)) {
    return {
      ok: false,
      failure: 'execution',
      observed:
        `The command reported success, but ${target} did not change: ` +
        `it still reads ${describeState(after)}`,
      nextStep:
        'The click was accepted and had no effect on its target. Something is ' +
        'blocking it — an overlay on top, a disabled control, or a handler that ' +
        'needs the element scrolled into view first. Deal with that rather than ' +
        'resending the same click.',
    };
  }

  return {
    ok: true,
    observed: `${target} changed from ${describeState(before)} to ${describeState(after)}`,
  };
}

/**
 * 比较两侧都可读的状态维度；未测量的维度不能默认视为相等。
 */
function sameState(a: ClickableState, b: ClickableState): boolean {
  if (a.checked !== undefined && b.checked !== undefined && a.checked !== b.checked) return false;
  if (a.expanded !== undefined && b.expanded !== undefined && a.expanded !== b.expanded) return false;
  return true;
}

/** 将控件状态转换为拒绝信息可使用的文本。 */
function describeState(s: ClickableState): string {
  const parts: string[] = [];
  if (s.checked !== undefined) parts.push(s.checked ? 'checked' : 'unchecked');
  if (s.expanded !== undefined) parts.push(s.expanded ? 'open' : 'closed');
  return parts.length > 0 ? parts.join(', ') : '(no readable state)';
}

/**
 * 根据浏览器原始错误文本分类非零退出。上游文案无法匹配时保守回退到 execution，
 * 避免给出过于具体却错误的恢复建议。
 */
function classifyError(command: readonly string[], text: string): Verdict {
  const lower = text.toLowerCase();
  const observed = `The browser refused to act: ${
    firstLine(text) || 'it failed without a message'
  }`;

  // ref 已不在当前 snapshot 中。
  if (lower.includes('unknown ref') || lower.includes('invalid ref')) {
    return {
      ok: false,
      failure: 'location',
      observed,
      nextStep:
        'That element reference is not valid for the current page. Take a new ' +
        '["snapshot","-i"] and use the refs it returns. Do not resend the old ref.',
    };
  }

  // selector 无匹配，或等待目标超时。
  if (
    lower.includes('no element') ||
    lower.includes('not found') ||
    lower.includes('no match') ||
    lower.includes('timeout') ||
    lower.includes('timed out')
  ) {
    return {
      ok: false,
      failure: 'perception',
      observed,
      nextStep:
        'The target was not found. Observe differently rather than repeating: ' +
        'take a full ["snapshot"], scroll to bring it into view, or wait for it ' +
        'with ["wait","text","..."]. Confirm it exists before acting again.',
    };
  }

  // 目标存在但不可操作：被遮挡、禁用、已脱离 DOM 或不在视口中。
  if (
    lower.includes('covered by') ||
    lower.includes('not visible') ||
    lower.includes('disabled') ||
    lower.includes('not enabled') ||
    lower.includes('detached') ||
    lower.includes('outside the viewport') ||
    lower.includes('not clickable')
  ) {
    return {
      ok: false,
      failure: 'execution',
      observed,
      nextStep:
        'The element exists but could not be acted on in its current state. The ' +
        'message above says what blocked it — deal with that first (dismiss the ' +
        'overlay, scroll it into view, satisfy what disables it), then act again.',
    };
  }

  return {
    ok: false,
    failure: 'execution',
    observed,
    nextStep:
      `["${command[0]}"] did not succeed. Read the message above, then take a ` +
      'new snapshot to see the current state before choosing a different approach.',
  };
}

/**
 * 比较页面当前值与批准目标：等于 after 表示生效，等于 before 表示被接受但未执行，
 * 两者都不等表示页面进入未获批准的状态，属于 intent 失败。
 */
function judgeReadback(
  command: readonly string[],
  claim: WriteClaim,
  value: unknown,
): Verdict {
  const target = claim.target ?? command[1] ?? 'the target';
  const now = norm(value);
  const want = norm(claim.after);
  const was = norm(claim.before);

  if (want === undefined) {
    return { ok: true, observed: `${target} now reads ${show(now)}` };
  }

  if (now === want) {
    return { ok: true, observed: `${target} now reads ${show(now)}, as approved` };
  }

  if (was !== undefined && now === was) {
    return {
      ok: false,
      failure: 'execution',
      observed:
        `The command reported success, but the page did not change: ${target} ` +
        `still reads ${show(was)} instead of ${show(want)}`,
      nextStep:
        'The page accepted the command and ignored it. The field may be ' +
        'readonly, disabled, or driven by another control. Snapshot the area ' +
        'and look for what actually sets this value; do not resend the command.',
    };
  }

  // 页面已变化但不是用户批准的结果；未经询问自行修正会叠加第二次未批准变更。
  return {
    ok: false,
    failure: 'intent',
    observed:
      `The command reported success, but ${target} now reads ${show(now)} — ` +
      `neither the previous ${show(was)} nor the approved ${show(want)}`,
    nextStep:
      'The page changed in a way the user did not approve. Do not try to fix ' +
      'it yourself. Report exactly what the field reads now versus what was ' +
      'approved, and ask the user how to proceed.',
  };
}

/**
 * 归一化比较值。空串与 null 都表示页面字段无值，故统一为空串，避免同一失败被分成两类。
 */
function norm(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (value === null) return '';
  return String(value).trim();
}

function show(value: string | undefined): string {
  if (value === undefined) return '(unknown)';
  return value === '' ? '(empty)' : `"${value}"`;
}

function firstLine(text: string): string {
  return (
    text
      .split('\n')
      .map((line) => line.replace(/^[✗✓]\s*/, '').trim())
      .find((line) => line.length > 0) ?? ''
  );
}

/**
 * 为模型渲染 verdict。失败类别本身就是恢复指导，因此必须在文本中明确命名。
 */
export function renderVerdict(verdict: Verdict): string {
  if (verdict.ok) return `Verified: ${sentence(verdict.observed)}`;
  return [
    sentence(verdict.observed),
    `This is ${article(verdict.failure)} ${verdict.failure} failure.`,
    verdict.nextStep,
  ].join('\n');
}

/** 保证句尾恰好一个句点，避免透传浏览器文本时重复标点。 */
function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function article(failure: FailureClass): string {
  return failure === 'execution' || failure === 'intent' ? 'an' : 'a';
}
