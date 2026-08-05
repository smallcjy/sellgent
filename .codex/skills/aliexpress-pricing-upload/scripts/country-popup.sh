#!/usr/bin/env bash
# Open (and verify) the 区域零售价 country-selection popup on the CSP publish page.
#
# WHY THIS SCRIPT EXISTS
# ----------------------
# Locating this one control by eye from a snapshot is the single most failure-prone
# step of the whole skill. Three traps, all of them observed live:
#
#   1. "请选择" is NOT unique. The publish page has ~8 of them (品牌, 产地,
#      自定义属性, 物流模版, 资质...) plus ONE PER SKU ROW for 物流属性
#      (`button "请选择"`). Picking by text alone is a coin flip that gets worse
#      with every extra SKU row.
#   2. The trigger's text is NOT STABLE. Once countries are selected it stops
#      saying "请选择" and starts saying e.g. "俄罗斯美国" (verified live). So any
#      instruction of the form "find the 请选择 dropdown" is guaranteed to fail on
#      re-entry / editing an existing product.
#   3. Snapshot refs (@e39) are REGENERATED on every snapshot. A ref learned in
#      one snapshot is meaningless after any page mutation.
#
# The one thing that IS stable is the semantic structure:
#
#     <div class="ait-formily-item">          <-- form row
#       <div class="...item-label">           <-- contains <label>区域零售价</label>
#       ...
#       <div class="ait-select-selector">     <-- EXACTLY ONE in this row = trigger
#
# So: find the <label> whose text is 区域零售价, walk up to its .ait-formily-item,
# take the single .ait-select-selector inside it. Verified live: that row contains
# exactly 1 selector, while the enclosing card contains 5 and the form contains 17
# -- which is precisely why scoping to the row matters.
#
# We tag that element with a data attribute and then let agent-browser perform a
# REAL Playwright click on `[data-ab-country-trigger]`. We deliberately do NOT call
# el.click() from JS: this is a React/formily micro-app, and a real trusted click
# (with hover + scroll-into-view) is what reliably opens the dropdown.
#
# Usage:
#   bash country-popup.sh open     # idempotent: opens it, or confirms already open
#   bash country-popup.sh status   # read-only: is it open? what is selected?
#   bash country-popup.sh close    # close it (Escape does NOT work -- see below)
#   bash country-popup.sh select 俄罗斯 美国 日本 ...   # open + tick each + verify
#
# Options: --port <n> (default 9222)  --session <name> (default csp)
#
# Exit codes: 0 = popup open (or status OK) | 1 = failed, message says why
#
# THE OTHER LANDMINE: never clear the search box.
# The search box doubles as the multi-select's input, holding the selected-country
# tokens. Once the typed text is empty, further deletes eat the SELECTIONS. Both
# `Control+a`+Backspace and repeated Backspace were verified to wipe every selected
# country (trigger reverts to 请选择, columns vanish). The fix is to only ever
# OVERWRITE the box (fill clears+types atomically) and never blank it.
set -uo pipefail

PORT=9222
SESSION="csp"

case "${1:-}" in
  -h|--help|help) sed -n '1,55p' "$0"; exit 0 ;;
esac

CMD="${1:-open}"
[ $# -gt 0 ] && shift

COUNTRIES=()
while [ $# -gt 0 ]; do
  case "$1" in
    --port) PORT="$2"; shift 2 ;;
    --session) SESSION="$2"; shift 2 ;;
    -h|--help) sed -n '1,55p' "$0"; exit 0 ;;
    -*) echo "unknown arg: $1" >&2; exit 2 ;;
    *) COUNTRIES+=("$1"); shift ;;
  esac
done

AB="agent-browser --session ${SESSION} --cdp ${PORT}"
TMP="${TMPDIR:-/tmp}/ab-country-$$"
trap 'rm -f "$TMP"*' EXIT

# MANDATORY on zh-CN Windows. The console codepage is GBK, so printing country
# names ("俄罗斯") from python raises UnicodeEncodeError, which -- combined with a
# 2>/dev/null -- silently yields EMPTY output. Symptom when this is missing:
# "checked (n=2):" with nothing after the colon. Do not remove.
export PYTHONIOENCODING=utf-8
export PYTHONUTF8=1

# Never pipe agent-browser output: its child process inherits stdout, so the pipe
# reader never sees EOF and the command hangs forever with no output. Always
# redirect to a file first, then read the file.
ab_eval() {
  $AB eval "$1" > "${TMP}.out" 2>&1
  local rc=$?
  # eval returns a JSON *string* containing our JSON -- unwrap one level.
  python - "${TMP}.out" <<'PY'
import io, json, sys
raw = io.open(sys.argv[1], encoding="utf-8", errors="replace").read().strip()
if raw.startswith('"'):
    try:
        raw = json.loads(raw)
    except Exception:
        pass
sys.stdout.write(raw)
PY
  return $rc
}

# ---------------------------------------------------------------------------
# Locate + tag the trigger. Returns JSON describing what was found.
# ---------------------------------------------------------------------------
JS_TAG='(()=>{
  var ATTR="data-ab-country-trigger";
  document.querySelectorAll("["+ATTR+"]").forEach(function(e){e.removeAttribute(ATTR)});
  var labs=[].slice.call(document.querySelectorAll("label")).filter(function(l){
    return (l.textContent||"").trim().indexOf("区域零售价")>-1;
  });
  if(!labs.length) return JSON.stringify({ok:false,reason:"no-label",
    hint:"No <label> containing 区域零售价. Are you on the SKU价格与库存 tab with SKU rows generated?"});
  var exact=labs.filter(function(l){return (l.textContent||"").trim()==="区域零售价"});
  var lab=exact.length?exact[0]:labs[0];
  var row=lab.closest(".ait-formily-item");
  if(!row) return JSON.stringify({ok:false,reason:"no-row",labels:labs.length});
  var sels=row.querySelectorAll(".ait-select-selector");
  if(sels.length!==1) return JSON.stringify({ok:false,reason:"selector-count",count:sels.length,
    hint:"Expected exactly 1 .ait-select-selector in the 区域零售价 row."});
  var sel=sels[0];
  sel.setAttribute(ATTR,"1");
  var inp=sel.querySelector("input");
  var r=sel.getBoundingClientRect();
  return JSON.stringify({ok:true,labels:labs.length,
    text:(sel.textContent||"").trim().slice(0,80),
    expanded:inp?inp.getAttribute("aria-expanded"):null,
    visible:!!(r.width&&r.height)});
})()'

# ---------------------------------------------------------------------------
# Is the dropdown panel actually open? The panel is portalled to <body>, so we
# identify it by the 全选 (select-all) option, which only the country dropdown has.
#
# IMPORTANT: count checked boxes ONLY inside that panel. The page itself has
# always-checked checkboxes (付款减库存, 含关税报价, 我已阅读并同意...); counting
# document-wide reports selected countries when zero are selected.
# ---------------------------------------------------------------------------
JS_PANEL='(()=>{
  var sel=document.querySelector("[data-ab-country-trigger]");
  var inp=sel?sel.querySelector("input"):null;
  var expanded=inp?inp.getAttribute("aria-expanded"):null;
  function vis(e){var r=e.getBoundingClientRect();return r.width>0&&r.height>0}
  var labels=[].slice.call(document.querySelectorAll("label"));
  // The select-all option anchors us to the country panel.
  var allLab=labels.filter(function(l){return (l.textContent||"").trim().indexOf("全选")>-1&&vis(l)})[0];
  // Scope to the dropdown container by CLASS. Do not climb by counting checkboxes:
  // when the search box has filtered the list down to one country the panel holds
  // just 2 checkboxes, so any count threshold walks all the way up to <body> and
  // starts reporting page checkboxes (支持 / 我已阅读并同意...) as selected countries.
  var panel=allLab?(allLab.closest(".ait-select-dropdown")
    ||allLab.closest(".multipleSelectContent")
    ||allLab.closest(".multiplePannel")
    ||allLab.parentElement):null;
  var checked=[];
  if(panel){
    [].slice.call(panel.querySelectorAll("label")).forEach(function(l){
      var c=l.querySelector("input[type=checkbox]");
      if(c&&c.checked){
        var t=(l.textContent||"").trim();
        if(t&&t!=="全选"&&t.length<24)checked.push(t);
      }
    });
  }
  // When the popup is CLOSED there are no checkboxes to count, so derive the
  // selected countries from the per-country columns the selection created
  // (`<国> 零售价(CNY)`). Without this, status would report 0 selected while the
  // popup is shut -- which reads as "nothing done yet" and invites redoing work.
  var cols=[].slice.call(document.querySelectorAll("th,[class*=columnheader],[role=columnheader]"))
    .map(function(c){return (c.textContent||"").trim()})
    .filter(function(t){return /零售价\(CNY\)/.test(t)&&t.indexOf("*")===-1})
    .map(function(t){return t.replace(/\s*零售价\(CNY\).*$/,"").trim()})
    .filter(function(t){return t&&t.length<24});
  var uniq=cols.filter(function(v,i){return cols.indexOf(v)===i});
  return JSON.stringify({expanded:expanded,selectAllVisible:!!allLab,
    triggerText:sel?(sel.textContent||"").trim().slice(0,80):null,
    optionCount:panel?panel.querySelectorAll("label input[type=checkbox]").length:0,
    checkedSample:checked.slice(0,40),checkedCount:checked.length,
    countryColumns:uniq,countryColumnCount:uniq.length});
})()'

jget() { python -c "import json,sys;d=json.loads(sys.argv[1]);v=d.get(sys.argv[2]);print('' if v is None else (json.dumps(v,ensure_ascii=False) if isinstance(v,(list,dict)) else v))" "$1" "$2"; }

# ---------------------------------------------------------------------------
# ensure_open -- click the trigger until the dropdown actually renders.
#
# RETRY IS MANDATORY, not defensive padding. Observed live: right after a page
# load/reload the trigger element already exists, is visible, and has its <input>,
# yet a click does nothing -- the micro-app has not attached its React handler yet
# (console still shows "logistics invalid shipTo null" while things settle). The
# very same command succeeds moments later. A single-shot click therefore fails
# intermittently, which is exactly the flakiness this script exists to remove.
# ---------------------------------------------------------------------------
ensure_open() {
  local attempt
  for attempt in 1 2 3 4; do
    # Re-tag every attempt: the micro-app can re-render and drop our attribute.
    local tag; tag="$(ab_eval "$JS_TAG")"
    if [ "$(jget "$tag" ok)" != "True" ]; then
      echo "FAIL: could not locate the 区域零售价 control." >&2
      echo "  detail: $tag" >&2
      return 1
    fi

    local p; p="$(ab_eval "$JS_PANEL")"
    if [ "$(jget "$p" selectAllVisible)" = "True" ]; then
      PANEL_JSON="$p"
      return 0
    fi

    [ "$attempt" -gt 1 ] && echo "  retry ${attempt}/4 (dropdown did not render; page likely still mounting)"
    $AB scrollintoview "[data-ab-country-trigger]" > "${TMP}.sv" 2>&1 || true
    $AB click "[data-ab-country-trigger]" > "${TMP}.ck" 2>&1
    if [ $? -ne 0 ]; then
      echo "  click failed: $(cat "${TMP}.ck")" >&2
    fi

    local i
    for i in 1 2 3 4 5 6; do
      sleep 0.5
      p="$(ab_eval "$JS_PANEL")"
      if [ "$(jget "$p" selectAllVisible)" = "True" ]; then
        PANEL_JSON="$p"
        return 0
      fi
    done
    # Give the app a moment to finish mounting before the next attempt.
    sleep 1.5
  done
  PANEL_JSON="$p"
  return 1
}

# ---------------------------------------------------------------------------
# status
# ---------------------------------------------------------------------------
if [ "$CMD" = "status" ]; then
  TAG="$(ab_eval "$JS_TAG")"
  if [ "$(jget "$TAG" ok)" != "True" ]; then
    echo "FAIL: could not locate the 区域零售价 control."
    echo "  detail: $TAG"
    exit 1
  fi
  P="$(ab_eval "$JS_PANEL")"
  echo "区域零售价 control found."
  echo "  trigger text : $(jget "$P" triggerText)"
  echo "  aria-expanded: $(jget "$P" expanded)"
  echo "  popup open   : $(jget "$P" selectAllVisible)"
  if [ "$(jget "$P" selectAllVisible)" = "True" ]; then
    echo "  checked in popup (n=$(jget "$P" checkedCount)): $(jget "$P" checkedSample)"
  else
    echo "  (popup closed -- reading selection from the table columns instead)"
  fi
  echo "  country columns (n=$(jget "$P" countryColumnCount)): $(jget "$P" countryColumns)"
  exit 0
fi

# ---------------------------------------------------------------------------
# close
#
# Escape does NOT close this dropdown (verified live: aria-expanded stays true).
# Clicking the trigger again does not work either -- the dropdown panel overlays
# it, so Playwright refuses the click ("covered by <div>"). Same for any element
# under the panel.
#
# What DOES work: a raw mouse click on empty page area far from the panel. We use
# the low-level mouse API because it bypasses Playwright's covered-element check.
# ---------------------------------------------------------------------------
if [ "$CMD" = "close" ]; then
  TAG="$(ab_eval "$JS_TAG")"
  if [ "$(jget "$TAG" ok)" != "True" ]; then
    echo "FAIL: could not locate the 区域零售价 control." >&2
    echo "  detail: $TAG" >&2
    exit 1
  fi
  P="$(ab_eval "$JS_PANEL")"
  if [ "$(jget "$P" selectAllVisible)" != "True" ]; then
    echo "popup is already closed. Selected: $(jget "$P" triggerText)"
    exit 0
  fi
  # Click a spot in the right-hand page gutter, well clear of the dropdown.
  X="$(ab_eval '(()=>JSON.stringify({x:Math.max(900,Math.round(innerWidth*0.9)),y:400}))()' | python -c "import json,sys;print(json.loads(sys.stdin.read())['x'])")"
  $AB mouse move "$X" 400 > "${TMP}.mv" 2>&1
  $AB mouse down                > "${TMP}.md" 2>&1
  $AB mouse up                  > "${TMP}.mu" 2>&1
  for i in 1 2 3 4 5 6; do
    sleep 0.5
    P="$(ab_eval "$JS_PANEL")"
    if [ "$(jget "$P" selectAllVisible)" != "True" ]; then
      echo "OK: popup closed. Selected countries: $(jget "$P" triggerText)"
      exit 0
    fi
  done
  echo "FAIL: popup still open after outside-click." >&2
  echo "  last probe: $P" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# select <country> [country ...]
#
# Opens the popup if needed, then ticks each country. Per country:
#   1. OVERWRITE the search box (never clear it -- see the header warning).
#   2. Find the option whose text matches EXACTLY. Substring matching is wrong:
#      "俄罗斯" also matches 白俄罗斯, "美国" matches 美国资质 elsewhere.
#   3. Click it only if not already checked (clicking again would UNtick it).
#   4. Verify a `<country> 零售价(CNY)` column now exists.
# ---------------------------------------------------------------------------
if [ "$CMD" = "select" ]; then
  if [ "${#COUNTRIES[@]}" -eq 0 ]; then
    echo "usage: bash country-popup.sh select 俄罗斯 美国 [...]" >&2
    exit 2
  fi

  echo "== ensuring the country popup is open =="
  if ! ensure_open; then
    echo "FAIL: could not open the country popup." >&2
    echo "  last probe: $PANEL_JSON" >&2
    exit 1
  fi
  echo "== popup open; selecting ${#COUNTRIES[@]} country(ies) =="

  # Tag the search box: it is the <input> inside the dropdown panel.
  SB="$(ab_eval '(()=>{
    document.querySelectorAll("[data-ab-country-search]").forEach(function(e){e.removeAttribute("data-ab-country-search")});
    var lab=[].slice.call(document.querySelectorAll("label")).filter(function(l){
      var r=l.getBoundingClientRect();
      return (l.textContent||"").trim().indexOf("全选")>-1&&r.width>0&&r.height>0;})[0];
    if(!lab)return JSON.stringify({ok:false,reason:"popup-not-open"});
    var dd=lab.closest(".ait-select-dropdown")||lab.closest(".multipleSelectContent");
    var box=dd?dd.querySelector("input[type=text],input:not([type])"):null;
    if(!box){
      var sel=document.querySelector("[data-ab-country-trigger]");
      box=sel?sel.querySelector("input"):null;
    }
    if(!box)return JSON.stringify({ok:false,reason:"no-search-box"});
    box.setAttribute("data-ab-country-search","1");
    return JSON.stringify({ok:true});})()')"
  if [ "$(jget "$SB" ok)" != "True" ]; then
    echo "FAIL: could not find the popup search box ($SB)" >&2
    exit 1
  fi

  FAILED=()
  for c in "${COUNTRIES[@]}"; do
    # Overwrite (never clear) -- fill is atomic clear+type.
    $AB fill "[data-ab-country-search]" "$c" > "${TMP}.fill" 2>&1
    sleep 1

    # Tag the exactly-matching option inside the panel.
    FIND="$(ab_eval "(()=>{
      var want=$(python -c "import json,sys;print(json.dumps(sys.argv[1],ensure_ascii=False))" "$c");
      document.querySelectorAll('[data-ab-country-opt]').forEach(function(e){e.removeAttribute('data-ab-country-opt')});
      var lab=[].slice.call(document.querySelectorAll('label')).filter(function(l){
        var r=l.getBoundingClientRect();
        return (l.textContent||'').trim().indexOf('全选')>-1&&r.width>0&&r.height>0;})[0];
      if(!lab)return JSON.stringify({ok:false,reason:'popup-closed'});
      var dd=lab.closest('.ait-select-dropdown')||lab.closest('.multipleSelectContent');
      if(!dd)return JSON.stringify({ok:false,reason:'no-panel'});
      var opts=[].slice.call(dd.querySelectorAll('label')).filter(function(l){
        return (l.textContent||'').trim()===want;});
      if(!opts.length){
        var seen=[].slice.call(dd.querySelectorAll('label')).map(function(l){return (l.textContent||'').trim()}).slice(0,12);
        return JSON.stringify({ok:false,reason:'no-exact-match',visible:seen});
      }
      var o=opts[0];
      var cb=o.querySelector('input[type=checkbox]');
      o.setAttribute('data-ab-country-opt','1');
      return JSON.stringify({ok:true,already:!!(cb&&cb.checked)});})()")"

    if [ "$(jget "$FIND" ok)" != "True" ]; then
      echo "  [FAIL] $c -- $(jget "$FIND" reason) $(jget "$FIND" visible)"
      FAILED+=("$c")
      continue
    fi

    if [ "$(jget "$FIND" already)" = "True" ]; then
      echo "  [skip] $c already selected"
      continue
    fi

    # Click the LABEL (not the checkbox) -- that is what this UI binds to.
    $AB click "[data-ab-country-opt]" > "${TMP}.opt" 2>&1
    if [ $? -ne 0 ]; then
      echo "  [FAIL] $c -- click failed: $(cat "${TMP}.opt")"
      FAILED+=("$c")
      continue
    fi
    # Verify via the column the selection creates. POLL: the SKU table re-renders
    # asynchronously, so a single immediate check reports "no column" for
    # selections that in fact succeeded.
    VERIFIED=0
    for t in 1 2 3 4 5 6; do
      sleep 0.5
      OK="$(ab_eval "(()=>{
        var want=$(python -c "import json,sys;print(json.dumps(sys.argv[1],ensure_ascii=False))" "$c");
        var hit=[].slice.call(document.querySelectorAll('th,[role=columnheader],[class*=columnheader]')).some(function(h){
          var t=(h.textContent||'').trim();
          return t.indexOf(want)===0&&/零售价/.test(t);});
        return JSON.stringify({col:hit});})()")"
      [ "$(jget "$OK" col)" = "True" ] && { VERIFIED=1; break; }
    done
    if [ "$VERIFIED" = "1" ]; then
      echo "  [ ok ] $c"
    else
      echo "  [WARN] $c clicked but no column appeared yet"
    fi
  done

  echo
  P="$(ab_eval "$JS_PANEL")"
  echo "country columns (n=$(jget "$P" countryColumnCount)): $(jget "$P" countryColumns)"
  if [ "${#FAILED[@]}" -gt 0 ]; then
    echo "FAILED (${#FAILED[@]}): ${FAILED[*]}" >&2
    exit 1
  fi
  echo "All ${#COUNTRIES[@]} requested country(ies) selected."
  echo "Now close the popup:  bash $(basename "$0") close"
  exit 0
fi

if [ "$CMD" != "open" ]; then
  echo "unknown command: $CMD (use: open | status | close | select)" >&2
  exit 2
fi

# ---------------------------------------------------------------------------
# open
# ---------------------------------------------------------------------------
echo "== locating 区域零售价 country trigger =="
TAG="$(ab_eval "$JS_TAG")"
if [ "$(jget "$TAG" ok)" != "True" ]; then
  echo "FAIL: could not locate the trigger."
  echo "  detail: $TAG"
  echo
  echo "Checklist:"
  echo "  - On the 商品发布 page, SKU价格与库存 tab?"
  echo "  - Have the SKU rows been generated (规格 set up)?"
  echo "  - Is agent-browser really attached? (bash check-browser.sh --attached)"
  exit 1
fi
echo "  found. trigger text: $(jget "$TAG" text)"

# Already open? Then this is a no-op -- keeps the script safely re-runnable.
P="$(ab_eval "$JS_PANEL")"
if [ "$(jget "$P" selectAllVisible)" = "True" ]; then
  echo "  popup is ALREADY open (全选 visible). Nothing to do."
  echo "  checked (n=$(jget "$P" checkedCount)): $(jget "$P" checkedSample)"
  exit 0
fi

# Click (with retries -- see ensure_open for why a single click is not enough).
echo "== clicking [data-ab-country-trigger] =="
if ensure_open; then
  P="$PANEL_JSON"
  echo
  echo "OK: country popup is OPEN (全选 option visible)."
  echo "  aria-expanded: $(jget "$P" expanded)"
  echo "  checked (n=$(jget "$P" checkedCount)): $(jget "$P" checkedSample)"
  echo
  echo "Next: tick the countries (no need to close/reopen):"
  echo "  bash $(basename "$0") select 俄罗斯 美国 ..."
  exit 0
fi
P="$PANEL_JSON"

echo
echo "FAIL: clicked the trigger but the popup never appeared (no visible 全选)." >&2
echo "  last probe: $P" >&2
echo "  Try:  $AB screenshot   # look at what actually happened" >&2
exit 1
