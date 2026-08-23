import {
  ChannelAbortError,
  type FixedProgramRunner,
  type VerifiedChannelOutcome,
} from '../../src/harness/channel/channel.js';
import type { ApprovalCredential } from '../../src/harness/gate/credential.js';
import type {
  CapabilityPackageResources,
  JsonValue,
  PageCapabilityRuntimePort,
} from '../../src/harness/capability/sdk/types.js';

export type WindowedTextRuntime = {
  kind: 'windowed-text';
  scan: string;
  scroll: string;
  seek: string;
  text: string;
  uniform: Readonly<Record<string, { column: string; slots: number }>>;
  collection?: { field: string; row: string; column: string };
  context?: { token: string; value: JsonValue };
};

export type WindowedCapabilityIdentity = {
  id: string;
  version: string;
};

export interface WindowedTextTarget {
  id: string;
  row: string;
  column: string;
  slot: number;
  before: string;
  after: string;
  /** 模型明确点选的单元格必须逐项显示在确认卡上，不能被 uniform 汇总。 */
  exact?: boolean;
}

export interface WindowedTextSkip {
  target: string;
  reason: string;
}

const WINDOWED_TEXT_PLAN = Symbol('WindowedTextPlan');

/**
 * 已完成预检并绑定页面身份的复合写清单。未导出的 Symbol 品牌在类型层阻止普通调用方
 * 自行构造；它不是安全凭证，真正执行仍必须携带 Gate 签发的一次性 credential。
 */
export interface WindowedTextPlan {
  readonly [WINDOWED_TEXT_PLAN]: true;
  readonly capability: WindowedCapabilityIdentity;
  readonly resources: CapabilityPackageResources;
  readonly operation: string;
  readonly runtime: WindowedTextRuntime;
  readonly binding: string;
  readonly url: string;
  readonly totalRows: number;
  readonly rowOrder: readonly string[];
  readonly targets: readonly WindowedTextTarget[];
  readonly skips: readonly WindowedTextSkip[];
  readonly intentionalSkips: readonly string[];
}

/** 为 durable expected-before/after 对账生成不含 DOM ref 的稳定表格状态。 */
export function windowedTextPlanState(
  plan: WindowedTextPlan,
  side: 'before' | 'after',
): string {
  return JSON.stringify({
    url: plan.url,
    totalRows: plan.totalRows,
    targets: plan.targets.map((target) => ({
      id: target.id,
      value: windowedTextComparableValue(target[side]),
    })),
  });
}

/**
 * 在虚拟表格上实现两阶段复合写：先遍历所有窗口生成稳定 manifest，再在批准后按语义行定位
 * 执行并逐格回读。DOM 细节全部由 artifact 固定程序拥有，本类只维护完整性、绑定和停止条件。
 */
export class WindowedTextExecutor {
  constructor(
    private readonly channel: PageCapabilityRuntimePort,
    private readonly resources: CapabilityPackageResources,
  ) {}

  /**
   * 遍历 artifact 声明的虚拟文本表格，生成完整且稳定的写入清单。prepare 只读取页面，
   * 任何歧义、缺行或页面身份变化都在 Gate 确认前 fail-closed。
   */
  async prepare(
    capability: WindowedCapabilityIdentity,
    operation: string,
    runtime: WindowedTextRuntime,
    input: JsonValue,
    signal?: AbortSignal,
  ): Promise<{ ok: true; plan: WindowedTextPlan } | { ok: false; message: string }> {
    const run: FixedProgramRunner = (program, currentSignal) =>
      this.channel.runFixedProgram(program, currentSignal);
    const firstResult = await run(windowedProgram(this.resources, runtime, 'scan'), signal);
    const first = findWindowedScan(firstResult.stdout);
    if (!first || !first.url || !first.totalRows || first.totalRows < 1) {
      return { ok: false, message: 'The editable grid must expose a stable URL and total row count before a manifest can be prepared.' };
    }
    if (first.reason === 'duplicate-row-keys') {
      return { ok: false, message: 'The editable grid does not expose unique semantic row keys. Nothing was written.' };
    }
    const request = requestedWindowedValues(input, first.columns ?? [], runtime);
    if (!request.ok) return request;
    const requested = request.values;

    const targets = new Map<string, WindowedTextTarget>();
    const skips = new Map<string, WindowedTextSkip>();
    const rows = new Set<string>();
    const collect = (window: WindowedTextWindow): string | undefined => {
      if (window.url !== first.url || window.totalRows !== first.totalRows) {
        return 'The page changed while the editable grid was being prepared. Nothing was written.';
      }
      for (const row of window.rows) rows.add(row);
      for (const skip of window.skips) {
        const prior = skips.get(skip.target);
        if (prior && prior.reason !== skip.reason) return `Ambiguous grid target ${skip.target}.`;
        skips.set(skip.target, skip);
      }
      for (const target of window.targets) {
        const prior = targets.get(target.id);
        if (prior && (prior.before !== target.before || prior.after !== target.after)) {
          return `Ambiguous grid target ${target.id}.`;
        }
        targets.set(target.id, target);
      }
      return undefined;
    };

    const movedToStart = await run(windowedProgram(this.resources, runtime, 'scroll', { __SELLGENT_FRACTION__: 0 }), signal);
    if (movedToStart.exitCode !== 0 && movedToStart.exitCode !== null) {
      return { ok: false, message: movedToStart.stderr || movedToStart.stdout || 'The virtual grid did not accept the scroll.' };
    }
    await pause(350, signal);
    const firstWindow = await this.readWindowedTextWindow(capability, runtime, requested, signal, run);
    if (!firstWindow.ok) return { ok: false, message: firstWindow.message };
    const firstProblem = collect(firstWindow.window);
    if (firstProblem) return { ok: false, message: firstProblem };

    const rendered = Math.max(1, firstWindow.window.rows.length);
    // 预检尚不知道完整行顺序，不能按行名 seek 尚未见过的目标。以半窗口间隔采样，使相邻
    // 虚拟窗口充分重叠；收集到稳定 rowOrder 后，执行阶段才能精确 seek 待处理行。
    const windows = Math.max(1, Math.ceil(first.totalRows / Math.max(1, Math.floor(rendered / 2))));
    for (let step = 1; step <= windows && rows.size < first.totalRows; step++) {
      const moved = await run(windowedProgram(this.resources, runtime, 'scroll', { __SELLGENT_FRACTION__: step / windows }), signal);
      if (moved.exitCode !== 0 && moved.exitCode !== null) {
        return { ok: false, message: moved.stderr || moved.stdout || 'The virtual grid did not accept the scroll.' };
      }
      await pause(350, signal);
      const next = await this.readWindowedTextWindow(capability, runtime, requested, signal, run);
      if (!next.ok) return next;
      const problem = collect(next.window);
      if (problem) return { ok: false, message: problem };
    }

    if (rows.size !== first.totalRows) {
      return { ok: false, message: `Only ${rows.size} of ${first.totalRows} rows could be prepared. Nothing was written.` };
    }
    const missingRows = [...new Set(requested.flatMap((target) => target.row ? [target.row] : []))]
      .filter((row) => !rows.has(row));
    if (missingRows.length > 0) {
      return { ok: false, message: `Requested grid rows were not found: ${missingRows.join(', ')}. Nothing was written.` };
    }
    const expected = requested.reduce((count, target) => count + (target.row ? 1 : first.totalRows!), 0);
    if (targets.size + skips.size !== expected) {
      return { ok: false, message: 'The grid did not provide one unambiguous result for every requested cell. Nothing was written.' };
    }

    const exactIds = request.exactIds;
    const sortedTargets = [...targets.values()]
      .map((target) => exactIds.has(target.id) ? { ...target, exact: true } : target)
      .sort((a, b) => a.id.localeCompare(b.id));
    const sortedSkips = [...skips.values()].sort((a, b) => a.target.localeCompare(b.target));
    const intentionalSkips = request.skipColumns;
    const binding = windowedManifestBinding(capability, operation, first.url, first.totalRows, sortedTargets, sortedSkips, intentionalSkips);
    return {
      ok: true,
      plan: {
        [WINDOWED_TEXT_PLAN]: true,
        capability,
        resources: this.resources,
        operation,
        runtime,
        binding,
        url: first.url,
        totalRows: first.totalRows,
        rowOrder: [...rows],
        targets: sortedTargets,
        skips: sortedSkips,
        intentionalSkips,
      },
    };
  }

  /**
   * 执行已批准清单，并独立回读每个目标。credential 同时绑定 manifest 内容和页面 URL，
   * 且在获得固定程序 runner 前即被消费，避免批准后替换目标或重放。
   */
  async apply(
    plan: WindowedTextPlan,
    credential: ApprovalCredential,
    signal?: AbortSignal,
  ): Promise<VerifiedChannelOutcome> {
    if (!isWindowedTextPlan(plan)) {
      return { kind: 'refused', message: 'Invalid composite write manifest.' };
    }

    const targets = new Map(plan.targets.map((target) => [target.id, target]));
    const rowOrder = new Set(plan.rowOrder);
    if (
      rowOrder.size !== plan.totalRows
      || [...targets.values()].some((target) => !rowOrder.has(target.row))
    ) {
      return {
        kind: 'refused',
        message: 'The prepared manifest does not bind every target to the complete stable row order.',
      };
    }

    const approved = await this.channel.withApprovedFixedProgramExecution(
      credential,
      {
        target: `capability-manifest:${plan.binding}`,
        pageDigest: plan.url,
      },
      (run) => this.executeApproved(plan, run, signal),
    );
    if (!approved.ok) {
      return {
        kind: 'refused',
        message: approved.reason === 'invalid_credential'
          ? 'Invalid or already-used approval credential.'
          : 'The approval does not bind this capability manifest and page.',
      };
    }
    return approved.value.kind === 'refused'
      ? approved.value
      : { ...approved.value, audit: approved.audit };
  }

  /**
   * 在已消费 credential 的短生命周期 runner 内完成写入与回读。
   * 每轮优先 seek 尚未完成的语义行；连续三次没有进展即停止，部分写入返回 intent failure，
   * 禁止在未确认表格状态下继续扩大操作。
   */
  private async executeApproved(
    plan: WindowedTextPlan,
    run: FixedProgramRunner,
    signal?: AbortSignal,
  ): Promise<VerifiedChannelOutcome> {
    const targets = new Map(plan.targets.map((target) => [target.id, target]));
    const targetIdsByRow = new Map<string, string[]>();
    for (const target of targets.values()) {
      const ids = targetIdsByRow.get(target.row);
      if (ids) ids.push(target.id);
      else targetIdsByRow.set(target.row, [target.id]);
    }
    const coverPendingRows = async (
      completed: Set<string>,
      visitWindow: () => Promise<string | undefined>,
      phase: 'write' | 'readback',
    ): Promise<string | undefined> => {
      let stalled = 0;
      for (let attempt = 0; attempt < plan.totalRows + 4 && completed.size < targets.size; attempt++) {
        const row = plan.rowOrder.find((candidate) => {
          const ids = targetIdsByRow.get(candidate);
          return ids?.some((id) => !completed.has(id)) ?? false;
        });
        if (!row) break;
        const rowIndex = plan.rowOrder.indexOf(row);
        const fraction = plan.totalRows <= 1 ? 0 : rowIndex / (plan.totalRows - 1);
        const moved = await run(windowedProgram(plan.resources, plan.runtime, 'seek', {
          __SELLGENT_ROW_KEY__: row,
          __SELLGENT_FRACTION__: fraction,
        }), signal);
        if (moved.exitCode !== 0 && moved.exitCode !== null) {
          return moved.stderr || moved.stdout || `The virtual grid could not seek to ${row}.`;
        }
        await pause(500, signal);
        const before = completed.size;
        const problem = await visitWindow();
        if (problem) return problem;
        stalled = completed.size === before ? stalled + 1 : 0;
        if (stalled >= 3) {
          return `The ${phase} could not reach pending row ${row} after three semantic seeks.`;
        }
      }
      return completed.size === targets.size
        ? undefined
        : `Only ${completed.size} of ${targets.size} approved text cells completed ${phase}.`;
    };
    const written = new Set<string>();
    const writeWindow = async (): Promise<string | undefined> => {
      const pending = [...targets.values()].filter((target) => !written.has(target.id));
      if (pending.length === 0) return undefined;
      const outcomes = await this.runWindowedTextPrograms(plan.capability, plan.runtime, 'write', pending, signal, run);
      if (!outcomes.ok) return outcomes.message;
      for (const outcome of outcomes.windows) {
        if (outcome.url !== plan.url || outcome.totalRows !== plan.totalRows) {
          return 'The grid identity changed while the approved write was running.';
        }
        for (const id of outcome.written) written.add(id);
        if (outcome.error) return outcome.error;
      }
      return undefined;
    };

    const movedToStart = await run(windowedProgram(plan.resources, plan.runtime, 'scroll', { __SELLGENT_FRACTION__: 0 }), signal);
    if (movedToStart.exitCode !== 0 && movedToStart.exitCode !== null) {
      return { kind: 'refused', message: movedToStart.stderr || movedToStart.stdout || 'The virtual grid did not accept the scroll.' };
    }
    await pause(350, signal);
    let failure = await writeWindow();
    if (!failure && written.size < targets.size) {
      failure = await coverPendingRows(written, writeWindow, 'write');
    }

    let observed: WindowedTextWindow | undefined;
    const readBack = new Set<string>();
    if (!failure && written.size === targets.size) {
      const checkWindow = async (): Promise<string | undefined> => {
        const pending = [...targets.values()].filter((target) => !readBack.has(target.id));
        if (pending.length === 0) return undefined;
        const outcomes = await this.runWindowedTextPrograms(plan.capability, plan.runtime, 'read', pending, signal, run);
        if (!outcomes.ok) return outcomes.message;
        for (const next of outcomes.windows) {
          observed = next;
          if (observed.url !== plan.url || observed.totalRows !== plan.totalRows) {
            return 'The grid identity changed before readback completed.';
          }
          for (const target of observed.targets) {
            const expected = targets.get(target.id);
            if (!expected || !windowedTextValuesEqual(target.before, expected.after)) {
              return `Readback did not match the approved value for ${target.id}: expected ${expected?.after ?? '(missing)'}, observed ${target.before}.`;
            }
            readBack.add(target.id);
          }
          if (observed.error) return observed.error;
        }
        return undefined;
      };
      const movedToReadStart = await run(windowedProgram(plan.resources, plan.runtime, 'scroll', { __SELLGENT_FRACTION__: 0 }), signal);
      if (movedToReadStart.exitCode !== 0 && movedToReadStart.exitCode !== null) {
        failure = movedToReadStart.stderr || movedToReadStart.stdout || 'The virtual grid did not accept the scroll.';
      } else {
        await pause(350, signal);
        failure = await checkWindow();
      }
      if (!failure && readBack.size < targets.size) {
        failure = await coverPendingRows(readBack, checkWindow, 'readback');
      }
    }

    const complete = !failure && written.size === targets.size && readBack.size === targets.size;
    const summary = {
      ok: complete,
      totalRows: plan.totalRows,
      approvedTextCells: targets.size,
      written: written.size,
      verified: readBack.size,
      skippedColumns: plan.intentionalSkips,
      skipped: plan.skips,
      ...(failure ? { error: failure } : {}),
    };
    return {
      kind: 'ran',
      verbClass: 'write',
      result: { exitCode: complete ? 0 : 1, stdout: JSON.stringify(summary), stderr: '' },
      verdict: complete
        ? { ok: true, observed: `${readBack.size} approved text cells read back across ${plan.totalRows} rows.` }
        : { ok: false, failure: written.size > 0 ? 'intent' : 'execution', observed: failure || 'The complete capability manifest was not verified.', nextStep: 'Stop. Inspect the grid before any further write.' },
    };
  }

  private async readWindowedTextWindow(
    capability: WindowedCapabilityIdentity,
    runtime: WindowedTextRuntime,
    requested: readonly WindowedTextRequestedValue[],
    signal: AbortSignal | undefined,
    run: FixedProgramRunner,
  ): Promise<{ ok: true; window: WindowedTextWindow } | { ok: false; message: string }> {
    const outcomes = await this.runWindowedTextPrograms(capability, runtime, 'read', requested, signal, run);
    if (!outcomes.ok) return outcomes;
    try {
      return { ok: true, window: mergeWindowedTextWindows(outcomes.windows) };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : 'The grid changed while being read.' };
    }
  }

  /**
   * 将页面程序保持在操作系统 argv 限制以内。表格目标作为数据嵌入封闭程序，而非独立 CLI
   * 参数；大量精确单元格会使单个 eval 参数过大。分批只改变传输，不改变批准范围：每个目标
   * 仍来自同一 manifest，并在写后逐项回读。
   */
  private async runWindowedTextPrograms(
    capability: WindowedCapabilityIdentity,
    runtime: WindowedTextRuntime,
    mode: 'read' | 'write',
    targets: readonly (WindowedTextRequestedValue | WindowedTextTarget)[],
    signal: AbortSignal | undefined,
    run: FixedProgramRunner,
  ): Promise<{ ok: true; windows: WindowedTextWindow[] } | { ok: false; message: string }> {
    const windows: WindowedTextWindow[] = [];
    let chunks: (WindowedTextRequestedValue | WindowedTextTarget)[][];
    try {
      chunks = windowedTextProgramChunks(this.resources, runtime, mode, targets);
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : 'The grid request was too large to send safely.' };
    }
    for (const chunk of chunks) {
      const result = await run(windowedProgram(this.resources, runtime, 'text', {
        __SELLGENT_PAYLOAD__: { mode, targets: chunk },
      }), signal);
      const window = windowedTextWindowFrom(result.stdout);
      const action = mode === 'write' ? 'write' : 'read';
      if (result.exitCode !== 0 && result.exitCode !== null) {
        return { ok: false, message: result.stderr || result.stdout || `The grid ${action} did not run.` };
      }
      if (!window?.ok) {
        return { ok: false, message: window?.error || window?.message || `The grid ${action} failed.` };
      }
      windows.push(window);
    }
    return { ok: true, windows };
  }

}

interface WindowedRow {
  key: string;
  label: string;
}

interface WindowedColumn {
  key: string;
  label: string;
}

interface WindowedScan {
  ok: boolean;
  reason?: string;
  url?: string;
  totalRows?: number | null;
  virtual?: boolean;
  columns?: WindowedColumn[];
  renderedRows?: WindowedRow[];
}

function findWindowedScan(value: unknown): WindowedScan | undefined {
  if (typeof value === 'string') {
    try {
      return findWindowedScan(JSON.parse(value));
    } catch {
      const start = value.indexOf('{');
      return start === -1 ? undefined : findWindowedScan(value.slice(start));
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  const scanShape = 'renderedRows' in candidate || 'totalRows' in candidate;
  if (typeof candidate.ok === 'boolean' && scanShape) {
    const rows = candidate.renderedRows;
    if (
      rows === undefined ||
      (Array.isArray(rows) && rows.every((row) => {
        if (!row || typeof row !== 'object') return false;
        const entry = row as Record<string, unknown>;
        return typeof entry.key === 'string' && typeof entry.label === 'string';
      }))
    ) {
      return {
        ok: candidate.ok,
        ...(typeof candidate.reason === 'string' ? { reason: candidate.reason } : {}),
        ...(typeof candidate.url === 'string' ? { url: candidate.url } : {}),
        ...(typeof candidate.totalRows === 'number' || candidate.totalRows === null
          ? { totalRows: candidate.totalRows as number | null }
          : {}),
        ...(typeof candidate.virtual === 'boolean' ? { virtual: candidate.virtual } : {}),
        ...(Array.isArray(candidate.columns) && candidate.columns.every((column) => {
          if (!column || typeof column !== 'object') return false;
          const entry = column as Record<string, unknown>;
          return typeof entry.key === 'string' && typeof entry.label === 'string';
        }) ? { columns: candidate.columns as WindowedColumn[] } : {}),
        ...(Array.isArray(rows) ? { renderedRows: rows as WindowedRow[] } : {}),
      };
    }
  }
  for (const key of ['data', 'result', 'value']) {
    const nested = findWindowedScan(candidate[key]);
    if (nested) return nested;
  }
  return undefined;
}

interface WindowedTextRequestedValue {
  row?: string;
  column: string;
  slot: number;
  after: string;
}

interface WindowedTextWindow {
  ok: boolean;
  url?: string;
  totalRows?: number | null;
  rows: string[];
  targets: WindowedTextTarget[];
  skips: WindowedTextSkip[];
  written: string[];
  error?: string;
  message?: string;
}

/**
 * 将 uniform、精确 cell 与 matrix 三种输入归一化为无重叠目标，并验证列、slot 和重复项。
 * 返回的 exactIds 决定确认卡展示粒度，skipColumns 只表达用户明确要求保持不动的列。
 */
function requestedWindowedValues(
  input: JsonValue,
  columns: readonly WindowedColumn[],
  runtime: WindowedTextRuntime,
): {
  ok: true;
  values: WindowedTextRequestedValue[];
  exactIds: ReadonlySet<string>;
  skipColumns: readonly string[];
} | { ok: false; message: string } {
  if (!isJsonObject(input)) return { ok: false, message: 'Capability input must be an object.' };
  const knownColumns = new Set(columns.map((column) => column.key));
  const collection = runtime.collection;
  if (collection) {
    if (!knownColumns.has(collection.column)) {
      return { ok: false, message: `Requested collection column was not detected: ${collection.column}. Nothing was written.` };
    }
    const requested = input[collection.field];
    if (!Array.isArray(requested) || requested.length === 0 || requested.some((item) => typeof item !== 'string' || !item.trim())) {
      return { ok: false, message: `Capability input.${collection.field} must be a non-empty array of non-empty strings.` };
    }
    const normalized = (requested as readonly string[]).map((item) => item.trim()).sort();
    if (new Set(normalized).size !== normalized.length) {
      return { ok: false, message: `Capability input.${collection.field} must not contain duplicates.` };
    }
    const id = `${collection.row}\u0001${collection.column}\u00010`;
    return {
      ok: true,
      values: [{ row: collection.row, column: collection.column, slot: 0, after: JSON.stringify(normalized) }],
      exactIds: new Set([id]),
      skipColumns: [],
    };
  }
  const values: WindowedTextRequestedValue[] = [];
  const uniform = new Set<string>();
  const requestedUniform = input.values;
  if (requestedUniform !== undefined && !isJsonObject(requestedUniform)) {
    return { ok: false, message: 'Capability input.values must be an object.' };
  }
  for (const [name, specification] of Object.entries(runtime.uniform)) {
    const value = requestedUniform?.[name];
    if (value === undefined) continue;
    if (specification.slots === 1) {
      if (typeof value !== 'string') return { ok: false, message: `Capability input.values.${name} must be text.` };
      uniform.add(`${specification.column}\u00010`);
      values.push({ column: specification.column, slot: 0, after: value });
      continue;
    }
    if (!Array.isArray(value) || value.length === 0 || value.length > specification.slots || value.some((item) => typeof item !== 'string')) {
      return { ok: false, message: `Capability input.values.${name} must contain one to ${specification.slots} text values.` };
    }
    for (const [slot, item] of value.entries()) {
      uniform.add(`${specification.column}\u0001${slot}`);
      values.push({ column: specification.column, slot, after: item as string });
    }
  }
  const slotsByColumn = new Map<string, number>();
  for (const specification of Object.values(runtime.uniform)) {
    const prior = slotsByColumn.get(specification.column);
    if (prior !== undefined && prior !== specification.slots) {
      return {
        ok: false,
        message: `Capability runtime declares conflicting slot counts for ${specification.column}.`,
      };
    }
    slotsByColumn.set(specification.column, specification.slots);
  }
  const exact = new Set<string>();
  const cells = input.cells;
  if (cells !== undefined && !Array.isArray(cells)) {
    return { ok: false, message: 'Capability input.cells must be an array.' };
  }
  for (const rawCell of cells ?? []) {
    if (!isJsonObject(rawCell)) return { ok: false, message: 'Every exact cell must be an object.' };
    const rowKey = rawCell.rowKey;
    const columnKey = rawCell.columnKey;
    const rawSlot = rawCell.slot ?? 0;
    const value = rawCell.value;
    if (typeof rowKey !== 'string' || !rowKey.trim() || typeof columnKey !== 'string' || !columnKey.trim()
      || typeof rawSlot !== 'number' || !Number.isInteger(rawSlot) || rawSlot < 0 || typeof value !== 'string') {
      return { ok: false, message: 'Every exact grid cell needs a non-empty rowKey and columnKey, text value, and non-negative integer slot.' };
    }
    if (!knownColumns.has(columnKey)) {
      return { ok: false, message: `Requested grid column was not detected: ${columnKey}. Nothing was written.` };
    }
    const slot = rawSlot;
    const field = `${columnKey}\u0001${slot}`;
    if (uniform.has(field)) {
      return { ok: false, message: `Exact grid cell overlaps a uniform value: ${rowKey} / ${columnKey}[${slot + 1}].` };
    }
    const id = `${rowKey}\u0001${field}`;
    if (exact.has(id)) {
      return { ok: false, message: `Exact grid cell was requested more than once: ${rowKey} / ${columnKey}[${slot + 1}].` };
    }
    exact.add(id);
    values.push({ row: rowKey, column: columnKey, slot, after: value });
  }
  const matrix = input.matrix;
  if (matrix !== undefined) {
    if (!isJsonObject(matrix) || !Array.isArray(matrix.columnKeys) || !Array.isArray(matrix.rows)) {
      return { ok: false, message: 'Capability input.matrix needs columnKeys and rows arrays.' };
    }
    const columnKeys = matrix.columnKeys;
    if (columnKeys.length === 0 || columnKeys.some((key) => typeof key !== 'string' || !key.trim())) {
      return { ok: false, message: 'Every matrix columnKey must be non-empty text.' };
    }
    if (new Set(columnKeys).size !== columnKeys.length) return { ok: false, message: 'Matrix columnKeys must not repeat.' };
    for (const columnKey of columnKeys as string[]) {
      if (!knownColumns.has(columnKey)) return { ok: false, message: `Requested grid column was not detected: ${columnKey}. Nothing was written.` };
    }
    for (const rawRow of matrix.rows) {
      if (!isJsonObject(rawRow) || typeof rawRow.rowKey !== 'string' || !rawRow.rowKey.trim() || !Array.isArray(rawRow.values)
        || rawRow.values.length !== columnKeys.length || rawRow.values.some((value) => typeof value !== 'string')) {
        return { ok: false, message: 'Every matrix row needs one non-empty rowKey and one text value per column.' };
      }
      for (let index = 0; index < columnKeys.length; index++) {
        const column = columnKeys[index] as string;
        const expanded = matrixSlotValues(
          rawRow.values[index] as string,
          slotsByColumn.get(column) ?? 1,
        );
        if (!expanded.ok) {
          return {
            ok: false,
            message: `Matrix cell ${rawRow.rowKey} / ${column} ${expanded.message} Nothing was written.`,
          };
        }
        for (const [slot, after] of expanded.values.entries()) {
          const field = `${column}\u0001${slot}`;
          if (uniform.has(field)) return { ok: false, message: `Matrix cell overlaps a uniform value: ${rawRow.rowKey} / ${column}[${slot + 1}].` };
          const id = `${rawRow.rowKey}\u0001${field}`;
          if (exact.has(id)) return { ok: false, message: `Exact grid cell was requested more than once: ${rawRow.rowKey} / ${column}[${slot + 1}].` };
          exact.add(id);
          values.push({ row: rawRow.rowKey, column, slot, after });
        }
      }
    }
  }
  const requestedSkips = input.skipColumns;
  if (requestedSkips !== undefined && (!Array.isArray(requestedSkips) || requestedSkips.some((column) => typeof column !== 'string' || !column.trim()))) {
    return { ok: false, message: 'Capability input.skipColumns must be an array of non-empty column keys.' };
  }
  return values.length > 0
    ? { ok: true, values, exactIds: exact, skipColumns: [...new Set((requestedSkips ?? []) as string[])].sort() }
    : { ok: false, message: 'Choose at least one artifact-declared uniform value, exact grid cell, or matrix cell.' };
}

function matrixSlotValues(
  value: string,
  slots: number,
): { ok: true; values: string[] } | { ok: false; message: string } {
  if (slots === 1) return { ok: true, values: [value] };
  const values = value
    .trim()
    .split(/\s*(?:[xX×*]|[,，])\s*|\s+/u)
    .map((part) => part.trim());
  if (values.length !== slots || values.some((part) => part.length === 0)) {
    return {
      ok: false,
      message:
        `must provide exactly ${slots} slot values separated by x, ×, *, comma, or spaces; `
        + `received ${JSON.stringify(value)}.`,
    };
  }
  return { ok: true, values };
}

function windowedManifestBinding(
  capability: WindowedCapabilityIdentity,
  operation: string,
  url: string,
  totalRows: number,
  targets: readonly WindowedTextTarget[],
  skips: readonly WindowedTextSkip[],
  intentionalSkips: readonly string[],
): string {
  // 这是身份绑定而非保密边界。使用结构化 JSON 而非手工拼接，避免行名中的分隔符让两份
  // 不同 manifest 产生相同绑定文本。
  return JSON.stringify({
    capability: { id: capability.id, version: capability.version, operation },
    url,
    totalRows,
    targets,
    skips,
    intentionalSkips: [...intentionalSkips].sort(),
  });
}

export function isWindowedTextPlan(value: unknown): value is WindowedTextPlan {
  return typeof value === 'object' && value !== null && WINDOWED_TEXT_PLAN in value;
}

function windowedTextValuesEqual(observed: string, approved: string): boolean {
  return windowedTextComparableValue(observed) === windowedTextComparableValue(approved);
}

/** 表单可能规范化数字展示；durable 摘要必须复用写后回读已经接受的等价规则。 */
function windowedTextComparableValue(value: string): string {
  const trimmed = value.trim();
  if (trimmed === '') return value;
  const numeric = Number(trimmed);
  return Number.isFinite(numeric) ? String(numeric) : value;
}

function windowedTextWindowFrom(value: unknown): WindowedTextWindow | undefined {
  const found = findWindowedTextWindow(value);
  if (!found) return undefined;
  const rows = Array.isArray(found.rows) && found.rows.every((row) => typeof row === 'string') ? found.rows : [];
  const targets = Array.isArray(found.targets) ? found.targets.filter(isWindowedTextTarget) : [];
  const skips = Array.isArray(found.skips) ? found.skips.filter(isWindowedTextSkip) : [];
  const written = Array.isArray(found.written) && found.written.every((id) => typeof id === 'string') ? found.written : [];
  return {
    ok: found.ok === true,
    ...(typeof found.url === 'string' ? { url: found.url } : {}),
    ...(typeof found.totalRows === 'number' || found.totalRows === null ? { totalRows: found.totalRows } : {}),
    rows,
    targets,
    skips,
    written,
    ...(typeof found.error === 'string' ? { error: found.error } : {}),
    ...(typeof found.message === 'string' ? { message: found.message } : {}),
  };
}

function findWindowedTextWindow(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try {
      return findWindowedTextWindow(JSON.parse(value));
    } catch {
      const start = value.indexOf('{');
      return start === -1 ? undefined : findWindowedTextWindow(value.slice(start));
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.ok === 'boolean' && ('targets' in candidate || 'message' in candidate)) return candidate;
  for (const key of ['data', 'result', 'value']) {
    const nested = findWindowedTextWindow(candidate[key]);
    if (nested) return nested;
  }
  return undefined;
}

function isWindowedTextTarget(value: unknown): value is WindowedTextTarget {
  if (!value || typeof value !== 'object') return false;
  const target = value as Record<string, unknown>;
  return typeof target.id === 'string' && typeof target.row === 'string'
    && typeof target.column === 'string' && typeof target.slot === 'number'
    && typeof target.before === 'string' && typeof target.after === 'string';
}

function isWindowedTextSkip(value: unknown): value is WindowedTextSkip {
  return !!value && typeof value === 'object'
    && typeof (value as Record<string, unknown>).target === 'string'
    && typeof (value as Record<string, unknown>).reason === 'string';
}

// Windows 命令行上限为 32 KiB，其他平台也有各自 argv 预算。保留浏览器全局参数与环境空间，
// 不能依赖当前开发机更宽松的上限。
const MAX_WINDOWED_TEXT_EVAL_BYTES = 24 * 1024;

function windowedTextProgramChunks<T extends WindowedTextRequestedValue | WindowedTextTarget>(
  resources: CapabilityPackageResources,
  runtime: WindowedTextRuntime,
  mode: 'read' | 'write',
  targets: readonly T[],
): T[][] {
  const chunks: T[][] = [];
  let chunk: T[] = [];
  for (const target of targets) {
    const candidate = [...chunk, target];
    if (chunk.length > 0 && windowedTextProgramSize(resources, runtime, mode, candidate) > MAX_WINDOWED_TEXT_EVAL_BYTES) {
      chunks.push(chunk);
      chunk = [target];
    } else {
      chunk = candidate;
    }
    if (windowedTextProgramSize(resources, runtime, mode, chunk) > MAX_WINDOWED_TEXT_EVAL_BYTES) {
      throw new Error('One grid cell is too large to send safely to the browser. Shorten its row label or value and try again.');
    }
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

function windowedTextProgramSize(
  resources: CapabilityPackageResources,
  runtime: WindowedTextRuntime,
  mode: 'read' | 'write',
  targets: readonly (WindowedTextRequestedValue | WindowedTextTarget)[],
): number {
  return Buffer.byteLength(windowedProgram(resources, runtime, 'text', {
    __SELLGENT_PAYLOAD__: { mode, targets },
  }), 'utf8');
}

/** 合并传输分块结果；URL 或总行数变化时拒绝把不同表格窗口拼成同一份事实。 */
function mergeWindowedTextWindows(windows: readonly WindowedTextWindow[]): WindowedTextWindow {
  const first = windows[0];
  if (!first) throw new Error('A grid read produced no windows.');
  const rows = new Set<string>();
  const targets = new Map<string, WindowedTextTarget>();
  const skips = new Map<string, WindowedTextSkip>();
  const written = new Set<string>();
  for (const window of windows) {
    if (window.url !== first.url || window.totalRows !== first.totalRows) {
      throw new Error('The grid identity changed while a virtual window was being read.');
    }
    for (const row of window.rows) rows.add(row);
    for (const target of window.targets) targets.set(target.id, target);
    for (const skip of window.skips) skips.set(skip.target, skip);
    for (const id of window.written) written.add(id);
  }
  return {
    ...first,
    rows: [...rows],
    targets: [...targets.values()],
    skips: [...skips.values()],
    written: [...written],
  };
}


function windowedProgram(
  resources: CapabilityPackageResources,
  runtime: WindowedTextRuntime,
  role: 'scan' | 'scroll' | 'seek' | 'text',
  values: Readonly<Record<string, unknown>> = {},
): string {
  const context = runtime.context;
  return resources.renderProgram(runtime[role], {
    ...(context ? { [context.token]: context.value } : {}),
    ...values,
  });
}

function isJsonObject(value: JsonValue): value is { readonly [key: string]: JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ChannelAbortError());
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new ChannelAbortError());
    }, { once: true });
  });
}
