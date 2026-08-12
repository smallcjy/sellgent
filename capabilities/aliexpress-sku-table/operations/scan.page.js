(() => {
  const text = (el) => ((el && el.textContent) || '').replace(/\s+/g, ' ').trim();
  const box = (el) => { try { return el.getBoundingClientRect(); } catch { return null; } };
  const laidOut = (el) => {
    const r = box(el);
    if (!r || r.width <= 0 || r.height <= 0) return false;
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  };
  const deepAll = (selector, root = document) => {
    const found = [], seen = new Set();
    const walk = (node) => {
      if (!node || seen.has(node)) return;
      seen.add(node);
      try { found.push(...node.querySelectorAll(selector)); } catch { return; }
      let all = [];
      try { all = node.querySelectorAll('*'); } catch { return; }
      for (const el of all) if (el.shadowRoot) walk(el.shadowRoot);
    };
    walk(root);
    return found;
  };
  const headerKey = (raw) => {
    const value = raw.replace(/^[\s*✱＊]+/, '').replace(/\s+/g, ' ').trim();
    const bare = value.replace(/\s*[（(]\s*CNY\s*[）)]\s*/gi, '').replace(/\s+/g, '');
    if (/^零售价$/.test(bare)) return 'retail';
    if (/^货值$/.test(bare)) return 'declared';
    if (/^(商家仓库存|库存)$/.test(bare)) return 'stock';
    if (/^是否原箱$/.test(bare)) return 'origbox';
    if (/^重量/.test(bare)) return 'weight';
    if (/^包装尺寸/.test(bare)) return 'package';
    if (/^物流属性$/.test(bare)) return 'logistics';
    if (/^(SKU编码|SKU编号)$/i.test(bare)) return 'code';
    if (/^运费/.test(bare)) return 'shipping';
    if (/^规格/.test(bare)) return 'spec';
    const country = /^(.+?)零售价$/.exec(bare);
    return country && country[1] && country[1].length <= 16 ? 'country:' + country[1] : null;
  };
  const headerSelector = 'th,[role=columnheader],[class*=columnheader],[class*="table-th"],[class*="head-cell"],[class*="header-cell"]';
  const columns = (root) => {
    const seen = new Set(), out = [];
    for (const el of deepAll(headerSelector, root)) {
      if (!laidOut(el)) continue;
      const label = text(el), key = headerKey(label);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({ key, label });
    }
    return out;
  };
  const skuKey = (label) => {
    let value = (label || '').trim();
    const marker = value.indexOf('**');
    if (marker > 0) value = value.slice(0, marker);
    value = value.replace(/\s*\d+\s*\/\s*\d+\s*$/, '');
    const suffix = /-(?=[^\x00-\x7f])/.exec(value);
    if (suffix) value = value.slice(0, suffix.index);
    return value.trim();
  };
  const rowKey = (row, label) => {
    // A SKU can be the combination of several sales attributes. On the live
    // page the first cell holds a colour (for example 1602A) and the second
    // holds its model; using only the first made five distinct rows share one
    // apparent key. Every cell before the first editable control belongs to
    // that identity prefix, so preserve the whole combination.
    const cells = [...row.children].filter(laidOut);
    const firstControl = cells.findIndex((cell) => {
      try {
        return !!cell.querySelector('input:not([type=hidden]),textarea,[role=combobox],button');
      } catch {
        return false;
      }
    });
    if (firstControl > 0) {
      const parts = cells.slice(0, firstControl).map(text).filter(Boolean);
      if (parts.length > 0) return parts.join(' / ').slice(0, 120);
    }
    return skuKey(label);
  };
  const rowSelector = 'tr,[role=row],[class*="table-row"],[class*="tableRow"]';
  const rows = (root, headers) => {
    const headerBottom = Math.max(...headers.map((h) => (box(h.el) || { bottom: -Infinity }).bottom));
    const out = [];
    for (const el of deepAll(rowSelector, root)) {
      if (!laidOut(el)) continue;
      try { if (el.querySelector(rowSelector)) continue; } catch { continue; }
      const r = box(el);
      if (!r || r.bottom <= headerBottom + 1) continue;
      const label = text(el);
      if (!label || /^(——\s*到底了\s*——|没有更多|暂无数据|总sku数量)/.test(label)) continue;
      const key = rowKey(el, label);
      if (!key) continue;
      out.push({ key, label: label.slice(0, 120) });
    }
    return out;
  };
  const rootSelector = '.ait-table,table,[role=grid]';
  const grids = [];
  for (const candidate of deepAll(rootSelector)) {
    if (!laidOut(candidate) || grids.some((grid) => grid.el.contains(candidate))) continue;
    const headers = [];
    for (const el of deepAll(headerSelector, candidate)) {
      if (!laidOut(el)) continue;
      const label = text(el), key = headerKey(label);
      if (key) headers.push({ el, key, label });
    }
    const seen = new Set();
    const uniqueHeaders = headers.filter((header) => !seen.has(header.key) && seen.add(header.key));
    if (uniqueHeaders.length === 0) continue;
    grids.push({
      el: candidate,
      columns: uniqueHeaders.map(({ key, label }) => ({ key, label })),
      rows: rows(candidate, uniqueHeaders),
    });
  }
  if (grids.length === 0) {
    return JSON.stringify({
      ok: false,
      supported: false,
      reason: 'no-supported-table',
      hint: 'Open the SKU price and inventory table first.',
    });
  }
  const totalMatch = /总sku数量\s*[:：]\s*(\d+)/i.exec((document.body && document.body.innerText) || '');
  const totalRows = totalMatch ? Number(totalMatch[1]) : null;
  const allColumns = [...new Map(grids.flatMap((grid) => grid.columns).map((column) => [column.key, column])).values()];
  const duplicateKeys = grids.map((grid) => {
    const seen = new Set(), duplicates = new Set();
    for (const row of grid.rows) {
      if (seen.has(row.key)) duplicates.add(row.key);
      seen.add(row.key);
    }
    return [...duplicates];
  });
  const allNamed = grids.every((grid, index) =>
    grid.rows.length > 0 && grid.rows.every((row) => row.key) && duplicateKeys[index].length === 0,
  );
  let joinBy = 'unavailable', renderedRows = [];
  if (grids.length === 1 && allNamed) {
    joinBy = 'sku';
    renderedRows = grids[0].rows;
  } else if (allNamed) {
    joinBy = 'sku';
    const others = grids.slice(1).map((grid) => new Set(grid.rows.map((row) => row.key)));
    renderedRows = grids[0].rows.filter((row) => others.every((keys) => keys.has(row.key)));
  }
  if (joinBy === 'unavailable' || renderedRows.length === 0) {
    return JSON.stringify({
      ok: false,
      supported: true,
      url: location.href,
      totalRows,
      reason: duplicateKeys.some((keys) => keys.length > 0) ? 'duplicate-row-keys' : 'ambiguous-row-keys',
      grids: grids.map((grid) => ({ columns: grid.columns, renderedRows: grid.rows.length })),
      columns: allColumns,
      duplicateKeys,
      hint: 'The visible table rows could not be joined by a stable SKU key.',
    });
  }
  const holders = deepAll('.ait-table-tbody-virtual-holder,[class*="virtual-holder"]')
    .filter((el) => laidOut(el) && !/(-inner|_inner)\b/.test(String(el.className || '')));
  const virtual = (totalRows !== null && totalRows > renderedRows.length)
    || holders.some((holder) => holder.scrollHeight > holder.clientHeight + 2);
  return JSON.stringify({
    ok: true,
    supported: true,
    url: location.href,
    joinBy,
    totalRows,
    virtual,
    grids: grids.map((grid) => ({ columns: grid.columns, renderedRows: grid.rows.length })),
    columns: allColumns,
    renderedRows,
  });
})()
