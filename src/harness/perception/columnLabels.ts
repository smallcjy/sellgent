interface GeometryReader {
  box(ref: string, signal?: AbortSignal): Promise<{ x: number; y: number; width?: number } | undefined>;
}

/**
 * Which column is this cell in?
 *
 * A wide table renders in the accessibility snapshot as two unconnected lists —
 * the column headers, then the cells — with nothing tying one to the other:
 *
 *     - columnheader "* 零售价(CNY)" [ref=e248]
 *     - columnheader "* 货值(CNY)"   [ref=e249]
 *     - columnheader "* 商家仓库存"   [ref=e252]
 *     - generic "1602B" [ref=e253]
 *       - textbox "请输入" [ref=e260]
 *       - textbox "请输入" [ref=e261]   ← which column? nothing says.
 *       - textbox "请输入" [ref=e266]
 *
 * The only way to answer is to count positions, and counting is exactly what
 * breaks here. On the AliExpress SKU table a newly chosen country is inserted
 * in the page's own order rather than appended (picking 俄→美→英→加→以 renders
 * as 俄|美|以|英|加), so a position memorised one round is wrong the next. In a
 * recorded session that produced `61.26` + `6556` = `61.266556`: a price typed
 * into the wrong country's cell, reported as success, because `fill` exits 0 and
 * reading the field back returns what was just written.
 *
 * Geometry answers it directly: the header whose horizontal span contains a
 * cell's centre is that cell's column. Verified against the DOM's own
 * header/cell mapping on all nine columns of a live row.
 *
 * **Measured relative to each side's own origin, not to the viewport.** A wide
 * grid puts the header row and the body rows in *separate* scrolling
 * containers, and only the body one moves: `fill` on a cell that is off to the
 * right makes Playwright scroll it into view, after which every cell has a new
 * viewport x while every header still has its old one. Comparing raw viewport
 * numbers across that gap does not fail loudly — each cell lands in some other
 * column's span, so the answer is confidently wrong. Measured on one recorded
 * run: 49% of cells changed column across a snapshot pair with a write between
 * them, against 6% with none, and 30 writes were refused for a column mismatch
 * that a byte-identical retry then cleared.
 *
 * Subtracting an origin that travels with each side removes the difference.
 * Cells are measured against their own row container — the `generic [ref=…]`
 * the snapshot already indents them under — and headers against the leftmost
 * header. Whatever either container's scroll offset happens to be, the
 * containment test sees the same numbers. Verified three ways on
 * `fixtures/pages/scrolling-columns.html`: nothing scrolled, both containers
 * scrolled together, and the body alone scrolled to the far right.
 *
 * This is what `get box` costs: ~4ms per element on a warm session, so a header
 * row plus a body row is a tenth of a second. Cheap enough to do on the reads
 * that matter, not cheap enough to do on every ref of every snapshot — hence the
 * cap below.
 *
 * What this does NOT do is prevent a write to the wrong column; it makes the
 * column visible so the model stops guessing. Binding a credential to the column
 * is a gate change and belongs to a separate track.
 */

/** A column header and the horizontal span it occupies. */
interface Column {
  ref: string;
  label: string;
  /**
   * Left edge relative to the leftmost header of the same row, and width.
   *
   * Relative rather than viewport-absolute so that a header container which
   * scrolls independently of the body cannot shift the span out from under the
   * cells being tested against it.
   */
  x: number;
  width: number;
  /** Vertical position, which is what separates one table's header row from another's. */
  y: number;
}

/** One table's header row: the headers sharing a y, and where its body starts. */
interface HeaderRow {
  y: number;
  /**
   * Viewport x of the leftmost header, which every span in `columns` is measured
   * from. Cells in a row that has no grouping container of its own are compared
   * against this, so both sides still share one origin.
   */
  originX: number;
  columns: Column[];
}

/** One cell, resolved to the column its centre falls in. */
export interface CellColumn {
  ref: string;
  column: string;
}

/**
 * Ceiling on how many elements get measured for one snapshot.
 *
 * Geometry is one command per element, ~4ms on a warm session, so this is a
 * budget in the region of a second rather than a tight limit — the real product
 * page needs 62 and a first draft that capped at 60 silently labelled nothing
 * at all on the one table this was written for.
 *
 * There is still a ceiling, because a page with a genuinely large grid would
 * turn every snapshot into a multi-second stall. Past it, nothing is annotated
 * rather than some of it: half-labelled cells invite exactly the position-
 * counting this removes, only now with false confidence behind it.
 */
const MAX_MEASURED = 250;

/** Rendered snapshot lines carrying `[ref=eN]`, in document order. */
const REF_LINE = /\[(?:[^\]]*\s)?ref=(e\d+)\b/;

/**
 * Read a snapshot and work out which column each cell sits in.
 *
 * Returns an empty list when the page has no column headers, when there are
 * more elements than `MAX_MEASURED`, or when geometry cannot be read. Each of
 * those is "we cannot say", and saying nothing is correct for all three: a
 * wrong column label is worse than no column label, because the model would act
 * on it.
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

  // One measurement per row container, shared by every cell inside it. Cells of
  // one row are the common case, so this is a handful of commands, not one more
  // per cell.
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

    // Header spans are relative to their own leftmost header, so a cell has to
    // be relative to a matching origin. Its row container is that origin when
    // one exists; without one — an ordinary table, where header and body share a
    // scroll context — the header row's own left edge serves, which reproduces
    // the plain viewport comparison this code has always done there.
    //
    // A container that exists but cannot be measured is a third case: the origin
    // is what makes the comparison safe, so there is no honest answer without it.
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
 * Which table does a cell at this height belong to?
 *
 * The nearest header row above it. A page routinely holds several tables — the
 * product page this was built against has the SKU grid at y=333 and a services
 * table at y=1280 — and their columns overlap horizontally almost exactly
 * (x=71 vs x=70). Matching on x alone therefore labelled SKU price cells with
 * the services table's headers, which is worse than not labelling them: it is a
 * confident wrong answer where there had been an obvious gap.
 *
 * A cell above every header belongs to no table here. Returning nothing for it
 * is right — whatever it is, it is not in a column we can name.
 */
function owningRow(rows: readonly HeaderRow[], y: number): HeaderRow | undefined {
  let best: HeaderRow | undefined;
  for (const row of rows) {
    if (row.y <= y && (!best || row.y > best.y)) best = row;
  }
  return best;
}

/** Header lines, with the label the page gives each one. */
function collectHeaderRefs(snapshot: string): { ref: string; label: string }[] {
  const out: { ref: string; label: string }[] = [];
  for (const line of snapshot.split('\n')) {
    const m = /^\s*-\s*columnheader\s+"((?:[^"\\]|\\.)*)"\s*\[[^\]]*\bref=(e\d+)\b/.exec(line);
    if (m) out.push({ ref: m[2]!, label: m[1]!.replace(/\\(.)/g, '$1') });
  }
  return out;
}

/**
 * Cells worth labelling, each with the row container it sits inside.
 *
 * Restricted to inputs on purpose. Labelling every `generic` on the page would
 * blow the measurement budget on layout wrappers, and a wrapper's column is not
 * something anyone was ever going to act on.
 *
 * The container is the nearest enclosing ref-carrying line that holds **more
 * than one** of these cells — the `generic [ref=e238]` a wide page renders one
 * row as. It has to hold several, because on an ordinary `<table>` the nearest
 * ancestor is the cell's own `<td>`; measuring a cell against itself puts every
 * cell at offset zero and lands the whole row in column 1. Requiring a shared
 * container distinguishes "this groups a row" from "this wraps one field".
 *
 * `undefined` when no ancestor groups the row. That is the ordinary-table case,
 * where header and body are one scroll context and raw viewport coordinates
 * were already right — so the caller keeps using them rather than declining.
 */
function collectCellRefs(snapshot: string): { ref: string; container?: string }[] {
  const cells: { ref: string; ancestors: string[] }[] = [];
  /** Ref-carrying ancestors, innermost last, with the indent each sits at. */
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
    // Innermost first: the tightest grouping is the row, not the whole table.
    const container = [...ancestors].reverse().find((a) => (held.get(a) ?? 0) > 1);
    return { ref, ...(container ? { container } : {}) };
  });
}

/**
 * Measure the headers and group them into one row per table.
 *
 * Headers within a few pixels of each other vertically are one header row —
 * exact equality would split a row whose cells differ by sub-pixel layout
 * rounding. Headers that cannot be measured are dropped.
 *
 * Each row's spans are then shifted so the leftmost header sits at zero, which
 * is the same origin-subtraction the cells get. Both sides end up describing
 * offsets within their own container instead of positions in the viewport, so
 * the two containers' scroll offsets cancel instead of accumulating.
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

/** Vertical slack, in pixels, within which two headers count as the same row. */
const SAME_ROW_TOLERANCE = 4;

/**
 * Write the column name onto each cell's line in the snapshot.
 *
 * Annotating in place rather than appending a table: the model already reads
 * refs off these lines, and a separate mapping is one more thing to cross-
 * reference — the cross-referencing is what goes wrong.
 *
 *     - textbox "请输入" [ref=e261]            becomes
 *     - textbox "请输入" [ref=e261] col="* 货值(CNY)"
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
      // After the value, when the line carries one, so `]: 58.64` stays intact.
      return `${line} col="${column}"`;
    })
    .join('\n');
}
