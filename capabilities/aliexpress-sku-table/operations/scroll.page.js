(() => {
    const fraction = __SELLGENT_FRACTION__;
    const found = [], seen = new Set();
    const walk = (root) => {
      if (!root || seen.has(root)) return;
      seen.add(root);
      let hits = [];
      try { hits = root.querySelectorAll('.ait-table-tbody-virtual-holder,[class*="virtual-holder"]'); } catch { return; }
      found.push(...hits);
      let all = [];
      try { all = root.querySelectorAll('*'); } catch { return; }
      for (const el of all) if (el.shadowRoot) walk(el.shadowRoot);
    };
    walk(document);
    const holders = found.filter((el) => {
      const style = getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden'
        && !/(-inner|_inner)\b/.test(String(el.className || ''));
    });
    for (const holder of holders) {
      const max = Math.max(0, holder.scrollHeight - holder.clientHeight);
      holder.scrollTop = Math.round(max * fraction);
    }
    return JSON.stringify({ ok: true, holders: holders.length, fraction });
  })()
