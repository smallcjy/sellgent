interface GeometryReader {
  box(ref: string, signal?: AbortSignal): Promise<{ x: number; y: number; width?: number } | undefined>;
}

/**
 * 为 accessibility snapshot 中彼此断开的表头与单元格补充列身份。匹配使用各自滚动容器
 * 内的相对几何坐标，避免横向滚动后用视口坐标把输入框归到错误列；这里只提供观察事实，
 * 不承担 Gate 的列绑定与写入许可。
 */

/** 一个表头及其在所属滚动容器中的水平区间。 */
interface Column {
  ref: string;
  label: string;
  /** 相对同一表头行最左侧表头的横坐标，避免表头与表体独立滚动造成漂移。 */
  x: number;
  width: number;
  /** 视口纵坐标，用于区分同页多个表格。 */
  y: number;
}

/** 一个表格的表头行及其局部坐标原点。 */
interface HeaderRow {
  y: number;
  /** 最左侧表头的视口横坐标；普通表格用它作为表头和表体共享的原点。 */
  originX: number;
  columns: Column[];
}

/** 已根据几何中心解析出列身份的单元格。 */
export interface CellColumn {
  ref: string;
  column: string;
}

/**
 * 单次 snapshot 的几何探测上限。超限时整批放弃列标注，避免半标注结果制造错误确定性。
 */
const MAX_MEASURED = 250;

/** 渲染 snapshot 中携带 ref 的行。 */
const REF_LINE = /\[(?:[^\]]*\s)?ref=(e\d+)\b/;

/**
 * 解析单元格列身份。无表头、超出探测预算或几何不可读时返回空集合，因为错误列名比缺失
 * 列名更可能诱导模型执行错误写入。
 */
export async function resolveColumns(
  snapshot: string,
  perception: GeometryReader,
  signal?: AbortSignal,
): Promise<CellColumn[]> {
  const headerRefs = collectHeaderRefs(snapshot);
  if (headerRefs.length === 0) return [];

  const cellRefs = collectCellRefs(snapshot);
  if (cellRefs.length === 0) return [];
  if (headerRefs.length + cellRefs.length > MAX_MEASURED) return [];

  const rows = await measureHeaderRows(headerRefs, perception, signal);
  if (rows.length === 0) return [];

  // 同一行的单元格共享一次容器测量，控制几何探测成本。
  const origins = new Map<string, number | undefined>();
  const originOf = async (container: string): Promise<number | undefined> => {
    if (!origins.has(container)) {
      const box = await perception.box(`@${container}`, signal);
      origins.set(container, box?.x);
    }
    return origins.get(container);
  };

  const out: CellColumn[] = [];
  for (const { ref, container } of cellRefs) {
    const box = await perception.box(`@${ref}`, signal);
    if (!box) continue;

    const row = owningRow(rows, box.y);
    if (!row) continue;

    // 独立滚动表体以行容器为原点；普通表格继续使用表头原点。容器不可测时不猜测。
    let origin = row.originX;
    if (container !== undefined) {
      const measured = await originOf(container);
      if (measured === undefined) continue;
      origin = measured;
    }

    const centre = box.x - origin + (box.width ?? 0) / 2;
    const column = row.columns.find((c) => centre >= c.x && centre < c.x + c.width);
    if (column) out.push({ ref, column: column.label });
  }
  return out;
}

/**
 * 将单元格归给其上方最近的表头行，防止同页多个横向区间重叠的表格互相借用列名。
 */
function owningRow(rows: readonly HeaderRow[], y: number): HeaderRow | undefined {
  let best: HeaderRow | undefined;
  for (const row of rows) {
    if (row.y <= y && (!best || row.y > best.y)) best = row;
  }
  return best;
}

/** 收集表头 ref 及页面提供的标签。 */
function collectHeaderRefs(snapshot: string): { ref: string; label: string }[] {
  const out: { ref: string; label: string }[] = [];
  for (const line of snapshot.split('\n')) {
    const m = /^\s*-\s*columnheader\s+"((?:[^"\\]|\\.)*)"\s*\[[^\]]*\bref=(e\d+)\b/.exec(line);
    if (m) out.push({ ref: m[2]!, label: m[1]!.replace(/\\(.)/g, '$1') });
  }
  return out;
}

/**
 * 收集需要列身份的输入控件，并定位同时包含多个控件的最近祖先作为行容器。单控件包装层
 * 不能作为原点，否则每个单元格都会被错误归到第一列。
 */
function collectCellRefs(snapshot: string): { ref: string; container?: string }[] {
  const cells: { ref: string; ancestors: string[] }[] = [];
  /** 当前 ref 祖先栈，最内层位于末尾。 */
  const open: { ref: string; indent: number }[] = [];

  for (const line of snapshot.split('\n')) {
    const m = REF_LINE.exec(line);
    if (!m) continue;
    const indent = line.length - line.trimStart().length;

    while (open.length > 0 && open[open.length - 1]!.indent >= indent) open.pop();

    if (/^\s*-\s*(textbox|combobox|checkbox|spinbutton)\b/.test(line)) {
      cells.push({ ref: m[1]!, ancestors: open.map((a) => a.ref) });
    }
    open.push({ ref: m[1]!, indent });
  }

  const held = new Map<string, number>();
  for (const { ancestors } of cells) {
    for (const ref of ancestors) held.set(ref, (held.get(ref) ?? 0) + 1);
  }

  return cells.map(({ ref, ancestors }) => {
    // 优先选择最内层共享容器，避免退化到整个表格。
    const container = [...ancestors].reverse().find((a) => (held.get(a) ?? 0) > 1);
    return { ref, ...(container ? { container } : {}) };
  });
}

/**
 * 测量表头并按近似纵坐标分组；随后将横坐标平移到各自行原点，使表头与单元格的独立
 * 滚动偏移在比较时相互抵消。
 */
async function measureHeaderRows(
  headers: readonly { ref: string; label: string }[],
  perception: GeometryReader,
  signal?: AbortSignal,
): Promise<HeaderRow[]> {
  const measured: Column[] = [];
  for (const { ref, label } of headers) {
    const box = await perception.box(`@${ref}`, signal);
    if (!box || !box.width) continue;
    measured.push({ ref, label, x: box.x, width: box.width, y: box.y });
  }

  const rows: HeaderRow[] = [];
  for (const column of measured.sort((a, b) => a.y - b.y || a.x - b.x)) {
    const row = rows.find((r) => Math.abs(r.y - column.y) <= SAME_ROW_TOLERANCE);
    if (row) row.columns.push(column);
    else rows.push({ y: column.y, originX: 0, columns: [column] });
  }

  for (const row of rows) {
    row.originX = Math.min(...row.columns.map((c) => c.x));
    for (const column of row.columns) column.x -= row.originX;
  }
  return rows;
}

/** 将子像素布局误差视为同一表头行的纵向容差。 */
const SAME_ROW_TOLERANCE = 4;

/**
 * 将列名写回对应 snapshot 行，使模型读取 ref 时同时获得列身份，无需跨表查找映射。
 */
export function annotateColumns(snapshot: string, cells: readonly CellColumn[]): string {
  if (cells.length === 0) return snapshot;

  const byRef = new Map(cells.map((c) => [c.ref, c.column]));
  return snapshot
    .split('\n')
    .map((line) => {
      const m = REF_LINE.exec(line);
      if (!m) return line;
      const column = byRef.get(m[1]!);
      if (!column) return line;
      return `${line} col="${column}"`;
    })
    .join('\n');
}
