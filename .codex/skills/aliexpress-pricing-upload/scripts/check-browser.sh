#!/usr/bin/env bash
# Inspect the debug Chrome. TWO modes, and the difference matters:
#
#   (default)   ZERO-FOOTPRINT. Reads only the CDP *HTTP* endpoint (/json) with
#               curl. No Playwright, no CDP websocket client, no page injection.
#               Safe to poll WHILE THE USER IS LOGGING IN -- the browser stays
#               indistinguishable from a normal Chrome during that window.
#
#   --attached  Full fingerprint audit THROUGH agent-browser (this does attach).
#               Only run this after login is finished.
#
# Usage:
#   bash check-browser.sh [--port 9222] [--expect <url-substr>]
#   bash check-browser.sh --attached [--port 9222] [--session csp]
set -uo pipefail

PORT=9222
SESSION="csp"
ATTACHED=0
EXPECT=""

while [ $# -gt 0 ]; do
  case "$1" in
    --port) PORT="$2"; shift 2 ;;
    --session) SESSION="$2"; shift 2 ;;
    --expect) EXPECT="$2"; shift 2 ;;
    --attached) ATTACHED=1; shift ;;
    -h|--help) sed -n '1,18p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

if ! curl -s --max-time 3 "http://127.0.0.1:${PORT}/json/version" >/dev/null 2>&1; then
  echo "FAIL: no debug Chrome on port ${PORT}."
  echo "  Start one:  bash launch-chrome-debug.sh --port ${PORT}"
  exit 1
fi

# --------------------------------------------------------------------------
# Mode 1: zero-footprint tab listing + login heuristic
# --------------------------------------------------------------------------
if [ "$ATTACHED" = "0" ]; then
  echo "== debug Chrome on port ${PORT} (read via HTTP only, nothing attached) =="
  curl -s --max-time 3 "http://127.0.0.1:${PORT}/json/version" \
    | python -c "import sys,json;d=json.load(sys.stdin);print('  browser:',d.get('Browser'))" 2>/dev/null

  curl -s --max-time 5 "http://127.0.0.1:${PORT}/json" > /tmp/ab-tabs-$$.json 2>/dev/null
  EXPECT="$EXPECT" python - "/tmp/ab-tabs-$$.json" <<'PY'
import sys, json, io, os, html

path = sys.argv[1]
expect = os.environ.get("EXPECT", "")
try:
    tabs = json.load(io.open(path, encoding="utf-8"))
except Exception as e:
    print("  FAIL: could not parse /json (%s)" % e)
    sys.exit(1)

pages = [t for t in tabs if t.get("type") == "page"]
if not pages:
    print("  no open page tabs")
    sys.exit(0)

print("  tabs (%d):" % len(pages))
login_like, matched = [], []
for t in pages:
    url = t.get("url", "")
    title = html.unescape(t.get("title", ""))[:60]
    print("    - %s" % url[:100])
    print("      title: %s" % title)
    low = url.lower()
    # Generic login-wall heuristics across sites.
    if any(k in low for k in ("login", "signin", "sign_in", "auth/", "passport")):
        login_like.append(url)
    if expect and expect.lower() in low:
        matched.append(url)

print()
if login_like:
    print("  STATUS: sitting on a LOGIN page -> not logged in yet.")
    print("  Have the user log in IN THAT WINDOW now. Do NOT attach yet.")
elif expect and not matched:
    print("  STATUS: no tab matches %r yet." % expect)
elif expect and matched:
    print("  STATUS: OK - on %s and past any login wall." % expect)
else:
    print("  STATUS: no login wall detected.")
PY
  rm -f "/tmp/ab-tabs-$$.json"
  echo
  echo "This check attached NOTHING. Fingerprint is still a plain Chrome."
  exit 0
fi

# --------------------------------------------------------------------------
# Mode 2: full fingerprint audit through agent-browser (does attach)
# --------------------------------------------------------------------------
# Only run after login is complete.

AB="agent-browser --session ${SESSION} --cdp ${PORT}"

FP_PROBE='(()=>{
  function webgl(){try{var c=document.createElement("canvas");var gl=c.getContext("webgl")||c.getContext("experimental-webgl");if(!gl)return"no-webgl";var d=gl.getExtension("WEBGL_debug_renderer_info");return d?gl.getParameter(d.UNMASKED_VENDOR_WEBGL)+" / "+gl.getParameter(d.UNMASKED_RENDERER_WEBGL):"no-debug-ext";}catch(e){return"err"}}
  function cdpRt(){var hit=false;try{var e=new Error("p");Object.defineProperty(e,"stack",{configurable:true,get:function(){hit=true;return""}});console.debug(e);}catch(_){}return hit;}
  return JSON.stringify({
    webdriver:navigator.webdriver,
    plugins:navigator.plugins.length,
    pluginsProto:Object.prototype.toString.call(navigator.plugins),
    langs:(navigator.languages||[]).join(","),
    hwConcurrency:navigator.hardwareConcurrency,
    hasChromeRuntime:!!(window.chrome&&window.chrome.runtime),
    chromeLoadTimesNative:!!(window.chrome&&window.chrome.loadTimes&&window.chrome.loadTimes.toString().indexOf("[native code]")>-1),
    headlessUA:/Headless/i.test(navigator.userAgent),
    webgl:webgl(),
    cdpRuntime:cdpRt()
  });
})()'

echo "== fingerprint audit (ATTACHED via --cdp ${PORT}) =="
echo "  (running after login; attach is expected here)"
echo ""

$AB eval "$FP_PROBE" > /tmp/ab-fp-$$.txt 2>&1
STATUS=$?

if [ $STATUS -ne 0 ]; then
  echo "FAIL: agent-browser eval failed (exit $STATUS). Is the session attached?"
  cat /tmp/ab-fp-$$.txt
  rm -f /tmp/ab-fp-$$.txt
  exit 1
fi

# Strip the outer JSON string quotes that eval returns.
python - /tmp/ab-fp-$$.txt <<'PY'
import sys, json, io

raw = io.open(sys.argv[1], encoding="utf-8").read().strip()
# eval output is a JSON string containing JSON — unwrap one level.
if raw.startswith('"'):
    raw = json.loads(raw)
try:
    fp = json.loads(raw)
except Exception as e:
    print("FAIL: could not parse fingerprint: %s\nRaw: %s" % (e, raw))
    sys.exit(1)

results = []

def check(name, got, want_desc, ok):
    status = "PASS" if ok else "FAIL"
    results.append((status, name, str(got), want_desc))

check("navigator.webdriver",    fp["webdriver"],          "false",            fp["webdriver"] is False)
check("navigator.plugins",      fp["plugins"],            ">0",               fp["plugins"] > 0)
check("PluginArray type",       fp["pluginsProto"],       "[object PluginArray]", fp["pluginsProto"] == "[object PluginArray]")
check("language list",          fp["langs"],              "non-empty",        bool(fp["langs"]))
check("hardwareConcurrency",    fp["hwConcurrency"],      ">0",               fp["hwConcurrency"] > 0)
check("chrome.loadTimes native",fp["chromeLoadTimesNative"],"true",           fp["chromeLoadTimesNative"] is True)
check("headless UA",            fp["headlessUA"],         "false",            fp["headlessUA"] is False)
check("WebGL vendor",           fp.get("webgl","?"),      "not SwiftShader",  "SwiftShader" not in str(fp.get("webgl","")))
check("CDP Runtime leak",       fp["cdpRuntime"],         "false",            fp["cdpRuntime"] is False)

width = max(len(r[1]) for r in results)
for status, name, got, want in results:
    # ASCII only: this runs on a GBK console (zh-CN Windows), where U+2713 raises
    # UnicodeEncodeError and kills the whole report.
    flag = "[ OK ]" if status == "PASS" else "[FAIL]"
    print("  %s %-*s  got: %-30s  want: %s" % (flag, width, name, got[:30], want))

fails = [r for r in results if r[0] == "FAIL"]
print()
if not fails:
    print("ALL CHECKS PASS - browser looks like a real Chrome.")
else:
    print("%d check(s) FAILED." % len(fails))
    sys.exit(1)
PY
PYEXIT=$?
rm -f /tmp/ab-fp-$$.txt
exit $PYEXIT
