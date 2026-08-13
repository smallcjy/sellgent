/**
 * Channel 命令分类表。命令只能是已知读取、已知写入或未分类三种；未分类默认拒绝。
 * 该 fail-closed 分支防止上游新增能力在尚未审查时被静默当作读取执行。
 */

/** Channel 对子命令的处理类别。 */
export type VerbClass = 'read' | 'write' | 'unclassified';

/**
 * 只观察的子命令无需确认卡即可到达浏览器。screenshot 和 pdf 虽写本地文件，
 * 但不会改变用户账号状态，因此按读取处理。
 */
const READ_VERBS = new Set<string>([
  'snapshot',
  'get',
  'is',
  'read',
  'wait',
  'diff',
  'screenshot',
  'pdf',
  'session',
  'profiles',
  'console',
  'errors',
  'network',

  // 导航和视口操作不改变用户账号状态，若要求确认会使 Agent 在查看页面前就打断用户。
  // 已知残余风险是少数 URL 可能通过 GET 产生副作用；当前 blast-radius 策略接受该风险，
  // 以避免每一步都确认并培养用户盲目批准。
  'open',
  'goto',
  'navigate',
  'back',
  'forward',
  'reload',
  'scroll',
  'scrollintoview',

  // hover/focus 只揭示菜单或下拉框，不提交页面变更。
  'hover',
  'focus',

  'tab', // list/new/select 为读，close 在下方按写处理。
]);

/**
 * 会改变状态的子命令，每次执行都需要确认策略和 credential。分类以浏览器 CLI 的实际
 * dispatch 行为为依据；headers、offline、state load 会改变后续读取，因此也属于写入。
 */
const WRITE_VERBS = new Set<string>([
  'click',
  'dblclick',
  'fill',
  'type',
  'press',
  'key',
  'keyboard',
  'keydown',
  'keyup',
  'select',
  'check',
  'uncheck',
  'clear',
  'upload',
  'download',
  'drag',
  'tap',
  'mouse',
  'close',
  'cookies',
  'storage',
  'state',
  'headers',
  'offline',
  'setcontent',
  'clipboard',
  'auth',
  'credentials',
  'highlight',
]);

/**
 * tab 和 network 同时包含读写子形态，按首个参数细分，避免 tab close 混入读取路径。
 */
const READ_ONLY_SUBFORMS: Record<string, ReadonlySet<string>> = {
  tab: new Set(['list', 'new', 'select']),
  network: new Set(['requests', 'request', 'har']),
};

/**
 * 分类一条模型子命令。argv 首项是 verb，其余为参数；运行时拥有的全局参数不应出现。
 */
export function classify(argv: readonly string[]): VerbClass {
  const verb = argv[0];
  if (!verb) return 'unclassified';

  // 前导短横线表示模型试图传入全局参数；拒绝而不猜测其真实 verb。
  if (verb.startsWith('-')) return 'unclassified';

  if (READ_VERBS.has(verb)) {
    const readOnlyForms = READ_ONLY_SUBFORMS[verb];
    if (readOnlyForms) {
      const subform = argv[1];
      return subform && readOnlyForms.has(subform) ? 'read' : 'write';
    }
    return 'read';
  }

  if (WRITE_VERBS.has(verb)) return 'write';

  return 'unclassified';
}

/**
 * 未分类拒绝信息包含具体 verb，使维护者能定位应补充的分类，而不是只看到泛化错误。
 */
export function unclassifiedMessage(argv: readonly string[]): string {
  const verb = argv[0] ?? '(empty)';
  return (
    `The browser command "${verb}" is not classified as a read or a write, so it was refused. ` +
    `Commands must be classified before they can run.`
  );
}
