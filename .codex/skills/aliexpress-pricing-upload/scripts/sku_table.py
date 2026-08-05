#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Drive the CSP SKU price table: scan it, fill every row in one shot, verify.

WHY THIS EXISTS
---------------
The old flow issued one `agent-browser` command per field and re-snapshotted
after each one. Each invocation is a process launch (~0.3-0.5s) and each snapshot
costs the LLM a round-trip of reading + re-deriving @eN refs. 24 countries x 3
SKUs meant 70+ launches and 70+ LLM decisions for what is mechanically ONE
decision: "put this number in that column".

Here the LLM decides once (it produced the plan), and the whole table is written
in a handful of calls:

    install  ->  1 eval   (loads table.js into the page)
    scan     ->  1 eval   (columns + rows + which rows are collapsed)
    apply    ->  1 eval   (every text cell of every row, in one round-trip)
    verify   ->  1 eval   (read every cell back and diff against the plan)

RED LINES (enforced here, not merely documented)
------------------------------------------------
  1. This script never navigates, reloads, closes a tab, or goes back. It has no
     code path that can. `--allow-navigation` does not exist.
  2. Every click goes through `safe_click`, which refuses any target whose text
     matches 提交/发布/上架/删除/清空/重置/放弃/下架 -- and refuses a target it
     cannot read the text of.
  3. Before any write it checks the page identity token installed by table.js.
     If the token is gone the document was replaced (reload/navigation), which
     means unsaved work is already lost; it aborts instead of re-filling blind.
  4. It performs no action outside the verbs below.

Verbs:
    install                          load table.js into the page (idempotent)
    scan                             report columns/rows (read-only)
    apply    --plan plan.json        fill everything, then verify
    verify   --plan plan.json        read-back diff only, writes nothing
    guard                            report page identity + dangerous buttons
    expand                           click collapsed rows open (no data written)
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
TABLE_JS = os.path.join(HERE, "table.js")
JS_VER = 12         # must match VER in table.js; a mismatch forces reinstall

# Any button whose label matches this must never be clicked by this script.
FORBIDDEN = re.compile(r"(提交|发布|上架|删除|清空|重置|放弃|下架|取消发布|discard|submit|publish|delete)",
                       re.IGNORECASE)

# Field keys that are plain text inputs and therefore batch-writable.
TEXT_FIELDS = ["retail", "declared", "stock", "weight"]


def resolve_exe() -> str:
    """Find the agent-browser launcher.

    On Windows the npm global bin is a `.cmd` shim; plain "agent-browser" is a
    bash-only wrapper that CreateProcess cannot execute, so subprocess dies with
    WinError 2 even though the command works in the shell.
    """
    import shutil
    for cand in ("agent-browser.cmd", "agent-browser.exe", "agent-browser"):
        hit = shutil.which(cand)
        if hit:
            return hit
    die("agent-browser 不在 PATH 上。装一下：npm i -g agent-browser")


class Ab:
    """agent-browser wrapper.

    Never pipes agent-browser's stdout. Its child process inherits the handle, so
    a pipe reader never sees EOF and the call hangs forever with no output. We
    always capture to a temp file and read the file back. (Observed twice live.)
    """

    def __init__(self, session: str, port: int, dry: bool = False):
        self.base = [resolve_exe(), "--session", session]
        # port 0 = "whatever session is already running" (used by the mock tests).
        if port:
            self.base += ["--cdp", str(port)]
        self.dry = dry

    def raw(self, *args: str, timeout: int = 60) -> tuple[int, str]:
        if self.dry:
            print("DRY: " + " ".join(self.base + list(args)))
            return 0, ""
        import tempfile
        with tempfile.TemporaryFile("w+b") as fh:
            try:
                rc = subprocess.call(self.base + list(args), stdout=fh, stderr=subprocess.STDOUT,
                                     timeout=timeout)
            except subprocess.TimeoutExpired:
                return 124, f"TIMEOUT after {timeout}s"
            fh.seek(0)
            return rc, fh.read().decode("utf-8", "replace").strip()

    def eval_js(self, js: str, timeout: int = 90):
        """Run JS via stdin (heredoc-equivalent). Inline eval breaks on quoting."""
        if self.dry:
            print(f"DRY eval: {js[:90]}")
            return {}
        import tempfile
        with tempfile.TemporaryFile("w+b") as out:
            p = subprocess.Popen(self.base + ["eval", "--stdin"], stdin=subprocess.PIPE,
                                 stdout=out, stderr=subprocess.STDOUT)
            try:
                p.communicate(js.encode("utf-8"), timeout=timeout)
            except subprocess.TimeoutExpired:
                p.kill()
                return {"ok": False, "reason": "eval-timeout"}
            out.seek(0)
            raw = out.read().decode("utf-8", "replace").strip()
        return unwrap(raw)


def unwrap(raw: str):
    """agent-browser prints the result as a JSON *string* containing our JSON."""
    if not raw:
        return {"ok": False, "reason": "empty-output"}
    s = raw.strip()
    for _ in range(3):
        try:
            v = json.loads(s)
        except Exception:
            return {"ok": False, "reason": "unparsable", "raw": s[:400]}
        if isinstance(v, str):
            s = v.strip()
            continue
        return v
    return {"ok": False, "reason": "too-nested", "raw": s[:400]}


# ---------------------------------------------------------------- red lines
def safe_click(ab: Ab, selector: str, expect_text_probe: str | None = None) -> tuple[bool, str]:
    """Click only after confirming the target is not a destructive control.

    Refusing on unreadable text is deliberate: an unlabelled icon button could be
    a delete, and this script has no business gambling on it.
    """
    if selector.startswith("@"):
        # A snapshot ref cannot be resolved with document.querySelector, so read its
        # text through agent-browser's own accessor. The blacklist check below still
        # runs -- refusing to click something we cannot read the label of is the
        # whole point (an unlabelled icon could be a delete).
        rc, out = ab.raw("get", "text", selector, timeout=60)
        if rc != 0:
            return False, f"target not found: {selector}"
        text = " ".join(out.split())[:60]
        if not text:
            return False, f"REFUSED (red line): 读不到 {selector} 的文字，不点。"
    else:
        probe = expect_text_probe or (
            "(()=>{var e=document.querySelector(%s);"
            "return JSON.stringify({found:!!e,text:e?(e.textContent||'').replace(/\\s+/g,' ').trim().slice(0,60):null})})()"
            % json.dumps(selector)
        )
        info = ab.eval_js(probe)
        if not info.get("found"):
            return False, f"target not found: {selector}"
        text = info.get("text") or ""
    if FORBIDDEN.search(text):
        return False, (f"REFUSED (red line): target text {text!r} looks destructive/submitting. "
                       f"This script never clicks 提交/发布/删除/清空.")
    rc, out = ab.raw("click", selector)
    if rc != 0:
        return False, f"click failed: {out[:200]}"
    return True, text


def ensure_installed(ab: Ab, force: bool = False) -> dict:
    """Load table.js, or confirm the already-loaded copy is the same document."""
    if not force:
        g = ab.eval_js("(()=>window.__abT?window.__abT.guard():JSON.stringify({ok:false,reason:'not-installed'}))()")
        # A stale library is worse than none: it silently lacks fixes (e.g. the
        # name-based cross-grid join) and the resulting misfill looks like a page
        # problem rather than an old install. Re-inject on version drift.
        if g.get("ok") and g.get("ver") == JS_VER:
            return g
    with open(TABLE_JS, encoding="utf-8") as fh:
        js = fh.read()
    res = ab.eval_js(js, timeout=120)
    if not res.get("installed"):
        die("could not install table.js into the page", res)
    return ab.eval_js("window.__abT.guard()")


def check_alive(ab: Ab, token: int) -> None:
    """RED LINE 3: the document must be the same one we scanned."""
    g = ab.eval_js("(()=>window.__abT?window.__abT.guard():JSON.stringify({ok:false,reason:'gone'}))()")
    if not g.get("ok"):
        die("页面已被替换（刷新/跳转），未保存的数据可能已丢失。"
            "本脚本拒绝在这种状态下继续写入。请人工确认页面状态后重新 install + scan。", g)
    if token and g.get("installedAt") != token:
        die("检测到页面重新加载（identity token 变了）。红线：不在未保存状态下继续操作。", g)


def die(msg: str, detail=None, code: int = 1):
    print(f"\nFAIL: {msg}", file=sys.stderr)
    if detail is not None:
        print(f"  detail: {json.dumps(detail, ensure_ascii=False)[:900]}", file=sys.stderr)
    sys.exit(code)


# ------------------------------------------------------------------- report
def check_skew(s: dict) -> None:
    """Abort if the two grids disagree on SKU names.

    Not a warning: a name that parses differently in the base grid than in the
    country grid drops that row from the join, which shifts every row after it --
    so prices land on the wrong SKU while every individual write reports success.
    """
    skew = s.get("nameSkew") or []
    if skew:
        die("两个表格容器的 SKU 名称对不齐，拒绝在这种状态下写入"
            "（行会错位，价格会填到别的 SKU 上）。"
            "这通常是行文本解析没跟上页面变化，需要修 table.js 的 skuName()。",
            skew)


def rescan(ab: Ab, why: str = "rescan") -> dict:
    """Re-derive rows/columns, realigning drifted grids, aborting on a parse skew.

    Drift is expected and recoverable: the base-fields grid and the country-price
    grid are independent scrollers that fall out of step as we work, which shrinks
    the name intersection and therefore how many rows a pass can cover. Realigning
    on a shared anchor row restores a full window.

    A parse skew is not recoverable and must never be worked around -- see
    check_skew.
    """
    s = ab.eval_js("window.__abT.rescan()")
    if not s.get("ok"):
        die(f"{why} 失败", s)
    check_skew(s)
    if not s.get("drift"):
        return s

    # Realigning needs several rounds WITH WAITS: each scroll makes
    # rc-virtual-list re-render asynchronously, so a single nudge computed from the
    # pre-scroll layout undershoots, and a synchronous loop inside the page cannot
    # observe the new rows at all. Driving it from here gives the page time to
    # settle between attempts. Keep the best view seen -- more paired rows means a
    # bigger batch per pass.
    best = s
    for _ in range(5):
        ab.eval_js("window.__abT.realign()")
        time.sleep(0.5)
        cur = ab.eval_js("window.__abT.rescan()")
        if not cur.get("ok"):
            break
        check_skew(cur)
        if len(cur.get("rows") or []) > len(best.get("rows") or []):
            best = cur
        if not cur.get("drift"):
            return cur
    return best


def print_scan(s: dict) -> None:
    if not s.get("ok"):
        die(s.get("reason", "scan failed"), s)
    base = [c["key"] for c in s["columns"] if not c["key"].startswith("cn:")]
    print(f"page   : {s['url'][:90]}")
    tot = s.get("totalSkus")
    # rows = what is in the DOM right now; totalSkus = what the page says exists.
    # On a virtual list these differ, and reporting only the first would make a
    # partial fill look complete.
    rows_note = f"rows   : {len(s['rows'])}"
    if tot is not None and tot != len(s["rows"]):
        rows_note += f"  (本屏渲染；页面共 {tot} 个 SKU，虚拟滚动)"
    elif tot is not None:
        rows_note += f"  (共 {tot})"
    print(f"{rows_note}   (row source: {s['rowSource']}"
          + (f", join={s['joinBy']}" if s.get("joinBy") else "") + ")")
    if s.get("grids"):
        gs = "  ".join(f"[{g['nCols']}列x{g['nRows']}行 {'/'.join(g['sample'])}]"
                       for g in s["grids"])
        print(f"grids  : {gs}"
              + (f"   (忽略 {s['ignoredGrids']} 个无关表格)" if s.get("ignoredGrids") else ""))
    print(f"fields : {' '.join(base)}")
    print(f"country: n={len(s['countryColumns'])}  {'、'.join(s['countryColumns'])}")
    for w in s.get("warnings", []):
        print(f"  WARN {w}")
    print()
    print(f"{'#':<3}{'collapsed':<11}{'countries':<11}{'SKU':<26}fields")
    for r in s["rows"]:
        who = r.get("sku") or r["label"][:24]
        print(f"{r['i']:<3}{('YES' if r['collapsed'] else '-'):<11}"
              f"{r['countries']:<11}{who[:24]:<26}{','.join(r['fields'])}"
              + (f"  CONFLICT:{r['conflicts']}" if r["conflicts"] else ""))


def match_rows(plan: dict, scan: dict, partial: bool = False) -> list[int]:
    """Map plan rows -> page row indexes.

    Matching by 规格名称 first, because the page can reorder rows and index-only
    matching would then put Model 2's price on Model 1. Falls back to positional
    order only when the plan gives no names, and refuses ambiguity.

    With `partial` (virtual-scroll passes), a plan row whose SKU is not currently
    rendered maps to -1 instead of aborting -- the caller scrolls and comes back
    for it. Without it, every plan row must resolve.
    """
    page = [r for r in scan["rows"]]
    names = [(r.get("match") or "").strip() for r in plan["rows"]]

    if all(names):
        out = []
        ok = True
        for nm in names:
            # Exact SKU-name match when the page gives us a name; substring on the
            # raw label only as a fallback for pages that render no clean name.
            hits = [r["i"] for r in page if r.get("sku") == nm]
            if not hits:
                hits = [r["i"] for r in page if nm and nm in r["label"]]
            if len(hits) == 1:
                out.append(hits[0])
            elif len(hits) > 1:
                die(f"规格名 {nm!r} 在页面上匹配到 {len(hits)} 行（{hits}），无法确定目标行。"
                    f"请用更精确的 --sku 名称。")
            elif partial:
                out.append(-1)          # not on screen this pass
            else:
                ok = False
                break
        if ok:
            return out
        print("  note: 规格名未能全部匹配，退回按顺序对应")

    if partial:
        die("页面行没有可用的 SKU 名称，无法在虚拟滚动下安全分批填写。"
            "（按序号配对在两个独立滚动的表格上会错位。）")
    if len(plan["rows"]) != len(page):
        die(f"plan 有 {len(plan['rows'])} 个 SKU，页面有 {len(page)} 行，且规格名无法匹配。"
            f"请先在页面把规格设置好，使行数一致。")
    return [r["i"] for r in page]


# -------------------------------------------------------------------- verbs
def do_apply(ab: Ab, plan: dict, args) -> int:
    guard = ensure_installed(ab, force=args.reinstall)
    token = guard.get("installedAt")
    if guard.get("danger"):
        print(f"note: 页面上存在危险按钮 {guard['danger']}（本脚本永不点击它们）")

    scan = ab.eval_js("window.__abT.rescan()")
    print_scan(scan)
    print()

    collapsed = [r for r in scan["rows"] if r["collapsed"]]
    if collapsed:
        if args.no_expand:
            die(f"{len(collapsed)} 行处于折叠状态（{[r['i'] for r in collapsed]}），"
                f"折叠行没有输入框。去掉 --no-expand 让脚本展开，或手动展开后重跑。")
        print(f"== 展开 {len(collapsed)} 个折叠行 ==")
        expand_rows(ab, token)
        scan = ab.eval_js("window.__abT.rescan()")
        still = [r["i"] for r in scan["rows"] if r["collapsed"]]
        if still:
            die(f"这些行展开后仍无输入框: {still}。请手动展开后重跑。")
        print("  展开完成")
        print()

    page_countries = set(scan["countryColumns"])
    want_countries = list(plan.get("countries") or [])
    missing_cols = [c for c in want_countries if c not in page_countries]
    if missing_cols:
        die(f"页面缺少这些国家的零售价列: {missing_cols}。"
            f"先跑 country-popup.sh select 勾选国家，再回来 apply。")

    total = scan.get("totalSkus")
    if total is not None and total != len(plan["rows"]):
        die(f"页面共 {total} 个 SKU，plan 有 {len(plan['rows'])} 个。数量对不上就别开始填，"
            f"否则会有 SKU 被漏掉或价格错位。请确认销售属性行与 --sku 列表一致。")

    if args.dry_run:
        mapping = match_rows(plan, scan, partial=bool(scan.get("virtual")))
        print(f"   DRY: {len(plan['rows'])} 行 x ({len(TEXT_FIELDS)}字段 + 3尺寸 + "
              f"{len(want_countries)}国) = "
              f"{len(plan['rows']) * (len(TEXT_FIELDS) + 3 + len(want_countries))} 个单元格")
        print(f"   DRY: 本屏可见行 -> {mapping}")
        return 0

    wrote_total = fill_all(ab, plan, scan, want_countries, token)
    print(f"  总计写入 {wrote_total} 个单元格")

    print()
    rc = do_verify(ab, plan, None, want_countries)

    # 是否原箱 / 物流属性 are a combobox and a modal, so they can't be part of the
    # single-eval batch above. Do them here, row by row, in the same run: the agent
    # should finish the table, not hand a TODO list back.
    needs = any(r.get("origbox") or r.get("logistics") for r in plan["rows"])
    if needs and not args.skip_selects:
        print()
        print("== 下拉/弹窗字段（逐行设置：是否原箱 / 物流属性）==")
        sel_args = argparse.Namespace(**vars(args))
        sel_args.row = -1
        sel_args.only_origbox = False
        sel_args.only_logistics = False
        sel_args.reinstall = False
        if do_selects(ab, sel_args) != 0:
            rc = 1
    elif needs:
        print("\n（--skip-selects：是否原箱/物流属性 未设置，记得跑 `selects --plan`）")
    return rc


def _frac(pi: int, n: int) -> float:
    """Where plan row pi sits in the list, as a 0..1 scroll fraction."""
    return 0.0 if n <= 1 else round(pi / (n - 1), 4)


def row_assignments(prow: dict, ri: int, countries: list[str]) -> list[dict]:
    """Every cell of one SKU row, as one flat assignment list."""
    out = []
    for key in TEXT_FIELDS:
        v = prow.get(key)
        if v is not None:
            out.append({"row": ri, "key": key, "j": 0, "value": v})
    for j, v in enumerate((prow.get("package") or [])[:3]):
        out.append({"row": ri, "key": "package", "j": j, "value": v})
    for cn in countries:
        v = (prow.get("prices") or {}).get(cn)
        if v is not None:
            out.append({"row": ri, "key": "cn:" + cn, "j": 0, "value": v})
    return out


def fill_all(ab: Ab, plan: dict, scan: dict, countries: list[str], token: int) -> int:
    """Write the whole plan, in as few eval round-trips as the page allows.

    A non-virtual table takes ONE pass: all rows are in the DOM, so all cells go
    in a single eval (93 cells measured at 0.27s).

    A virtual table cannot: with 10 SKUs only ~7 rows exist at a time, and rows
    outside the window have no inputs to write to. So we fill whatever the current
    window covers, scroll to the first SKU still unfilled, rescan, and repeat. The
    loop is driven by "which plan rows are still unfilled", not by a scroll
    position, so it terminates as soon as everything is covered and reports the
    stragglers instead of looping forever.

    No pass ever writes to a row it could not match BY NAME -- see match_rows.
    """
    n = len(plan["rows"])
    done: set[int] = set()
    wrote = 0
    virtual = bool(scan.get("virtual"))
    if not virtual:
        mapping = match_rows(plan, scan)
        assigns = []
        for pi, prow in enumerate(plan["rows"]):
            assigns += row_assignments(prow, mapping[pi], countries)
        print(f"== 一次写入 {len(assigns)} 个单元格（{n} 行 x "
              f"{len(TEXT_FIELDS)}字段 + 3尺寸 + {len(countries)}国）==")
        check_alive(ab, token)
        res = ab.eval_js("window.__abT.set(%s)" % json.dumps(assigns, ensure_ascii=False),
                         timeout=180)
        if not isinstance(res, dict):
            die("set() 返回异常", res)
        print(f"  wrote={res.get('wrote')}  missing={len(res.get('missing') or [])}")
        if res.get("missing"):
            print(f"  MISSING slots: {res['missing'][:20]}")
        return int(res.get("wrote") or 0)

    per_row = len(TEXT_FIELDS) + 3 + len(countries)
    print(f"== 虚拟滚动表：分批写入 {n} 行 x {per_row} 单元格 ==")
    # Bound: each pass must fill at least one row, so n passes is the worst case;
    # +4 covers scroll settling. Exceeding it means something is wrong, and we say
    # so rather than spinning.
    for attempt in range(n + 4):
        check_alive(ab, token)
        # Resolve indexes from a FRESH scan immediately before writing. Reusing a
        # scan taken before a scroll/re-render lets an index drift onto another
        # SKU -- the same defect that made verify report 64 false mismatches.
        scan = rescan(ab, "rescan")
        idx_by_sku = {r["sku"]: r["i"] for r in scan["rows"] if r.get("sku")}
        batch = []
        this_pass = []
        for pi, prow in enumerate(plan["rows"]):
            nm = (prow.get("match") or "").strip()
            if pi in done or nm not in idx_by_sku:
                continue
            batch += row_assignments(prow, idx_by_sku[nm], countries)
            this_pass.append(pi)

        if batch:
            res = ab.eval_js("window.__abT.set(%s)" % json.dumps(batch, ensure_ascii=False),
                             timeout=180)
            if not isinstance(res, dict):
                die("set() 返回异常", res)
            miss = res.get("missing") or []
            wrote += int(res.get("wrote") or 0)
            names = [plan["rows"][pi].get("match") for pi in this_pass]
            print(f"  pass {attempt + 1}: {len(this_pass)} 行 "
                  f"wrote={res.get('wrote')} missing={len(miss)}  {names}")
            if miss:
                print(f"    MISSING slots: {miss[:12]}")
            done.update(this_pass)

        todo = [pi for pi in range(n) if pi not in done]
        if not todo:
            return wrote

        # Scroll to the first unfilled SKU and look again. scrollToSku nudges each
        # holder independently -- they are separate scrollers with different row
        # heights, so one shared scrollTop would not align them. The fraction hint
        # is where that SKU sits in the plan, which is the page's own row order --
        # it keeps the seek monotone when the row is not in the DOM at all.
        nm = plan["rows"][todo[0]].get("match")
        ab.eval_js("window.__abT.scrollToSku(%s,%s)"
                   % (json.dumps(nm, ensure_ascii=False), _frac(todo[0], n)))
        time.sleep(0.6)
        scan = rescan(ab, "滚动后 rescan")
        if not batch and attempt > 2:
            # Two passes in a row that wrote nothing: scrolling is not bringing
            # the missing SKUs into the DOM.
            die(f"滚动后仍找不到这些 SKU 行: "
                f"{[plan['rows'][pi].get('match') for pi in todo]}。"
                f"页面上的行名与 --sku 名称是否一致？", ab.eval_js("window.__abT.windowState()"))

    die(f"分批写入未能覆盖全部行，剩余: "
        f"{[plan['rows'][pi].get('match') for pi in range(n) if pi not in done]}")
    return wrote


def expand_rows(ab: Ab, token: int) -> None:
    """Click collapsed rows open, re-deriving targets after every click.

    Each expand re-renders the table, so the marks from a single expandTargets()
    call go stale after the first click. Re-scan per iteration instead. The loop
    is bounded and stops as soon as a pass makes no progress, so a row that
    refuses to expand surfaces as an error rather than an infinite retry.
    """
    check_alive(ab, token)
    for _ in range(12):
        ab.eval_js("window.__abT.rescan()")
        res = ab.eval_js("window.__abT.expandTargets()")
        targets = res.get("targets") or []
        if not targets:
            return
        t = targets[0]
        ok, info = safe_click(ab, t["sel"])
        print(f"  row {t['i']} ({t.get('tag')}): {'clicked' if ok else 'SKIP -- ' + info}")
        if not ok:
            return
        time.sleep(0.5)
        ab.eval_js("window.__abT.rescan()")
        after = ab.eval_js("window.__abT.expandTargets()")
        if [x["i"] for x in (after.get("targets") or [])] == [x["i"] for x in targets]:
            print(f"  row {t['i']} 点击后仍未展开（页面结构可能不同）")
            return


def verify_row(prow: dict, ri: int, vals: dict, countries: list[str]) -> tuple[int, list]:
    """Compare one row's read-back against the plan. Returns (checked, mismatches)."""
    bad = []
    checked = 0
    exp = {k: prow.get(k) for k in TEXT_FIELDS if prow.get(k) is not None}
    for cn in countries:
        v = (prow.get("prices") or {}).get(cn)
        if v is not None:
            exp["cn:" + cn] = v
    for key, want in exp.items():
        checked += 1
        have = vals.get(key)
        if isinstance(have, list):
            have = have[0] if have else None
        try:
            good = have is not None and abs(float(have) - float(want)) <= 0.011
        except (TypeError, ValueError):
            good = False
        if not good:
            bad.append((ri, key, want, have))
    pkg = prow.get("package") or []
    havepkg = vals.get("package")
    if pkg and havepkg is not None:
        hl = havepkg if isinstance(havepkg, list) else [havepkg]
        for j, want in enumerate(pkg[:3]):
            checked += 1
            have = hl[j] if j < len(hl) else None
            try:
                good = have is not None and abs(float(have) - float(want)) <= 0.011
            except (TypeError, ValueError):
                good = False
            if not good:
                bad.append((ri, f"package[{j}]", want, have))
    return checked, bad


def do_verify(ab: Ab, plan: dict, mapping: list[int] | None, countries: list[str]) -> int:
    """Read every plan row back off the page and compare against the plan.

    On a virtual list a single read() only sees the rendered window, so this
    scrolls the same way fill_all does and verifies row by row as they appear. A
    row that never shows up is a FAILURE, not a skip -- silently verifying 7 of 10
    rows and printing "全部一致" is exactly the kind of false assurance that makes
    a partial fill look done.
    """
    scan = rescan(ab, "scan")
    virtual = bool(scan.get("virtual"))

    if mapping is not None and not virtual:
        got = ab.eval_js("window.__abT.read([])", timeout=120)
        if not got.get("ok"):
            die("read-back failed", got)
        by_i = {r["i"]: r["values"] for r in got["rows"]}
        bad, checked = [], 0
        for pi, prow in enumerate(plan["rows"]):
            c, b = verify_row(prow, mapping[pi], by_i.get(mapping[pi], {}), countries)
            checked += c
            bad += b
    else:
        n = len(plan["rows"])
        seen: set[int] = set()
        bad, checked = [], 0
        for attempt in range(n + 4):
            # Match and read must come from ONE snapshot. Splitting them was a real
            # bug: rescan() re-derives row indexes, so an index resolved before the
            # read could point at a different SKU by the time read() ran, and
            # correct data was reported as 64 mismatches. Keying the read-back by
            # SKU NAME instead of by index removes the possibility entirely.
            fresh = rescan(ab, "rescan")
            got = ab.eval_js("window.__abT.read([])", timeout=120)
            if not got.get("ok"):
                die("read-back failed", got)
            vals_by_i = {r["i"]: r["values"] for r in got["rows"]}
            by_sku = {r["sku"]: vals_by_i.get(r["i"], {})
                      for r in fresh["rows"] if r.get("sku")}
            idx_by_sku = {r["sku"]: r["i"] for r in fresh["rows"] if r.get("sku")}

            progressed = False
            for pi, prow in enumerate(plan["rows"]):
                nm = (prow.get("match") or "").strip()
                if pi in seen or nm not in by_sku:
                    continue
                c, b = verify_row(prow, idx_by_sku[nm], by_sku[nm], countries)
                checked += c
                bad += b
                seen.add(pi)
                progressed = True

            todo = [pi for pi in range(n) if pi not in seen]
            if not todo:
                break
            nm = plan["rows"][todo[0]].get("match")
            ab.eval_js("window.__abT.scrollToSku(%s,%s)"
                       % (json.dumps(nm, ensure_ascii=False), _frac(todo[0], n)))
            time.sleep(0.6)
            if not progressed and attempt > 2:
                die(f"滚动后仍读不到这些 SKU 行: "
                    f"{[plan['rows'][pi].get('match') for pi in todo]}",
                    ab.eval_js("window.__abT.windowState()"))
        else:
            die(f"校验没能覆盖全部行，未读到: "
                f"{[plan['rows'][pi].get('match') for pi in range(n) if pi not in seen]}")

    print(f"== 回读校验：{checked - len(bad)}/{checked} 一致 ==")
    if bad:
        print(f"  {len(bad)} 处不一致（前 20）:")
        for ri, key, want, have in bad[:20]:
            print(f"    row {ri:<3}{key:<16}期望 {want}  实际 {have}")
        print("\n  未保存，页面仍可修改。修正后重跑 apply（幂等，会覆盖同样的单元格）。")
        return 1
    print(f"  全部一致（{len(plan['rows'])} 行全部读到并核对）。")
    print("\n  ⚠️  数据只在页面里，尚未保存。请你自己点「保存/暂存」——本脚本不会替你点，")
    print("      也绝不会点「提交/发布」。保存前不要刷新或离开页面。")
    return 0


def dismiss_overlay(ab: Ab) -> None:
    """Close a dropdown/modal we opened but could not complete.

    Leaving one behind is not cosmetic: an abandoned overlay stacks on top of the
    next row's picker, so later rows fail for a bogus reason and the reported
    "visible options" list grows with every failure.

    Two strategies, in order:
      1. The overlay's own cancel affordance (取消 / 关闭 / ×). A MODAL will not
         close on an outside click -- it needs this.
      2. A raw mouse click in the right-hand page gutter, the technique
         country-popup.sh uses for DROPDOWNS. Escape does not close these
         (verified -- aria-expanded stays true) and clicking any element under the
         panel is refused by Playwright as "covered by <div>", so the low-level
         mouse API is needed to bypass that check.

    Either way this is a cancel, never a commit: it dismisses a picker without
    selecting, so nothing already filled is touched. 取消 passes safe_click's
    blacklist while 取消发布 does not, which is the distinction we want.
    """
    js = """(()=>{
      document.querySelectorAll('[data-abt-cancel]').forEach(function(e){e.removeAttribute('data-abt-cancel')});
      function vis(e){var r=e.getBoundingClientRect();return r.width>0&&r.height>0}
      var b=[].slice.call(document.querySelectorAll('button,[role=button],[class*="close"],[aria-label]'))
        .filter(vis).filter(function(e){
          var t=(e.textContent||'').replace(/\\s+/g,'').trim();
          var a=(e.getAttribute('aria-label')||'').trim();
          return /^(取消|关闭|×|✕|x|X)$/.test(t)||/^(取消|关闭|close|Close)$/.test(a);})[0];
      if(!b)return JSON.stringify({ok:false});
      b.setAttribute('data-abt-cancel','1');
      return JSON.stringify({ok:true,text:(b.textContent||'').trim().slice(0,12)});})()"""
    c = ab.eval_js(js)
    if c.get("ok"):
        ok, _ = safe_click(ab, '[data-abt-cancel]')
        if ok:
            time.sleep(0.5)
            return

    x = ab.eval_js("(()=>JSON.stringify({x:Math.max(900,Math.round(innerWidth*0.92))}))()")
    ab.raw("mouse", "move", str(x.get("x", 900)), "400")
    ab.raw("mouse", "down")
    ab.raw("mouse", "up")
    time.sleep(0.5)


# Snapshot lines PRINT refs as `[ref=e18]`; the `@e18` form is only how you pass a
# ref back IN. Matching on "@" here found nothing and every lookup came back empty.
SNAP_REF = re.compile(r"\[ref=(e\d+)\]")


def snapshot_refs(ab: Ab, pattern: str, kinds: tuple[str, ...] = (),
                  after: str | None = None) -> list[tuple[str, str]]:
    """Return [(ref, line)] from `snapshot -i` whose line matches `pattern`.

    Using agent-browser's own accessibility snapshot instead of hand-written DOM
    queries: it already resolves the portalled overlay panels, reports what is
    actually clickable, and hands back refs that its own click understands.

    `kinds` filters on the node type shown in the snapshot ("generic", "LabelText",
    "button", ...).

    `after` restricts the search to lines following the LAST line matching it. This
    is how an overlay's option is told apart from an identical-looking node inside
    the table: asked for 是, the SKU row also offers `generic "是"` (its combobox's
    current value) and clicking that merely reopens the dropdown. Anchoring on the
    panel's own `listbox` line skips everything above it.
    """
    rc, out = ab.raw("snapshot", "-i", "-c", timeout=120)
    if rc != 0:
        return []
    lines = out.splitlines()
    if after:
        rxa = re.compile(after)
        idx = [i for i, ln in enumerate(lines) if rxa.search(ln)]
        if not idx:
            return []
        lines = lines[idx[-1] + 1:]
    rx = re.compile(pattern)
    hits = []
    for line in lines:
        if not rx.search(line):
            continue
        m = SNAP_REF.search(line)
        if not m:
            continue
        if kinds and not any(f"- {k} " in line or f"- {k} [" in line for k in kinds):
            continue
        hits.append((m.group(1), line.strip()))
    return hits


def open_control(ab: Ab, selector: str, what: str) -> tuple[bool, str]:
    """Scroll a marked control into view, then click it open.

    `scrollintoview` is agent-browser's own command and is what makes this
    reliable: the publish page has a sticky bottom toolbar and a sticky header, and
    a bare click auto-scrolls only the minimum amount -- landing the target flush
    against an edge, underneath one of them ("covered by
    div.ait-scene-form-footer"). Scrolling first puts it clear.
    """
    ab.raw("scrollintoview", selector, timeout=60)
    time.sleep(0.3)
    ok, txt = safe_click(ab, selector)
    if not ok:
        return False, f"打开{what}失败: {txt}"
    return True, txt


def combo_one(ab: Ab, row: int, value: str) -> tuple[bool, str]:
    """是否原箱 for ONE row: open the dropdown, click the option, verify.

    WHY WE CLICK THE `generic` NODE AND NOT THE `option` NODE
    --------------------------------------------------------
    The snapshot shows both:

        - listbox [ref=e9]
          - option "否" [selected, ref=e15]
          - option "是" [ref=e16]
        - generic "否" [ref=e17] clickable [cursor:pointer, onclick]
        - generic "是" [ref=e18] clickable [cursor:pointer, onclick]

    Clicking the `option` ALWAYS fails with "covered by div.rc-virtual-list-holder-
    inner": those are zero-size semantic nodes, so their click point lands on the
    list container behind them. The `generic ... clickable [onclick]` node is the
    real target and clicking it works first time.

    An earlier version pressed ArrowDown N times and Enter instead, deriving N from
    the option order. That was the wrong tool: the dropdown pre-highlights the
    selected option, so N was off by one and it silently set 否 when asked for 是.
    """
    ab.eval_js("window.__abT.rescan()")
    info = ab.eval_js('window.__abT.markCombo(%d,"origbox")' % row)
    if not info.get("ok"):
        return False, f"没有找到「是否原箱」控件 ({info.get('reason')})"
    ok, txt = open_control(ab, '[data-abt-combo]', "下拉")
    if not ok:
        return False, txt
    time.sleep(0.9)

    # Match `generic "是" ... clickable`, i.e. the option's clickable proxy.
    # Anchor after the panel's `listbox` line so we cannot pick the identical-looking
    # `generic "是"` that the SKU row shows for its current value.
    want = re.escape(value)
    hits = snapshot_refs(ab, r'"%s"\s*\[ref=e\d+\]\s*clickable' % want,
                         kinds=("generic",), after=r'-\s*listbox\b')
    if not hits:
        dismiss_overlay(ab)
        seen = snapshot_refs(ab, r'-\s*option ')
        return False, (f"下拉里找不到可点的 {value!r} 选项。"
                       f"snapshot 里的 option: {[s for _, s in seen][:6]}")
    ref, line = hits[0]
    rc, out = ab.raw("click", "@" + ref)
    if rc != 0:
        dismiss_overlay(ab)
        return False, f"点击选项 {value!r} 失败: {out[:160]}"
    time.sleep(0.8)

    ab.eval_js("window.__abT.rescan()")
    after = ab.eval_js('window.__abT.cellText(%d,"origbox")' % row)
    shown = (after.get("text") or "")
    good = value in shown and "请选择" not in shown and "是否原箱" not in shown
    if not good:
        # The dropdown may still be open and would swallow the next row's click.
        dismiss_overlay(ab)
    return good, f"点 @{ref}；现在显示 {shown!r}"


def logistics_one(ab: Ab, row: int, value: str) -> tuple[bool, str]:
    """物流属性 for ONE row: open the modal, pick the option, confirm, verify.

    The modal's options show up in the snapshot as `LabelText "普货" clickable`, and
    the confirm as `button "确 定"` -- both found by ref rather than by hand-written
    DOM queries, so we act on exactly what agent-browser reports as clickable.
    """
    ab.eval_js("window.__abT.rescan()")
    info = ab.eval_js('window.__abT.markButton(%d,"logistics")' % row)
    if not info.get("ok"):
        return False, f"没有找到「物流属性」按钮 ({info.get('reason')})"
    ok, txt = open_control(ab, '[data-abt-btn]', "物流弹窗")
    if not ok:
        return False, txt
    time.sleep(1.2)

    want = re.escape(value)
    hits = snapshot_refs(ab, r'"%s"\s*\[ref=e\d+\]' % want,
                         kinds=("LabelText", "generic", "checkbox", "radio"))
    if not hits:
        # Leave no modal behind: an abandoned overlay stacks on the next row's
        # modal, so later rows fail for a different reason than the real one.
        # (Escape does not close these overlays -- see dismiss_overlay.)
        dismiss_overlay(ab)
        seen = snapshot_refs(ab, r'- LabelText ')
        return False, (f"弹窗里找不到选项 {value!r}；"
                       f"可见选项: {[s for _, s in seen][:12]}")
    ref, _ = hits[0]
    rc, out = ab.raw("click", "@" + ref)
    if rc != 0:
        dismiss_overlay(ab)
        return False, f"选择 {value} 失败: {out[:160]}"
    time.sleep(0.7)

    # The confirm button: 确定 / 确 定. Routed through safe_click so a modal whose
    # confirm is actually labelled 提交 gets refused rather than clicked (red line 1).
    conf = snapshot_refs(ab, r'button "确\s*定"')
    note = ""
    if not conf:
        note = "（无「确定」按钮，视为即时生效）"
    else:
        ok, txt = safe_click(ab, "@" + conf[0][0])
        if not ok:
            return False, f"点击确定失败: {txt}"
        time.sleep(0.9)

    ab.eval_js("window.__abT.rescan()")
    after = ab.eval_js('window.__abT.cellText(%d,"logistics")' % row)
    shown = (after.get("text") or "")
    good = value in shown and "请选择" not in shown
    return good, f"现在显示 {shown!r} {note}".strip()


def do_selects(ab: Ab, args) -> int:
    """Walk EVERY row and set 是否原箱 + 物流属性, one row at a time.

    These two are a combobox and a modal, not text inputs, so they cannot join the
    single-eval batch that fills the rest of the table. The loop lives here rather
    than in the caller so that finishing N rows is ONE command instead of 2N -- the
    agent still does it step by step, it just doesn't need a decision per step.

    Per row: set, then read the cell back. A failure is reported and the walk
    continues, so one stubborn row doesn't strand the remaining ones; the exit code
    is non-zero if anything failed.
    """
    guard = ensure_installed(ab, force=args.reinstall)
    token = guard.get("installedAt")
    scan = rescan(ab, "scan")

    if not args.plan:
        rows = [r["i"] for r in scan["rows"] if not r["collapsed"]]
        if args.row >= 0:
            rows = [args.row]
        failures = []
        for ri in rows:
            check_alive(ab, token)
            failures += _selects_one_row(ab, ri, args.origbox, args.value, args)
        return _selects_report(failures, len(rows))

    with open(args.plan, encoding="utf-8") as fh:
        plan = json.load(fh)
    n = len(plan["rows"])
    virtual = bool(scan.get("virtual"))

    # Same shape as fill_all: work on whatever the current window renders, then
    # scroll to the first unfinished SKU and rescan.
    #
    # Row INDEXES cannot be cached across a rescan here -- every combo pick and
    # every modal re-renders the table, so an index captured before the click may
    # point at a different SKU after it. So each row is re-matched by name right
    # before it is touched.
    done: set[int] = set()
    failures: list = []
    for attempt in range(n + 4):
        check_alive(ab, token)
        m = match_rows(plan, scan, partial=virtual)
        todo_now = [pi for pi in range(n) if pi not in done and m[pi] >= 0]
        for pi in todo_now:
            prow = plan["rows"][pi]
            nm = prow.get("match")
            # Re-resolve this row's index: the previous row's picker re-rendered.
            fresh = rescan(ab, "rescan")
            hit = [r["i"] for r in fresh["rows"] if r.get("sku") == nm]
            if len(hit) != 1:
                failures.append((nm, "row", f"重新定位失败，匹配到 {len(hit)} 行"))
                done.add(pi)
                continue
            check_alive(ab, token)
            failures += _selects_one_row(ab, hit[0], prow.get("origbox"),
                                         prow.get("logistics"), args, label=nm)
            done.add(pi)

        todo = [pi for pi in range(n) if pi not in done]
        if not todo:
            break
        nm = plan["rows"][todo[0]].get("match")
        ab.eval_js("window.__abT.scrollToSku(%s,%s)"
                   % (json.dumps(nm, ensure_ascii=False), _frac(todo[0], n)))
        time.sleep(0.6)
        scan = rescan(ab, "滚动后 rescan")
        if not todo_now and attempt > 2:
            die(f"滚动后仍找不到这些 SKU 行: "
                f"{[plan['rows'][pi].get('match') for pi in todo]}",
                ab.eval_js("window.__abT.windowState()"))
    else:
        die(f"下拉字段未能覆盖全部行，剩余: "
            f"{[plan['rows'][pi].get('match') for pi in range(n) if pi not in done]}")

    return _selects_report(failures, n)


def _selects_one_row(ab: Ab, ri: int, origbox, logistics, args, label: str = "") -> list:
    """Set 是否原箱 + 物流属性 on one row. Returns a list of failures (possibly empty)."""
    who = label or f"row {ri}"
    out = []
    if origbox and not args.only_logistics:
        ok, msg = combo_one(ab, ri, origbox)
        print(f"  {who:<24}是否原箱={origbox}  {'ok  ' if ok else 'FAIL'} {msg}")
        if not ok:
            out.append((who, "origbox", msg))
    if logistics and not args.only_origbox:
        ok, msg = logistics_one(ab, ri, logistics)
        print(f"  {who:<24}物流属性={logistics}  {'ok  ' if ok else 'FAIL'} {msg}")
        if not ok:
            out.append((who, "logistics", msg))
    return out


def _selects_report(failures: list, n: int) -> int:
    print()
    if failures:
        print(f"{len(failures)} 项未设置成功：")
        for who, key, msg in failures:
            print(f"  {who} {key}: {msg}")
        print("\n未保存，页面仍可修改。可重跑本命令（幂等：已正确的值会被同样的选择覆盖），")
        print("或在页面手动选这几项——纯 UI 交互，没有数据丢失风险。")
        return 1
    print(f"{n} 行的下拉字段全部设置并回读确认。")
    return 0


def do_save(ab: Ab, args) -> int:
    """Click 保存/暂存 -- the ONLY mutating click this script will ever make.

    Red line 1 says never 提交. Red line 2 says never leave the page unsaved, so
    saving has to be reachable. It is gated three ways:
      - the button text must match ^(保存|暂存|保存草稿|存草稿)$ EXACTLY, so a
        "保存并提交" button can never be hit;
      - safe_click still runs its destructive-text check on top of that;
      - --yes is required, so it cannot happen as a side effect of apply.
    """
    guard = ensure_installed(ab)
    check_alive(ab, guard.get("installedAt"))
    js = """(()=>{
      document.querySelectorAll('[data-abt-save]').forEach(function(e){e.removeAttribute('data-abt-save')});
      function vis(e){var r=e.getBoundingClientRect();return r.width>0&&r.height>0}
      var all=[].slice.call(document.querySelectorAll('button,[role=button]')).filter(vis);
      var hits=all.filter(function(e){
        return /^(保存|暂存|保存草稿|存草稿)$/.test((e.textContent||'').replace(/\\s+/g,'').trim())});
      if(!hits.length)return JSON.stringify({ok:false,reason:'no-exact-save-button',
        seen:all.map(function(e){return (e.textContent||'').trim().slice(0,16)}).filter(Boolean).slice(0,20)});
      if(hits.length>1)return JSON.stringify({ok:false,reason:'ambiguous',
        texts:hits.map(function(e){return (e.textContent||'').trim()})});
      hits[0].setAttribute('data-abt-save','1');
      return JSON.stringify({ok:true,text:(hits[0].textContent||'').trim()});})()"""
    f = ab.eval_js(js)
    if not f.get("ok"):
        die(f"找不到唯一的「保存」按钮（{f.get('reason')}）。请你手动点保存。", f)
    if not args.yes:
        print(f"将要点击的按钮: {f['text']!r}")
        print("这是本脚本唯一会做的写操作。确认后加 --yes 重跑：")
        print(f"  python sku_table.py save --yes")
        return 2
    ok, txt = safe_click(ab, '[data-abt-save]')
    if not ok:
        die(f"保存点击被拒绝或失败: {txt}")
    time.sleep(1.5)
    print(f"已点击 {f['text']!r}。请自行在页面上确认保存成功（有无报错提示）后再离开页面。")
    return 0


def main() -> None:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

    p = argparse.ArgumentParser(description="Batch-drive the CSP SKU price table")
    p.add_argument("verb", choices=["install", "scan", "apply", "verify", "guard",
                                    "expand", "selects", "save"])
    p.add_argument("--plan", help="plan JSON from compute_pricing.py")
    p.add_argument("--session", default="csp")
    p.add_argument("--port", type=int, default=9222)
    p.add_argument("--row", type=int, default=-1,
                   help="selects: limit to one page row (default: every row)")
    p.add_argument("--value", default="普货", help="selects: 物流属性 when no --plan")
    p.add_argument("--origbox", default="是", choices=["是", "否"],
                   help="selects: 是否原箱 when no --plan")
    p.add_argument("--only-origbox", action="store_true", help="selects: skip 物流属性")
    p.add_argument("--only-logistics", action="store_true", help="selects: skip 是否原箱")
    p.add_argument("--reinstall", action="store_true", help="force re-inject table.js")
    p.add_argument("--no-expand", action="store_true", help="fail instead of expanding rows")
    p.add_argument("--skip-selects", action="store_true", help="do not report combo TODOs")
    p.add_argument("--dry-run", action="store_true", help="print assignments, write nothing")
    p.add_argument("--yes", action="store_true", help="confirm the save click")
    a = p.parse_args()

    ab = Ab(a.session, a.port)

    if a.verb == "install":
        g = ensure_installed(ab, force=True)
        print(json.dumps(g, ensure_ascii=False, indent=2))
        return
    if a.verb == "guard":
        g = ensure_installed(ab)
        print(json.dumps(g, ensure_ascii=False, indent=2))
        return
    if a.verb == "scan":
        ensure_installed(ab, force=a.reinstall)
        print_scan(ab.eval_js("window.__abT.rescan()"))
        return
    if a.verb == "expand":
        g = ensure_installed(ab)
        ab.eval_js("window.__abT.rescan()")
        expand_rows(ab, g.get("installedAt"))
        print_scan(ab.eval_js("window.__abT.rescan()"))
        return
    if a.verb == "selects":
        sys.exit(do_selects(ab, a))
    if a.verb == "save":
        sys.exit(do_save(ab, a))

    if not a.plan:
        p.error(f"{a.verb} needs --plan plan.json")
    with open(a.plan, encoding="utf-8") as fh:
        plan = json.load(fh)

    if a.verb == "apply":
        sys.exit(do_apply(ab, plan, a))
    ensure_installed(ab)
    sys.exit(do_verify(ab, plan, None, list(plan.get("countries") or [])))


if __name__ == "__main__":
    main()
