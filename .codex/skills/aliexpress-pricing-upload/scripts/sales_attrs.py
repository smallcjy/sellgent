#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Build the SKU rows from 销售属性: pick 主色系, type the SKU name, repeat.

WHERE THIS SITS IN THE FLOW
---------------------------
This runs BEFORE any price filling. Creating attribute rows re-renders the SKU
price table, so doing it afterwards would discard everything already filled
(RED LINE 3). sku_table.py apply refuses to run against a table whose row count
does not match the plan, which is the backstop if the order is ever inverted.

WHY THE NAME MUST BE ASCII
--------------------------
The SKU name is what apply() uses to match a plan row to a page row. A non-ASCII
name would round-trip through the shell, the page, and the read-back path where
this host's zh-CN console codepage (GBK) mangles it -- and a mismatched name means
prices land on the WRONG SKU. So a non-ASCII name is a hard stop, per the user's
instruction, not a warning.

RED LINES
---------
  1. Never clicks 提交/发布/删除/清空 -- every click goes through safe_click,
     imported from sku_table.py so there is exactly one blacklist in the codebase.
  2. Never navigates, reloads, or closes anything. No code path can.
  3. Checks the page identity token before each row; a replaced document aborts
     the run instead of silently rebuilding on a blank page.
  4. Does nothing beyond the verbs below. In particular it never touches the
     「设 置」button (the user confirmed it is not part of this flow).

Verbs:
    state                       read-only: how many attribute rows, what is set
    probe                       open row 0's colour dropdown and list options,
                                select nothing (use this to confirm layout first)
    build --sku "Name,cost,g"   create one attribute row per --sku (repeatable)
    build --plan plan.json      same, taking names from a compute_pricing plan
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ATTRS_JS = os.path.join(HERE, "sales_attrs.js")

sys.path.insert(0, HERE)
from sku_table import Ab, die, safe_click, dismiss_overlay, unwrap  # noqa: E402

ASCII_NAME = re.compile(r"^[\x20-\x7e]+$")
JS_VER = 3          # must match VER in sales_attrs.js; a mismatch forces reinstall


def check_name(name: str) -> None:
    """Hard stop on a non-ASCII SKU name -- see the module docstring."""
    if not name or not name.strip():
        die("SKU 名称为空。每个 --sku 都必须给出名称。")
    if not ASCII_NAME.match(name):
        bad = [c for c in name if not (0x20 <= ord(c) <= 0x7e)]
        die(f"SKU 名称 {name!r} 含非英文字符 {bad}。"
            f"按约定立刻停止：名称必须是纯英文/ASCII，否则后续按名字匹配 SKU 行会错位，"
            f"价格会填到错误的 SKU 上。请改用英文名称后重跑。")


def ensure_installed(ab: Ab, force: bool = False) -> dict:
    if not force:
        g = ab.eval_js("(()=>window.__abS?window.__abS.guard()"
                       ":JSON.stringify({ok:false,reason:'not-installed'}))()")
        # An older library already in the page is worse than none: it silently
        # lacks fixes (e.g. per-row colour-select resolution) and the failure looks like a
        # page problem instead of a stale install. So re-inject on version drift.
        if g.get("ok") and g.get("ver") == JS_VER:
            return g
    with open(ATTRS_JS, encoding="utf-8") as fh:
        js = fh.read()
    res = ab.eval_js(js, timeout=120)
    if not res.get("installed"):
        die("could not install sales_attrs.js into the page", res)
    return ab.eval_js("window.__abS.guard()")


def check_alive(ab: Ab, token: int) -> None:
    g = ab.eval_js("(()=>window.__abS?window.__abS.guard()"
                   ":JSON.stringify({ok:false,reason:'gone'}))()")
    if not g.get("ok"):
        die("页面已被替换（刷新/跳转）。未保存的数据可能已丢失，"
            "本脚本拒绝在这种状态下继续。请人工确认页面后重新 install。", g)
    if token and g.get("installedAt") != token:
        die("检测到页面重新加载（identity token 变了）。红线：不在未保存状态下继续操作。", g)
    if not g.get("hasBlock"):
        die("页面上找不到「销售属性」区块。是否还在商品发布页？", g)


def show_state(ab: Ab) -> dict:
    s = ab.eval_js("window.__abS.state()")
    if not s.get("ok"):
        die("找不到「销售属性」区块（是否在商品发布页？）", s)
    print(f"销售属性行数: {s['n']}")
    print(f"{'#':<4}{'主色系':<14}{'自定义名称':<22}{'勾选':<6}控件")
    for r in s["rows"]:
        col = r["colour"] or f"({r['placeholder'] or '未选'})"
        print(f"{r['i']:<4}{col:<14}{str(r['name'] or ''):<22}"
              f"{str(r['checked']):<6}"
              f"{'sel' if r['hasSel'] else '-'}/{'name' if r['hasName'] else '-'}")
    return s


def open_colour(ab: Ab, i: int) -> dict:
    """Open row i's 主色系 dropdown and return its option inventory."""
    m = ab.eval_js("window.__abS.markColour(%d)" % i)
    if not m.get("ok"):
        die(f"row {i}: 找不到主色系下拉 ({m.get('reason')})", m)
    # `scrollintoview` is agent-browser's own command and is what makes this work
    # from row 8 onward: the page has a sticky bottom toolbar, and a bare click
    # auto-scrolls only the minimum amount -- leaving the trigger flush against the
    # bottom edge underneath that toolbar ("covered by div.ait-scene-form-footer").
    ab.raw("scrollintoview", "[data-abs-colour]", timeout=60)
    time.sleep(0.3)
    ok, txt = safe_click(ab, '[data-abs-colour]')
    if not ok:
        die(f"row {i}: 打开主色系下拉失败: {txt}")
    # The micro-app mounts the portalled panel asynchronously; poll rather than
    # sleeping a fixed amount, which is either too slow or too flaky.
    for _ in range(10):
        time.sleep(0.4)
        o = ab.eval_js("window.__abS.options()")
        if o.get("ok"):
            return o
    return ab.eval_js("window.__abS.options()")


def do_probe(ab: Ab, args) -> int:
    g = ensure_installed(ab, force=args.reinstall)
    check_alive(ab, g.get("installedAt"))
    show_state(ab)
    print()
    print(f"== 打开 row {args.row} 的主色系下拉（只看，不选）==")
    o = open_colour(ab, args.row)
    if not o.get("ok"):
        die(f"下拉没打开或选项容器不认识 ({o.get('reason')})", o)
    print(f"选项数: {o['n']}")
    for i, name in enumerate(o["options"]):
        flag = ""
        if i in (o.get("disabled") or []):
            flag = "  [disabled]"
        if i in (o.get("selected") or []):
            flag += "  [selected]"
        print(f"  [{i}] {name}{flag}")
    print()
    print("关闭下拉（不选任何颜色）...")
    dismiss_overlay(ab)
    show_state(ab)
    print("\n没有做任何修改。确认第一个选项是你要的颜色后，跑 build。")
    return 0


def build_one(ab: Ab, i: int, name: str, want_index: int) -> tuple[bool, str]:
    """Create attribute row i: pick a colour, type the name, confirm it committed."""
    o = open_colour(ab, i)
    if not o.get("ok"):
        return False, f"主色系下拉没打开 ({o.get('reason')})"
    opts = o.get("options") or []
    if not opts:
        dismiss_overlay(ab)
        return False, "下拉里没有任何选项"
    disabled = set(o.get("disabled") or [])
    if want_index in disabled:
        dismiss_overlay(ab)
        return False, f"第 {want_index} 个选项 {opts[want_index]!r} 是 disabled"
    if want_index >= len(opts):
        dismiss_overlay(ab)
        return False, f"只有 {len(opts)} 个选项，取不到第 {want_index} 个"

    picked = opts[want_index]
    ok, txt = safe_click(ab, '[data-abs-opt="%d"]' % want_index)
    if not ok:
        dismiss_overlay(ab)
        return False, f"点击颜色 {picked!r} 失败: {txt}"
    time.sleep(0.8)

    st = ab.eval_js("window.__abS.state()")
    row = (st.get("rows") or [{}])[i] if i < len(st.get("rows") or []) else {}
    if not row.get("colour"):
        dismiss_overlay(ab)
        return False, f"点了 {picked!r} 但该行主色系仍为空"

    # Name goes in through React's setter; a plain value assignment is ignored.
    sn = ab.eval_js("window.__abS.setName(%d,%s)" % (i, json.dumps(name)))
    if not sn.get("ok"):
        return False, f"写入名称失败 ({sn.get('reason')})"
    ab.eval_js("window.__abS.commitName(%d)" % i)
    time.sleep(1.0)

    # "Did the row commit?" is answered by a NEW empty row appearing, which is how
    # this UI signals acceptance. Poll: the re-render is async.
    before = i + 1
    grew = False
    for _ in range(10):
        st = ab.eval_js("window.__abS.state()")
        if st.get("n", 0) > before:
            grew = True
            break
        time.sleep(0.5)
    st = ab.eval_js("window.__abS.state()")
    rows = st.get("rows") or []
    mine = rows[i] if i < len(rows) else {}
    got_name = mine.get("name")
    if got_name != name:
        return False, f"名称回读不一致：期望 {name!r} 实际 {got_name!r}"
    return True, (f"颜色={row['colour']} 名称={got_name}"
                  + ("（已出现新行）" if grew else "（未出现新行，可能是最后一行）"))


def do_build(ab: Ab, args) -> int:
    names = []
    if args.plan:
        with open(args.plan, encoding="utf-8") as fh:
            plan = json.load(fh)
        names = [(r.get("match") or "").strip() for r in plan["rows"]]
    else:
        names = [s.split(",")[0].strip() for s in args.sku]
    if not names:
        die("没有 SKU 名称。用 --sku \"Name,成本,重量\"（可重复）或 --plan plan.json")

    # Validate ALL names before touching the page: stopping halfway would leave
    # the page in a half-built state the user then has to clean up by hand.
    for n in names:
        check_name(n)
    print(f"SKU 名称（{len(names)} 个，全部通过 ASCII 检查）: {names}")
    print()

    g = ensure_installed(ab, force=args.reinstall)
    token = g.get("installedAt")
    check_alive(ab, token)
    st = show_state(ab)
    print()

    # RESUMABLE, not all-or-nothing. Rows already carrying a name are left alone
    # and their names are skipped; we append the rest starting at the first empty
    # row. An earlier version aborted whenever ANY filled row existed, which meant
    # a run could only ever create one row before refusing to continue -- that was
    # the "只能新建一行" bug, and it also made a partially-built page unrecoverable
    # without manual cleanup.
    #
    # Existing rows are never edited: changing a built row rebuilds its SKU and
    # discards prices (RED LINE 3).
    done = [r["name"] for r in st["rows"] if r.get("name")]
    if done:
        print(f"页面上已有 {len(done)} 个建好的行: {done}")
        unknown = [n for n in done if n not in names]
        if unknown:
            die(f"这些已建行不在你给的 SKU 列表里: {unknown}。"
                f"本脚本不改已有行（改行会重建 SKU、作废价格，红线 3）。"
                f"请确认：是要把它们也纳入本次列表，还是你先手工删掉？")
        todo = [n for n in names if n not in done]
        dupes = [n for n in names if names.count(n) > 1]
        if dupes:
            die(f"SKU 名称有重复: {sorted(set(dupes))}。名称是匹配 SKU 行的唯一依据，"
                f"重名会让价格填到错误的行上。")
        if not todo:
            print("所有 SKU 行都已建好，无需新建。")
            return 0
        print(f"跳过已建的 {len(done)} 个，继续建剩下 {len(todo)} 个: {todo}")
        names = todo
        print()

    # Index of the first empty row -- that is where appending starts.
    start = len([r for r in st["rows"] if r.get("name")])

    if args.dry_run:
        print(f"DRY: 从 row {start} 开始建 {len(names)} 行，"
              f"每行选下拉第 {args.colour_index} 个颜色 + 填名称")
        return 0

    print(f"== 建 {len(names)} 个销售属性行（从 row {start} 开始，"
          f"每行选第 {args.colour_index} 个颜色）==")
    failures = []
    built = 0
    for k, name in enumerate(names):
        i = start + k
        check_alive(ab, token)
        ok, msg = build_one(ab, i, name, args.colour_index)
        print(f"  row {i} {name:<22}{'ok  ' if ok else 'FAIL'} {msg}")
        if not ok:
            failures.append((i, name, msg))
            # Stop on first failure: continuing would build rows at the wrong
            # indexes and the mapping to plan rows would silently shift.
            print("\n  第一个失败即停止：继续建会让后面的行错位。")
            break
        built += 1

    print()
    show_state(ab)
    if failures:
        print()
        for i, name, msg in failures:
            print(f"FAIL row {i} {name}: {msg}")
        print(f"\n已建好 {built} 行，未保存，页面仍可修改。"
              f"重跑本命令会自动跳过已建的行、从断点继续。")
        return 1
    print(f"\n{built} 行建好。下一步：勾国家 -> compute_pricing -> sku_table.py apply")
    return 0


def main() -> None:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

    p = argparse.ArgumentParser(description="Build SKU rows from 销售属性")
    p.add_argument("verb", choices=["state", "probe", "build"])
    p.add_argument("--sku", action="append", default=[], metavar="Name,cost,g",
                   help="repeatable; only the name is used here")
    p.add_argument("--plan", help="take names from a compute_pricing plan JSON")
    p.add_argument("--colour-index", type=int, default=0,
                   help="which dropdown option to pick (default 0 = the first)")
    p.add_argument("--row", type=int, default=0, help="probe: which row's dropdown")
    p.add_argument("--session", default="csp")
    p.add_argument("--port", type=int, default=9222)
    p.add_argument("--reinstall", action="store_true")
    p.add_argument("--dry-run", action="store_true")
    a = p.parse_args()

    ab = Ab(a.session, a.port)
    if a.verb == "state":
        ensure_installed(ab, force=a.reinstall)
        show_state(ab)
        return
    if a.verb == "probe":
        sys.exit(do_probe(ab, a))
    sys.exit(do_build(ab, a))


if __name__ == "__main__":
    main()
