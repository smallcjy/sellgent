#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Recalculate the 知易 pricing workbook for EVERY SKU in one Excel session and
emit a ready-to-execute fill plan for sku_table.py.

Why Excel COM instead of openpyxl:
    openpyxl has no formula engine. After writing C3/E3/K3 it can only hand back
    the STALE cached values (data_only=True) or the formula strings themselves
    (data_only=False). Either way the numbers are wrong. Excel COM is the only
    thing here that actually recalculates.

Why this script is fast (it used to be the slowest part of the skill):
    1. ONE Excel process for all SKUs. Booting Excel via DispatchEx costs ~3-5s;
       the old flow paid that per SKU.
    2. Block reads. `Range("C13:AG15").Value` returns the whole 3x31 grid in ONE
       COM round-trip. The old flow did 2 round-trips per country (64+ per SKU);
       cross-process COM calls are ~1ms each and it added up.
    3. Full rebuild once, cheap recalc after. CalculateFullRebuild() rebuilds the
       dependency graph; that only has to happen once per session.
    4. Country columns are DERIVED from the header rows, so a new workbook
       version does not silently produce wrong numbers.

The original workbook is never modified: we recalc a throwaway copy, so the
user's file cannot be corrupted and no backup dance is required.

Usage (multi-SKU, the normal case):
    python compute_pricing.py --file "知易-32国区域定价器1.12.xlsx" \
        --sku "Model 1,100,100" --sku "Model 2,120,150" \
        --stock 200 --package 15x5x10 --logistics 普货 --origbox 是 \
        --out .tmp-pricing/plan.json

Single SKU shorthand (back-compatible):
    python compute_pricing.py --file <xlsx> --cost 18 --weight 100 --out plan.json

Inspect the workbook layout without producing a plan:
    python compute_pricing.py --file <xlsx> --inspect
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
import tempfile

SHEET = "无忧标准渠道"

# Each country occupies 2 columns starting at C, so value columns are C,E,G,...,AG.
# Offsets are relative to column C inside a C..AG block read.
COL_OFFSETS = [i * 2 for i in range(16)]

# Fallback layout, used only when a header cell is empty / unrecognisable.
# group -> (header_row, retail_row, cost_row, [country names in COL_OFFSETS order])
GROUPS = [
    (6, 13, 15, ["俄罗斯", "美国", "加拿大", "西班牙", "法国", "英国", "荷兰", "以色列",
                 "巴西", "智利", "澳大利亚", "乌克兰", "白俄罗斯", "日本", "泰国", "新加坡"]),
    (19, 26, 28, ["韩国", "印度尼西亚", "马来西亚", "菲律宾", "越南", "意大利", "德国",
                  "沙特阿拉伯", "阿联酋", "波兰", "土耳其", "葡萄牙", "比利时", "哥伦比亚",
                  "墨西哥", "摩洛哥"]),
]

ALL_32 = [c for _, _, _, names in GROUPS for c in names]

DEFAULT_24 = ["俄罗斯", "美国", "加拿大", "英国", "以色列", "巴西", "智利", "澳大利亚",
              "乌克兰", "白俄罗斯", "日本", "泰国", "新加坡", "韩国", "印度尼西亚",
              "马来西亚", "菲律宾", "越南", "沙特阿拉伯", "阿联酋", "土耳其",
              "哥伦比亚", "墨西哥", "摩洛哥"]

XL_CALC_AUTOMATIC = -4105

CJK = re.compile(r"[^\x00-\x7f]+")


def _num(v):
    """Excel hands back floats, None, or error strings. Normalise to float|None."""
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return round(float(v), 2)
    return None


def _cjk_head(text) -> str:
    """'俄罗斯 Russian Federation' -> '俄罗斯'. Header cells carry both names."""
    if text is None:
        return ""
    m = CJK.match(str(text).strip())
    return m.group(0).strip() if m else ""


def _fmt(v):
    """1.0 -> 1, 100.66 -> 100.66. The page rejects some trailing-zero forms."""
    if v is None:
        return None
    f = float(v)
    return int(f) if f == int(f) else round(f, 4)


def parse_package(s: str):
    parts = re.split(r"[xX*×,]", s.strip())
    if len(parts) != 3:
        raise argparse.ArgumentTypeError("package must look like 15x5x10")
    return [float(p) for p in parts]


def parse_sku(s: str):
    """'Model 1,100,100' -> {'name','cost','weight_g'}. Name may be omitted."""
    parts = [p.strip() for p in s.split(",")]
    if len(parts) == 2:
        name, cost, weight = "", parts[0], parts[1]
    elif len(parts) == 3:
        name, cost, weight = parts
    else:
        raise argparse.ArgumentTypeError(
            f"--sku wants '名称,成本,重量g' or '成本,重量g', got {s!r}")
    try:
        return {"name": name, "cost": float(cost), "weight_g": float(weight)}
    except ValueError:
        raise argparse.ArgumentTypeError(f"--sku cost/weight must be numbers: {s!r}")


# ---------------------------------------------------------------------------
# Layout discovery
# ---------------------------------------------------------------------------
def derive_layout(ws):
    """Read the header rows and map country name -> (retail_row, cost_row, offset).

    Falls back to the hardcoded GROUPS for any offset whose header cell does not
    yield a recognisable Chinese country name, so a reformatted workbook degrades
    instead of returning silently-wrong numbers.
    """
    layout: dict[str, tuple[int, int, int]] = {}
    notes: list[str] = []
    for header_row, retail_row, cost_row, fallback in GROUPS:
        hdr = ws.Range(f"C{header_row}:AG{header_row}").Value[0]
        for i, off in enumerate(COL_OFFSETS):
            name = _cjk_head(hdr[off])
            expected = fallback[i]
            if not name:
                name = expected
                notes.append(f"row{header_row} col+{off}: header empty, assuming {expected}")
            elif name != expected:
                notes.append(f"row{header_row} col+{off}: header says {name!r}, "
                             f"hardcoded map said {expected!r} -- using the header")
            layout[name] = (retail_row, cost_row, off)
    return layout, notes


# ---------------------------------------------------------------------------
# Core
# ---------------------------------------------------------------------------
def compute_all(xlsx: str, skus: list[dict], rate: float, markup: float,
                wanted: list[str], inspect_only: bool = False) -> dict:
    try:
        import win32com.client as w32
    except ImportError:
        sys.exit("FATAL: pywin32 missing. Run: python -m pip install pywin32")

    src = os.path.abspath(xlsx)
    if not os.path.isfile(src):
        sys.exit(f"FATAL: workbook not found: {src}")

    tmpdir = tempfile.mkdtemp(prefix="pricing-")
    tmp = os.path.join(tmpdir, "calc" + os.path.splitext(src)[1])
    shutil.copy2(src, tmp)

    xl = wb = None
    results: list[dict] = []
    try:
        xl = w32.DispatchEx("Excel.Application")
        xl.Visible = False
        xl.DisplayAlerts = False
        xl.ScreenUpdating = False
        xl.EnableEvents = False
        wb = xl.Workbooks.Open(tmp, UpdateLinks=0, ReadOnly=False)
        # Must come AFTER a workbook exists: setting Application.Calculation with
        # no open workbook raises "无法设置 Application 类的 Calculation 属性".
        xl.Calculation = XL_CALC_AUTOMATIC

        try:
            ws = wb.Worksheets(SHEET)
        except Exception:
            names = [wb.Worksheets(i + 1).Name for i in range(wb.Worksheets.Count)]
            sys.exit(f"FATAL: sheet {SHEET!r} not found. Sheets: {names}")

        layout, notes = derive_layout(ws)

        if inspect_only:
            params = {
                "C3 产品成本/元": ws.Range("C3").Value,
                "E3 产品重量/g": ws.Range("E3").Value,
                "G3 预留最大折扣": ws.Range("G3").Value,
                "I3 实际折扣": ws.Range("I3").Value,
                "K3 美元汇率": ws.Range("K3").Value,
                "M3 佣金": ws.Range("M3").Value,
                "O3 国内运费/元": ws.Range("O3").Value,
            }
            return {"inspect": True, "sheet": SHEET, "params": params,
                    "layout": {k: {"retail_row": v[0], "cost_row": v[1], "col_offset": v[2]}
                               for k, v in layout.items()},
                    "layout_notes": notes}

        missing = [c for c in wanted if c not in layout]

        first = True
        for sku in skus:
            ws.Range("C3").Value = sku["cost"]
            ws.Range("E3").Value = sku["weight_g"]
            ws.Range("K3").Value = rate

            if first:
                # Rebuilds the dependency graph; plain Calculate() can skip
                # cross-sheet chains. Only needed once per Excel session.
                xl.CalculateFullRebuild()
                first = False
            else:
                xl.CalculateFull()

            # ONE COM round-trip per group instead of one per country.
            blocks = {}
            for _, retail_row, cost_row, _ in GROUPS:
                grid = ws.Range(f"C{retail_row}:AG{cost_row}").Value
                blocks[(retail_row, cost_row)] = (grid[0], grid[cost_row - retail_row])

            prices, costs = {}, {}
            for name in wanted:
                if name not in layout:
                    continue
                retail_row, cost_row, off = layout[name]
                rr, cr = blocks[(retail_row, cost_row)]
                prices[name] = _num(rr[off])
                costs[name] = _num(cr[off])

            base_retail = prices.get("俄罗斯")
            base_cost = costs.get("俄罗斯")
            if base_retail is None:      # 俄罗斯 not requested -- read C13/C15 directly
                base_retail = _num(ws.Range("C13").Value)
                base_cost = _num(ws.Range("C15").Value)

            results.append({
                "name": sku["name"],
                "cost": sku["cost"],
                "weight_g": sku["weight_g"],
                "base_retail": base_retail,
                "base_cost": base_cost,
                "declared": None if base_cost is None else round(base_cost + markup, 2),
                "prices": prices,
            })
    finally:
        try:
            if wb is not None:
                wb.Close(SaveChanges=False)
        finally:
            if xl is not None:
                xl.Quit()
        shutil.rmtree(tmpdir, ignore_errors=True)

    return {"skus": results, "unmapped_requested": missing, "layout_notes": notes}


def build_plan(args, computed: dict) -> dict:
    glob = {
        "stock": args.stock,
        "package": args.package,
        "logistics": args.logistics,
        "origbox": args.origbox,
    }
    rows = []
    for i, r in enumerate(computed["skus"]):
        rows.append({
            "match": r["name"],
            "index": i,
            "retail": _fmt(r["base_retail"]),
            "declared": _fmt(r["declared"]),
            "weight": _fmt(None if r["weight_g"] is None else r["weight_g"] / 1000.0),
            "stock": args.stock,
            "package": args.package,
            "logistics": args.logistics,
            "origbox": args.origbox,
            "prices": {k: _fmt(v) for k, v in r["prices"].items()},
            "_source": {"cost": r["cost"], "weight_g": r["weight_g"],
                        "goods_cost_cny": r["base_cost"]},
        })
    return {
        "_meta": {
            "generator": "compute_pricing.py",
            "file": os.path.abspath(args.file),
            "sheet": SHEET,
            "rate": args.rate,
            "markup": args.markup,
            "layout_notes": computed.get("layout_notes", []),
            "unmapped_requested": computed.get("unmapped_requested", []),
        },
        "global": glob,
        "countries": [c for c in (args.countries or []) if c in
                      (computed["skus"][0]["prices"] if computed["skus"] else {})],
        "rows": rows,
    }


def summarise(plan: dict) -> str:
    out = []
    meta = plan["_meta"]
    out.append(f"workbook : {os.path.basename(meta['file'])}  (rate={meta['rate']}, "
               f"markup={meta['markup']})")
    out.append(f"countries: {len(plan['countries'])}  -> {'、'.join(plan['countries'][:6])}"
               f"{' …' if len(plan['countries']) > 6 else ''}")
    g = plan["global"]
    out.append(f"global   : stock={g['stock']} package={'x'.join(str(_fmt(v)) for v in g['package'])}"
               f" logistics={g['logistics']} origbox={g['origbox']}")
    out.append("")
    out.append(f"{'#':<3}{'规格':<14}{'成本':>7}{'重量g':>7}{'零售价':>9}{'货值':>8}{'kg':>7}  国家价")
    for i, r in enumerate(plan["rows"]):
        prices = r["prices"]
        nulls = [k for k, v in prices.items() if v is None]
        flag = f"  !! {len(nulls)} null: {'、'.join(nulls[:4])}" if nulls else f"  {len(prices)} ok"
        out.append(f"{i:<3}{(r['match'] or '-'):<14}{r['_source']['cost']:>7}"
                   f"{r['_source']['weight_g']:>7}{str(r['retail']):>9}"
                   f"{str(r['declared']):>8}{str(r['weight']):>7}{flag}")
    if meta["unmapped_requested"]:
        out.append("")
        out.append(f"!! unmapped countries: {meta['unmapped_requested']}")
    if meta["layout_notes"]:
        out.append("")
        out.append("layout notes (header row vs hardcoded map):")
        out.extend("  " + n for n in meta["layout_notes"])
    return "\n".join(out)


def main() -> None:
    p = argparse.ArgumentParser(
        description="Recalculate 知易 pricing for every SKU in one Excel session")
    p.add_argument("--file", required=True, help="path to 知易 pricing .xlsx")
    p.add_argument("--sku", action="append", default=[], type=parse_sku, metavar="名称,成本,重量g",
                   help="repeatable; one per SKU variant")
    p.add_argument("--cost", type=float, help="single-SKU shorthand: 产品成本/元 -> C3")
    p.add_argument("--weight", type=float, help="single-SKU shorthand: 产品重量/g -> E3")
    p.add_argument("--rate", type=float, default=1.0, help="美元汇率 -> K3 (1 = CNY)")
    p.add_argument("--markup", type=float, default=30.0, help="货值 = 产品成本 + 此值")
    p.add_argument("--stock", type=int, default=200, help="全局商家仓库存")
    p.add_argument("--package", type=parse_package, default=[15, 5, 10], help="全局包装尺寸 15x5x10")
    p.add_argument("--logistics", default="普货", help="全局物流属性")
    p.add_argument("--origbox", default="是", choices=["是", "否"], help="全局是否原箱")
    p.add_argument("--countries", help="comma/、separated target countries (default: 24国)")
    p.add_argument("--all-countries", action="store_true", help="all 32 instead of the default 24")
    p.add_argument("--inspect", action="store_true",
                   help="print workbook params + derived country layout, then exit")
    p.add_argument("--out", help="write the fill plan JSON here (feed to sku_table.py)")
    p.add_argument("--print-json", action="store_true",
                   help="also dump the full JSON to stdout (verbose; default is a summary)")
    a = p.parse_args()

    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

    if a.inspect:
        info = compute_all(a.file, [], a.rate, a.markup, [], inspect_only=True)
        print(json.dumps(info, ensure_ascii=False, indent=2, default=str))
        return

    skus = list(a.sku)
    if a.cost is not None and a.weight is not None:
        skus.append({"name": "", "cost": a.cost, "weight_g": a.weight})
    if not skus:
        p.error("give at least one --sku '名称,成本,重量g' (or --cost/--weight)")

    if a.countries:
        wanted = [c for c in re.split(r"[,，、\s]+", a.countries) if c]
    elif a.all_countries:
        wanted = list(ALL_32)
    else:
        wanted = list(DEFAULT_24)
    a.countries = wanted

    computed = compute_all(a.file, skus, a.rate, a.markup, wanted)
    plan = build_plan(a, computed)

    if a.out:
        os.makedirs(os.path.dirname(os.path.abspath(a.out)) or ".", exist_ok=True)
        with open(a.out, "w", encoding="utf-8") as fh:
            json.dump(plan, fh, ensure_ascii=False, indent=2)

    print(summarise(plan))
    if a.out:
        print(f"\nplan written: {a.out}")
        print(f"next: python sku_table.py apply --plan {a.out}")
    if a.print_json:
        print(json.dumps(plan, ensure_ascii=False, indent=2))

    # Exit non-zero on anything the caller must not blindly upload.
    bad = [r["match"] or f"#{i}" for i, r in enumerate(plan["rows"])
           if r["retail"] is None or r["declared"] is None
           or any(v is None for v in r["prices"].values())]
    if bad or plan["_meta"]["unmapped_requested"]:
        print(f"\nFAIL: incomplete pricing for {bad or plan['_meta']['unmapped_requested']} "
              f"-- do NOT fill the page; re-check the workbook first.", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
