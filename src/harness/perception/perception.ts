import type { Channel, ChannelResult } from '../channel/channel.js';
import { isTaskEvidenceBrowserCommand } from '../durable/completionState.js';
import { annotateColumns, resolveColumns } from './columnLabels.js';

/**
 * Perception 分两层返回页面真实事实：第一层是区域、交互元素与 ref 等结构，第二层按需
 * 读取局部文本、值或状态。浏览器输出不改写成状态码或摘要，避免模型在看不到实际页面时
 * 盲目重试；同时不在每轮倾倒整页内容，控制上下文成本。
 */

/** 一个 ref 的解析身份，来源于浏览器事实而非业务推断。 */
export interface RefIdentity {
  role: string;
  /** accessible name；无名称元素（如匿名 select）为空串。 */
  name: string;
  /**
   * 元素所在表格列。role/name 可能被多个单元格共享，列身份用于区分它们。无表头或几何
   * 信息不可读时缺失，含义是“无法判断”，不能等同于“位于不同列”。
   */
  column?: string;
}

/**
 * 元素当前可观察状态，用于验证 click。字段由 role 决定且均为可选，因为“无法读取状态”
 * 与 checked:false 等真实值必须区分，否则 judge 会报告并未观察到的失败。
 */
export interface ElementState {
  /** 用于 checkbox、radio、switch。 */
  checked?: boolean;
  /**
   * 解析后的 aria-expanded。属性不存在时保持缺失而非 false，以区分“没有展开状态”和
   * “当前已折叠”。
   */
  expanded?: boolean;
}

/** 状态记录在 checked 而非 aria-expanded 中的 role。 */
const CHECKED_ROLES = new Set([
  'checkbox',
  'radio',
  'switch',
  'menuitemcheckbox',
  'menuitemradio',
]);

/** 一次页面观察；text 为浏览器原始输出。 */
export interface Observation {
  /** 产生该观察的命令，供审计追踪。 */
  command: readonly string[];
  /** 原样 stdout，也是模型实际读取的内容。 */
  text: string;
  /** 浏览器产生 stderr 时原样保留。 */
  errorText?: string;
  /** 进程退出码；非零是供推理的事实，而非自动抛出的异常。 */
  exitCode: number | null;
}

/**
 * 将 Channel 的原始浏览器事实组织为渐进式读取接口，并为 Gate 提供与模型观察分离的 probe。
 * 不可读取的值以 undefined 或空结果表达“未知”，不推断为失败、false 或页面未变化。
 */
export class Perception {
  constructor(private readonly channel: Channel) {}

  /**
   * 第一层页面结构：仅交互元素的 accessibility snapshot，包含 role、name 和操作所需 ref。
   * 体积足够小，可逐轮提供，因此优先于整页文本。
   */
  async structure(signal?: AbortSignal): Promise<Observation> {
    return this.observe(['snapshot', '-i'], signal);
  }

  /**
   * 第二层按需内容读取。传入 target 时限制为单个元素或区域；缺失时读取完整
   * accessibility tree，成本更高，调用方应明确选择。
   */
  async content(target?: string, signal?: AbortSignal): Promise<Observation> {
    const argv = target ? ['get', 'text', target] : ['snapshot'];
    return this.observe(argv, signal);
  }

  /**
   * 读取字段当前值，供 Gate 绑定 credential 及写后判断。使用 probe 而非 read，因为这是
   * Gate 主动校验而非模型观察，审计需要区分二者。text 直接返回值而非传输 envelope，
   * 避免多个调用方重复解析并产生漂移。
   */
  async value(target: string, signal?: AbortSignal): Promise<Observation> {
    const command = ['get', 'value', target];
    const outcome = await this.channel.probe(command, signal);

    if (outcome.kind === 'refused') {
      return { command, text: outcome.message, exitCode: null };
    }

    const { result } = outcome;
    return {
      command,
      text: extractValue(result.stdout),
      ...(result.stderr ? { errorText: result.stderr } : {}),
      exitCode: result.exitCode,
    };
  }

  /**
   * 读取单个 DOM 属性，供 Gate 和恢复对账识别不能折叠为布尔值的状态。
   * 缺失属性返回空字符串；拒绝或非零退出仍保留在 Observation 中，由调用方决定是否可用。
   */
  async attribute(
    target: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<Observation> {
    const command = ['get', 'attr', target, name];
    const outcome = await this.channel.probe(command, signal);
    if (outcome.kind === 'refused') {
      return { command, text: outcome.message, exitCode: null };
    }
    const { result } = outcome;
    return {
      command,
      text: extractValue(result.stdout),
      ...(result.stderr ? { errorText: result.stderr } : {}),
      exitCode: result.exitCode,
    };
  }

  /**
   * 读取目标元素的 innerHTML，供 Gate 保守识别原生控件结构。
   * 页面 HTML 仍是不可信输入；调用方只能提取预先定义的结构事实，不能执行其中内容。
   */
  async html(target: string, signal?: AbortSignal): Promise<Observation> {
    const command = ['get', 'html', target];
    const outcome = await this.channel.probe(command, signal);
    if (outcome.kind === 'refused') {
      return { command, text: outcome.message, exitCode: null };
    }
    const { result } = outcome;
    return {
      command,
      text: extractValue(result.stdout),
      ...(result.stderr ? { errorText: result.stderr } : {}),
      exitCode: result.exitCode,
    };
  }

  /**
   * 读取元素当前视口坐标，用于校验滚动是否生效。不可测量时返回 undefined，必须与
   * “确认没有移动”区分；单元素 probe 也比完整 snapshot diff 更轻量。
   */
  async box(
    target: string,
    signal?: AbortSignal,
  ): Promise<{ x: number; y: number; width?: number } | undefined> {
    try {
      const outcome = await this.channel.probe(['get', 'box', target], signal);
      if (outcome.kind === 'refused') return undefined;
      return parseBox(outcome.result.stdout);
    } catch {
      return undefined;
    }
  }

  /**
   * 不创建 snapshot 地读取单个元素状态，避免核查过程重新绑定模型仍持有的 ref。按角色选择
   * checked 或 expanded 探测；无状态或不可读时返回 undefined，语义是未核实而非失败。
   * `strict` 仅供有独立重试窗口的恢复路径使用，使 Channel 中断可向上传播。
   */
  async state(
    target: string,
    role: string | undefined,
    signal?: AbortSignal,
    strict = false,
  ): Promise<ElementState | undefined> {
    if (!/^@?e\d+$/.test(target.trim())) return undefined;

    const checkedRole = CHECKED_ROLES.has((role ?? '').toLowerCase());
    const command = checkedRole
      ? ['is', 'checked', target]
      : ['get', 'attr', target, 'aria-expanded'];

    try {
      const outcome = await this.channel.probe(command, signal);
      if (outcome.kind === 'refused') return undefined;
      if (outcome.result.exitCode !== 0 && outcome.result.exitCode !== null) {
        return undefined;
      }

      if (checkedRole) {
        const checked = parseChecked(outcome.result.stdout);
        return checked === undefined ? undefined : { checked };
      }

      // 普通按钮缺少 aria-expanded，必须保留为未知，不能伪造为折叠状态。
      const expanded = extractValue(outcome.result.stdout);
      if (expanded !== 'true' && expanded !== 'false') return undefined;
      return { expanded: expanded === 'true' };
    } catch (error) {
      if (strict) throw error;
      return undefined;
    }
  }

  /**
   * 等待可观察条件而非固定延时；超时也是页面事实，表示条件未在期限内成立。
   */
  async waitFor(
    condition: { kind: 'text' | 'selector'; value: string },
    signal?: AbortSignal,
  ): Promise<Observation> {
    return this.observe(['wait', condition.kind, condition.value], signal);
  }

  /** 返回当前浏览器会话自上次 snapshot 以来的差异，供 Kernel 与 Gate 判断页面变化。 */
  async changes(signal?: AbortSignal): Promise<Observation> {
    return this.observe(['diff', 'snapshot'], signal);
  }

  /**
   * 解析元素的页面角色与可读标签，供确认卡和敏感度分类使用。无法解析时返回 undefined，
   * 调用方仍可如实展示原始 ref，不能凭空补充目标身份。
   */
  async describe(
    target: string,
    signal?: AbortSignal,
  ): Promise<{ label: string; role?: string } | undefined> {
    const ref = /^@?(e\d+)$/.exec(target.trim());
    if (!ref) return undefined;

    try {
      const outcome = await this.channel.probe(['snapshot', '-i'], signal);
      if (outcome.kind === 'refused') return undefined;
      return describeRef(outcome.result.stdout, ref[1]!);
    } catch {
      return undefined;
    }
  }

  /**
   * 读取当前完整 ref→身份映射，供新鲜度检查发现“同一 ref 已指向其他元素”。页面不可读时
   * 默认返回空映射，其含义是未知而非页面没有元素；`strict` 时传播 Channel 中断。
   */
  async refMap(
    signal?: AbortSignal,
    strict = false,
  ): Promise<Map<string, RefIdentity>> {
    try {
      const outcome = await this.channel.probe(['snapshot', '-i'], signal);
      if (outcome.kind === 'refused') return new Map();
      return parseRefMap(outcome.result.stdout);
    } catch (error) {
      if (strict) throw error;
      return new Map();
    }
  }

  /**
   * 在身份映射上按需补充表格列。几何探测成本较高，只有需要区分同 role/name 单元格的
   * Gate 路径应调用；默认在无法解析列时仍保留基础身份，`strict` 时传播 Channel 中断。
   */
  async refMapWithColumns(
    signal?: AbortSignal,
    strict = false,
  ): Promise<Map<string, RefIdentity>> {
    const identities = await this.refMap(signal, strict);
    if (identities.size === 0) return identities;

    try {
      // 渲染形式携带表头布局；JSON ref 映射只提供身份，不提供几何关系。
      const outcome = await this.channel.read(['snapshot', '-i'], signal);
      if (outcome.kind === 'refused') return identities;

      const columns = await resolveColumns(outcome.result.stdout, this, signal);
      for (const { ref, column } of columns) {
        const identity = identities.get(ref);
        if (identity) identities.set(ref, { ...identity, column });
      }
    } catch (error) {
      if (strict) throw error;
      // 列探测失败时保留 role/name，不猜测列身份。
    }
    return identities;
  }

  /**
   * 读取浏览器当前 URL，供 credential 与审计摘要绑定页面。不可读时返回空串；URL 摘要是
   * 辅助元数据，探测故障本身不否定用户批准。`strict` 仅让 Channel 中断向恢复重试传播。
   */
  async currentUrl(signal?: AbortSignal, strict = false): Promise<string> {
    try {
      const outcome = await this.channel.probe(['get', 'url'], signal);
      if (outcome.kind === 'refused') return '';
      const text = outcome.result.stdout.trim();
      if (!text) return '';
      try {
        const parsed = JSON.parse(text) as { data?: { url?: unknown } };
        if (parsed?.data?.url) return String(parsed.data.url);
      } catch {
        /* 非 JSON envelope 时使用原始文本。 */
      }
      return text;
    } catch (error) {
      if (strict) throw error;
      return '';
    }
  }

  /**
   * 为 Completion Gate 重放一条已持久化的确定性读取。
   *
   * @remarks 命令白名单排除导航、滚动、等待与文件输出；Channel 仍会再次做读写分类。
   */
  async taskEvidenceRead(
    command: readonly string[],
    signal?: AbortSignal,
  ): Promise<Observation> {
    if (!isTaskEvidenceBrowserCommand(command)) {
      return {
        command,
        text: 'The persisted task evidence command is not safe to replay.',
        exitCode: null,
      };
    }
    const observation = await this.observe(command, signal);
    if (command[0] !== 'snapshot' || observation.exitCode !== 0) return observation;
    try {
      const cells = await resolveColumns(observation.text, this, signal);
      return cells.length > 0
        ? { ...observation, text: annotateColumns(observation.text, cells) }
        : observation;
    } catch {
      return observation;
    }
  }

  private async observe(
    argv: readonly string[],
    signal?: AbortSignal,
  ): Promise<Observation> {
    const outcome = await this.channel.read(argv, signal);

    // 拒绝也是可供模型调整路线的观察结果，不转换成促使盲目重试的异常。
    if (outcome.kind === 'refused') {
      return { command: argv, text: outcome.message, exitCode: null };
    }
    return toObservation(argv, outcome.result);
  }
}

/**
 * 从 probe envelope 提取字段值，并兼容原始文本响应。缺失或 null 表示确实读到空值，
 * 与探测本身失败的 undefined 语义不同。
 */
function extractValue(stdout: string): string {
  const text = stdout.trim();
  if (!text) return '';

  try {
    const parsed = JSON.parse(text) as { data?: unknown };
    if (parsed && typeof parsed === 'object' && parsed.data !== undefined) {
      if (parsed.data === null) return '';
      if (typeof parsed.data !== 'object') return String(parsed.data).trim();
      const data = parsed.data as { value?: unknown; html?: unknown };
      const value = data.value !== undefined ? data.value : data.html;
      return value === null || value === undefined ? '' : String(value).trim();
    }
  } catch {
    // 非 JSON envelope 时保留浏览器返回的原始文本。
  }

  return text;
}

/**
 * 从 `is checked` envelope 提取布尔状态；非布尔值返回 undefined，保持“未读取”与 false
 * 这一真实页面状态的区别。
 */
function parseChecked(stdout: string): boolean | undefined {
  const text = stdout.trim();
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text) as { data?: { checked?: unknown } };
    const checked = parsed?.data?.checked;
    return typeof checked === 'boolean' ? checked : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 从 `get box` envelope 读取命名坐标。缺失或非数值坐标整体视为不可测，避免用残缺几何
 * 制造页面已移动的假象。
 */
function parseBox(
  stdout: string,
): { x: number; y: number; width?: number } | undefined {
  const text = stdout.trim();
  if (!text) return undefined;

  try {
    const parsed = JSON.parse(text) as {
      data?: { x?: unknown; y?: unknown; width?: unknown };
    };
    const { x, y, width } = parsed?.data ?? {};
    if (typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y)) {
      // width 仅供区间计算；只有位置的 box 对滚动核查仍然有效。
      return typeof width === 'number' && Number.isFinite(width)
        ? { x, y, width }
        : { x, y };
    }
  } catch {
    // 无法解析 envelope 时不返回部分坐标。
  }
  return undefined;
}

/**
 * 解析单个 ref 的角色与标签。身份优先来自浏览器 JSON 映射，文本形式仅作兼容回退；无名
 * 元素的当前值可以作为展示标签，但绝不能提升为 accessible name。
 */
export function describeRef(
  snapshot: string,
  ref: string,
): { label: string; role?: string } | undefined {
  const entry = parseRefMap(snapshot).get(ref);
  if (!entry) return undefined;
  const { role, name } = entry;
  if (!role && !name) return undefined;

  // 展示标签可回退到当前值或 role；身份映射仍保持真实的空 name。
  const label = name || valueOf(snapshot, ref) || role;
  return { label, ...(role ? { role } : {}) };
}

/** 读取 ref 行 `]:` 后的渲染值，仅用于人类可读展示。 */
function valueOf(snapshot: string, ref: string): string {
  if (snapshot.trimStart().startsWith('{')) return '';
  const marker = new RegExp(`\\bref=${ref}\\b`);
  const line = snapshot.split('\n').find((l) => marker.test(l));
  return line ? (/\]\s*:\s*(.+)$/.exec(line)?.[1]?.trim() ?? '') : '';
}

/**
 * 将 JSON envelope 或渲染 snapshot 统一解析为 ref→身份映射。只有带引号的 accessible name
 * 才进入身份；行尾当前值不参与身份比较，避免传输格式切换造成伪新鲜度变化。
 */
export function parseRefMap(text: string): Map<string, RefIdentity> {
  const out = new Map<string, RefIdentity>();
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
            role: typeof entry.role === 'string' ? entry.role.trim() : '',
            name: typeof entry.name === 'string' ? entry.name.trim() : '',
          });
        }
        return out;
      }
    } catch {
      // 非 JSON envelope 时继续解析渲染文本。
    }
  }

  for (const line of text.split('\n')) {
    // 精确匹配 ref 边界，并允许名称与 ref 之间存在其他属性。
    const m = /^\s*-?\s*([a-zA-Z]+)\s*(?:"((?:[^"\\]|\\.)*)")?[^[]*\[[^\]]*\bref=(e\d+)\b/.exec(
      line,
    );
    if (!m) continue;
    const [, role, quoted, ref] = m;

    // 当前值不能提升为 name，否则 JSON 与文本形式会为同一元素生成不同身份。
    out.set(ref!, {
      role: role ?? '',
      name: quoted?.replace(/\\(.)/g, '$1').trim() ?? '',
    });
  }
  return out;
}

function toObservation(
  command: readonly string[],
  result: ChannelResult,
): Observation {
  return {
    command,
    text: result.stdout,
    ...(result.stderr ? { errorText: result.stderr } : {}),
    exitCode: result.exitCode,
  };
}
