#!/usr/bin/env bash
# Launch the REAL Chrome with a remote debugging port so agent-browser can
# ATTACH over CDP instead of launching its own automation browser.
#
# Why this exists (do not "simplify" this away):
#   1. agent-browser --auto-connect needs a Chrome already listening on the debug
#      port. If none is listening it SILENTLY falls back to launching a
#      Playwright-controlled Chrome: navigator.webdriver=true, plugins=0,
#      throwaway temp profile -> AliExpress login walls reject it as a bot.
#   2. Chrome 136+ REFUSES --remote-debugging-port when the DEFAULT user-data-dir
#      is used (silently ignored, port never listens). A dedicated
#      --user-data-dir is therefore mandatory.
#
# Idempotent: if the port is already listening it reuses that Chrome.
#
# Usage:
#   bash launch-chrome-debug.sh [--port 9222] [--udd <win-path>] [--fresh] [--url <url>] [--login]
#
# Modes:
#   (default)    Launch with debug port for automation
#   --login      Launch WITHOUT debug port for pristine login (hardest sites like Google)
set -uo pipefail

PORT=9222
FRESH=0
URL=""
LOGIN_MODE=0
# Default dedicated profile lives beside the real one but is a SEPARATE dir.
UDD_WIN="${LOCALAPPDATA:-}\\agent-browser-csp-profile"

while [ $# -gt 0 ]; do
  case "$1" in
    --port) PORT="$2"; shift 2 ;;
    --udd)  UDD_WIN="$2"; shift 2 ;;
    --url)  URL="$2"; shift 2 ;;
    --fresh) FRESH=1; shift ;;
    --login) LOGIN_MODE=1; shift ;;
    -h|--help) sed -n '1,30p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

if [ -z "${LOCALAPPDATA:-}" ] && [ "$UDD_WIN" = "\\agent-browser-csp-profile" ]; then
  echo "FATAL: LOCALAPPDATA is unset; pass --udd '<C:\\path\\to\\profile>'" >&2
  exit 1
fi

# --- locate chrome.exe across the usual install locations -------------------
CHROME_SH=""
for cand in \
  "${PROGRAMFILES:-C:\\Program Files}\\Google\\Chrome\\Application\\chrome.exe" \
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe" \
  "${LOCALAPPDATA:-}\\Google\\Chrome\\Application\\chrome.exe"
do
  [ -n "$cand" ] || continue
  u="$(cygpath -u "$cand" 2>/dev/null)" || continue
  if [ -x "$u" ]; then CHROME_SH="$u"; break; fi
done

if [ -z "$CHROME_SH" ]; then
  echo "FATAL: chrome.exe not found. Checked Program Files, Program Files (x86), LocalAppData." >&2
  exit 1
fi
CHROME_WIN="$(cygpath -w "$CHROME_SH")"

port_open() { curl -s --max-time 2 "http://127.0.0.1:${PORT}/json/version" >/dev/null 2>&1; }

print_connect_hint() {
  echo
  echo "Chrome ready on port ${PORT}. Attach with (BOTH flags required, every call):"
  echo "  agent-browser --session csp --cdp ${PORT} open https://csp.aliexpress.com/"
  echo
  echo "Do NOT use --auto-connect: it silently falls back to an automation browser."
}

# --- In LOGIN mode, skip port checks (we're not opening a port) ---
if [ "$LOGIN_MODE" = "0" ]; then
  if port_open; then
    echo "OK: debug port ${PORT} already listening; reusing that Chrome."
    curl -s --max-time 2 "http://127.0.0.1:${PORT}/json/version" | python -m json.tool 2>/dev/null \
      || curl -s --max-time 2 "http://127.0.0.1:${PORT}/json/version"
    print_connect_hint
    exit 0
  fi
fi

UDD_SH="$(cygpath -u "$UDD_WIN")"

# --- detect if Chrome is already holding this profile (singleton lock) ------
# When Chrome already owns a user-data-dir, a second launch with --remote-debugging-port
# on the SAME dir just forwards to the running instance (no port ever opens).
# Detect this and abort with a useful message rather than timing out silently.
# Emits SPACE-separated PIDs. Note the tr: stripping \n along with \r would
# concatenate every PID into one meaningless number ("5592" + "8399" -> "55928399").
profile_chrome_pids() {
  powershell -NoProfile -Command "
    Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" |
      Where-Object { \$_.CommandLine -match [regex]::Escape('${UDD_WIN}') } |
      Select-Object -ExpandProperty ProcessId" 2>/dev/null \
    | tr -d '\r' | tr '\n' ' ' | tr -s ' ' | sed 's/^ //;s/ *$//'
}

if [ "$FRESH" = "1" ] && [ -d "$UDD_SH" ]; then
  pids="$(profile_chrome_pids)"
  if [ -n "$pids" ]; then
    echo "FATAL: --fresh requested but Chrome is still running on this profile (PIDs: $pids)." >&2
    echo "Close that window first, then re-run with --fresh." >&2
    echo "  Or kill it now:" >&2
    echo "  powershell -NoProfile -Command \"Stop-Process -Id $(echo "$pids" | tr ' ' ',') -Force\"" >&2
    exit 1
  fi
  echo "--fresh: removing $UDD_SH"
  rm -rf "$UDD_SH"
fi

if [ "$LOGIN_MODE" = "0" ]; then
  # In port mode, a running Chrome on the same profile will silently absorb our
  # launch args and never open the port. Abort early with a clear message.
  pids="$(profile_chrome_pids)"
  if [ -n "$pids" ]; then
    echo "CONFLICT: Chrome is already running on this profile (PIDs: $pids)." >&2
    echo "" >&2
    if port_open; then
      echo "But the debug port IS open — you can attach right now." >&2
      print_connect_hint
      exit 0
    fi
    echo "The debug port is NOT open, which means the running Chrome was started" >&2
    echo "without --remote-debugging-port (e.g., via --login mode)." >&2
    echo "" >&2
    echo "Action: close that Chrome window, then re-run this script." >&2
    echo "  Or kill it now (Stop-Process needs COMMA-separated ids):" >&2
    echo "  powershell -NoProfile -Command \"Stop-Process -Id $(echo "$pids" | tr ' ' ',') -Force\"" >&2
    exit 1
  fi
fi

mkdir -p "$UDD_SH" || { echo "FATAL: cannot create $UDD_SH" >&2; exit 1; }

# ---------------------------------------------------------------------------
# Build launch args
# Common flags:
#   --no-first-run / --no-default-browser-check  suppress first-run nag dialogs
#   --disable-blink-features=AutomationControlled  belt-and-braces: ensures
#     navigator.webdriver stays false even if Playwright ever calls
#     Emulation.setAutomationOverride (not currently observed, but insurance).
# ---------------------------------------------------------------------------
ARGS=(
  "--user-data-dir=${UDD_WIN}"
  "--no-first-run"
  "--no-default-browser-check"
  "--disable-blink-features=AutomationControlled"
)

if [ "$LOGIN_MODE" = "1" ]; then
  echo "LOGIN MODE: launching without debug port for pristine authentication."
  echo "  exe: $CHROME_WIN"
  echo "  udd: $UDD_WIN"
  echo ""
  echo "  Log in to your site in this window, then close Chrome and run:"
  echo "  bash launch-chrome-debug.sh --url <your-site>"
  [ -n "$URL" ] && ARGS+=("$URL")
else
  echo "Launching Chrome"
  echo "  exe:  $CHROME_WIN"
  echo "  udd:  $UDD_WIN"
  echo "  port: $PORT"
  ARGS+=("--remote-debugging-port=${PORT}")
  [ -n "$URL" ] && ARGS+=("$URL")
fi

# Detach with nohup + EXPLICIT stdio redirection. Both halves matter:
#
#   * The redirection is essential. Without it the child inherits this script's
#     stdout, so a caller that pipes our output (`| head`) hangs forever: Chrome
#     keeps the write end of the pipe open, so the reader never sees EOF.
#
#   * We deliberately do NOT use PowerShell Start-Process. On Windows PowerShell
#     5.1, -ArgumentList does not quote elements containing spaces, so a profile
#     path like "C:\Users\Ryan Cai\..." is split into two argv entries. Chrome
#     then receives --user-data-dir=C:\Users\Ryan, fails to create that dir
#     (needs admin under C:\Users) and exits instantly -- Start-Process still
#     reports success, making it a silent failure. A bash array quotes correctly.
nohup "$CHROME_SH" "${ARGS[@]}" </dev/null >/dev/null 2>&1 &
disown

if [ "$LOGIN_MODE" = "1" ]; then
  echo "Chrome launched in login mode. No port to wait for."
  exit 0
fi

echo -n "Waiting for port ${PORT}"
for i in $(seq 1 20); do
  sleep 1
  if port_open; then
    echo " OK (${i}s)"
    curl -s --max-time 2 "http://127.0.0.1:${PORT}/json/version" | python -m json.tool 2>/dev/null || true
    print_connect_hint
    exit 0
  fi
  echo -n "."
done

echo " TIMEOUT"
echo "Port ${PORT} never opened. Diagnose:" >&2
echo "  - Is another process on the port?  netstat -ano | grep ${PORT}" >&2
echo "  - Chrome 136+ blocks the debug port on the DEFAULT profile dir." >&2
echo "    Confirm --user-data-dir points at a dedicated dir (currently: ${UDD_WIN})" >&2
exit 1
