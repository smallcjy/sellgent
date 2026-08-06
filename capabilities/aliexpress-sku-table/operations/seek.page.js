(() => {
    const wanted = __SELLGENT_ROW_KEY__;
    const fraction = __SELLGENT_FRACTION__;
    const text = (el) => ((el && el.textContent) || '').replace(/\s+/g, ' ').trim();
    const box = (el) => { try { return el.getBoundingClientRect(); } catch { return null; } };
    const laidOut = (el) => {
      const r = box(el); if (!r || r.width <= 0 || r.height <= 0) return false;
      const style = getComputedStyle(el); return style.display !== 'none' && style.visibility !== 'hidden';
    };
    const deepAll = (selector, root = document) => {
      const found = [], seen = new Set();
      const walk = (node) => {
        if (!node || seen.has(node)) return; seen.add(node);
        try { found.push(...node.querySelectorAll(selector)); } catch { return; }
        let all = []; try { all = node.querySelectorAll('*'); } catch { return; }
        for (const el of all) if (el.shadowRoot) walk(el.shadowRoot);
      };
      walk(root); return found;
    };
    const keyOf = (row) => {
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
    const holders = deepAll('.ait-table-tbody-virtual-holder,[class*="virtual-holder"]')
      .filter((el) => laidOut(el) && !/(-inner|_inner)\b/.test(String(el.className || '')));
    const moved = [];
    for (const holder of holders) {
      const rows = deepAll('tr,[role=row],[class*="table-row"],[class*="tableRow"]', holder)
        .filter(laidOut)
        .filter((row) => {
          try { return !row.querySelector('tr,[role=row],[class*="table-row"],[class*="tableRow"]'); } catch { return false; }
        });
      const hit = rows.find((row) => keyOf(row) === wanted);
      const max = Math.max(0, holder.scrollHeight - holder.clientHeight);
      if (hit) {
        const hr = box(holder), rr = box(hit);
        if (hr && rr && (rr.top < hr.top + 4 || rr.bottom > hr.bottom - 4)) {
          const delta = Math.round((rr.top + rr.bottom - hr.top - hr.bottom) / 2);
          holder.scrollTop = Math.max(0, Math.min(max, holder.scrollTop + delta));
          moved.push({ found: true, delta });
        } else {
          moved.push({ found: true, delta: 0 });
        }
      } else {
        const to = Math.round(max * fraction);
        const delta = to - Math.round(holder.scrollTop);
        holder.scrollTop = to;
        moved.push({ found: false, delta });
      }
    }
    return JSON.stringify({ ok: true, row: wanted, holders: holders.length, moved });
  })()
