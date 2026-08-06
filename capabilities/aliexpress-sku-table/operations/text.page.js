(() => {
  const data = __SELLGENT_PAYLOAD__;
  const text = (el) => ((el && el.textContent) || '').replace(/\s+/g, ' ').trim();
  const box = (el) => { try { return el.getBoundingClientRect(); } catch { return null; } };
  const laidOut = (el) => {
    const r = box(el); if (!r || r.width <= 0 || r.height <= 0) return false;
    const s = getComputedStyle(el); return s.display !== 'none' && s.visibility !== 'hidden';
  };
  const deepAll = (selector, root = document) => {
    const out = [], seen = new Set();
    const walk = (node) => {
      if (!node || seen.has(node)) return; seen.add(node);
      try { out.push(...node.querySelectorAll(selector)); } catch { return; }
      let all = []; try { all = node.querySelectorAll('*'); } catch { return; }
      for (const el of all) if (el.shadowRoot) walk(el.shadowRoot);
    };
    walk(root); return out;
  };
  const headerKey = (raw) => {
    const value = raw.replace(/^[\s*✱＊]+/, '').replace(/\s+/g, ' ').trim();
    const bare = value.replace(/\s*[（(]\s*CNY\s*[）)]\s*/gi, '').replace(/\s+/g, '');
    if (/^零售价$/.test(bare)) return 'retail';
    if (/^货值$/.test(bare)) return 'declared';
    if (/^(商家仓库存|库存)$/.test(bare)) return 'stock';
    if (/^重量/.test(bare)) return 'weight';
    if (/^包装尺寸/.test(bare)) return 'package';
    const country = /^(.+?)零售价$/.exec(bare);
    if (country && country[1] && country[1].length <= 16) return 'country:' + country[1];
    return null;
  };
  const controls = (cell) => deepAll('input:not([type=hidden]),textarea', cell).filter(laidOut);
  const usable = (el) => {
    if (el.disabled || el.readOnly) return false;
    if (el.tagName === 'TEXTAREA') return true;
    const type = String(el.type || 'text').toLowerCase();
    return type === 'text' || type === 'number' || type === 'tel' || type === 'search';
  };
  const rowKey = (row) => {
    const cells = [...row.children].filter(laidOut);
    const first = cells.findIndex((cell) => {
      try { return !!cell.querySelector('input:not([type=hidden]),textarea,[role=combobox],button'); } catch { return false; }
    });
    if (first > 0) {
      const parts = cells.slice(0, first).map(text).filter(Boolean);
      if (parts.length) return parts.join(' / ').slice(0, 120);
    }
    return text(row).slice(0, 120);
  };
  const wanted = data.targets;
  const manifestMode = wanted.every((target) => typeof target.id === 'string');
  // A prepared manifest contains one target per row, but a rendered row must
  // visit each column/slot only once. Iterating the full manifest here wrote
  // the first field, then immediately revisited it with the same approved
  // before-value and stopped as stale.
  const requestedFields = [...new Map(wanted.map((target) => [target.column + '\u0001' + (target.slot || 0), target])).values()];
  const uniformRequests = manifestMode ? new Map() : new Map(wanted
    .filter((target) => typeof target.row !== 'string')
    .map((target) => [target.column + '\u0001' + (target.slot || 0), target]));
  const exactRequests = manifestMode ? new Map() : new Map(wanted
    .filter((target) => typeof target.row === 'string')
    .map((target) => [target.row + '\u0001' + target.column + '\u0001' + (target.slot || 0), target]));
  const wantedColumns = new Set(requestedFields.map((target) => target.column));
  const totalMatch = /总sku数量\s*[:：]\s*(\d+)/i.exec((document.body && document.body.innerText) || '');
  const totalRows = totalMatch ? Number(totalMatch[1]) : null;
  const grids = [];
  for (const root of deepAll('.ait-table,table,[role=grid]')) {
    if (!laidOut(root) || grids.some((grid) => grid.root.contains(root))) continue;
    const headers = deepAll('th,[role=columnheader],[class*=columnheader],[class*="table-th"],[class*="head-cell"],[class*="header-cell"]', root)
      .filter(laidOut)
      .filter((el, index, all) => !all.some((other, otherIndex) => otherIndex !== index && el.contains(other)))
      .map((el) => ({ el, key: headerKey(text(el)), label: text(el) }));
    const positions = new Map(); let duplicate = false;
    headers.forEach((header, index) => {
      if (!header.key) return;
      if (positions.has(header.key)) duplicate = true;
      positions.set(header.key, index);
    });
    if (!duplicate && [...wantedColumns].every((key) => positions.has(key))) grids.push({ root, headers, positions });
  }
  if (grids.length !== 1) return JSON.stringify({ ok: false, url: location.href, totalRows, message: grids.length === 0 ? 'Requested table columns could not be mapped by header order.' : 'More than one table matches the requested columns.' });
  const grid = grids[0];
  const headerBottom = Math.max(...grid.headers.map((header) => (box(header.el) || { bottom: -Infinity }).bottom));
  const rows = [], seenRows = new Set(), targets = [], skips = [], written = [], assignments = [];
  const planned = manifestMode ? new Map(wanted.map((target) => [target.id, target])) : new Map();
  for (const row of deepAll('tr,[role=row],[class*="table-row"],[class*="tableRow"]', grid.root)) {
    if (!laidOut(row)) continue;
    try { if (row.querySelector('tr,[role=row],[class*="table-row"],[class*="tableRow"]')) continue; } catch { continue; }
    const r = box(row); if (!r || r.bottom <= headerBottom + 1) continue;
    const label = text(row);
    if (!label || /^(——\s*到底了\s*——|没有更多|暂无数据|总sku数量)/.test(label)) continue;
    const key = rowKey(row); if (!key || seenRows.has(key)) continue;
    seenRows.add(key); rows.push(key);
    const cells = [...row.children].filter(laidOut);
    for (const requested of requestedFields) {
      const slot = requested.slot || 0;
      const id = key + '\u0001' + requested.column + '\u0001' + slot;
      const target = planned.get(id);
      if (manifestMode && !target) continue;
      const request = target || exactRequests.get(id) || uniformRequests.get(requested.column + '\u0001' + slot);
      if (!request) continue;
      const index = grid.positions.get(requested.column);
      const cell = typeof index === 'number' && cells.length === grid.headers.length ? cells[index] : null;
      const field = cell ? controls(cell)[slot] : null;
      if (!field || !usable(field)) {
        if (data.mode === 'read' && !target) skips.push({ target: key + ' / ' + requested.column + '[' + (slot + 1) + ']', reason: !cell ? 'header-to-cell mapping was ambiguous' : 'control is not a writable text field' });
        else if (target) return JSON.stringify({ ok: false, url: location.href, totalRows, rows, targets, skips, written, error: 'Approved target is no longer one writable text field: ' + id });
        continue;
      }
      if (data.mode === 'write') {
        if (String(field.value) !== target.before) return JSON.stringify({ ok: false, url: location.href, totalRows, rows, targets, skips, written, error: 'Current value changed before write: ' + id });
        const proto = field.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (!setter) return JSON.stringify({ ok: false, url: location.href, totalRows, rows, targets, skips, written, error: 'Native value setter unavailable: ' + id });
        assignments.push({ id, row: key, column: requested.column, slot, field, setter, target });
      } else if (target) {
        targets.push({ id, row: key, column: requested.column, slot, before: String(field.value), after: target.after });
      } else {
        targets.push({ id, row: key, column: requested.column, slot, before: String(field.value), after: request.after });
      }
    }
  }
  // Resolve and validate the whole rendered window before its first mutation.
  // Then write every value before blurring anything: Formily can re-render on
  // blur, which would stale later controls in the same batch.
  if (data.mode === 'write') {
    for (const assignment of assignments) {
      const { field, setter, target } = assignment;
      try { field.focus({ preventScroll: true }); } catch { try { field.focus(); } catch {} }
      setter.call(field, '');
      field.dispatchEvent(new Event('input', { bubbles: true }));
      setter.call(field, target.after);
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
      targets.push({ id: assignment.id, row: assignment.row, column: assignment.column, slot: assignment.slot, before: String(field.value), after: target.after });
      written.push(assignment.id);
    }
    for (const { field } of assignments) {
      field.dispatchEvent(new Event('blur', { bubbles: false }));
      field.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      try { field.blur(); } catch {}
    }
  }
  return JSON.stringify({ ok: true, url: location.href, totalRows, rows, targets, skips, written });
})()
