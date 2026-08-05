#!/usr/bin/env bash
# Copy login state (cookies / logins / prefs) from the REAL Chrome "Default"
# profile into the dedicated debug profile, so CSP stays logged in there.
#
# Why this is needed at all:
#   Chrome 136+ refuses --remote-debugging-port on the DEFAULT user-data-dir, so
#   the debug browser must use a separate dir -- which starts out logged out.
#   Seeding gives us the effect of "work with the default profile" without
#   giving up the debug port.
#
# HARD REQUIREMENT: Chrome must be FULLY closed. Cookies / Local State are
# locked while Chrome runs, and a half-copied cookie DB decrypts to nothing.
#
# Usage: bash seed-profile-from-default.sh [--dst <win-path>] [--src <win-path>] [--yes]
set -uo pipefail

SRC_WIN="${LOCALAPPDATA:-}\\Google\\Chrome\\User Data"
DST_WIN="${LOCALAPPDATA:-}\\agent-browser-csp-profile"
ASSUME_YES=0

while [ $# -gt 0 ]; do
  case "$1" in
    --src) SRC_WIN="$2"; shift 2 ;;
    --dst) DST_WIN="$2"; shift 2 ;;
    --yes) ASSUME_YES=1; shift ;;
    -h|--help) sed -n '1,16p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

SRC="$(cygpath -u "$SRC_WIN")"
DST="$(cygpath -u "$DST_WIN")"

[ -d "$SRC" ] || { echo "FATAL: source profile not found: $SRC_WIN" >&2; exit 1; }

# --- refuse to run only while the RELEVANT profiles are held open -----------
# Precision matters here. The old check aborted on ANY chrome.exe, which made the
# script unusable: the skill tells you to launch the debug Chrome first, so a
# blanket check always tripped. Only two things actually block a clean copy:
#   * a Chrome holding the SOURCE profile  -> its cookie DB is locked mid-write
#   * a Chrome holding the DEST profile    -> we would overwrite files in use
# A Chrome on any unrelated profile is harmless.
procs_on() {  # procs_on <win-path-fragment>
  powershell -NoProfile -Command "
    Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" |
      Where-Object { \$_.CommandLine -match [regex]::Escape('$1') } |
      Select-Object -ExpandProperty ProcessId" 2>/dev/null | tr -d '\r' | tr '\n' ' ' | sed 's/ *$//'
}

# A Chrome started with no --user-data-dir is on the DEFAULT profile, i.e. our
# source. Catch that case too, since it will not contain the source path string.
default_profile_procs="$(powershell -NoProfile -Command "
  Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" |
    Where-Object { \$_.CommandLine -notmatch '--user-data-dir' } |
    Select-Object -ExpandProperty ProcessId" 2>/dev/null | tr -d '\r' | tr '\n' ' ' | sed 's/ *$//')"

src_procs="$(procs_on "$SRC_WIN")"
[ -n "$default_profile_procs" ] && src_procs="$src_procs $default_profile_procs"
src_procs="$(echo "$src_procs" | tr -s ' ' | sed 's/^ //;s/ $//')"
dst_procs="$(procs_on "$DST_WIN")"

if [ -n "$src_procs" ]; then
  echo "FATAL: Chrome is running on the SOURCE profile (PIDs: $src_procs)." >&2
  echo "Its cookie DB is locked; a half-copied DB decrypts to nothing." >&2
  echo "Close your everyday Chrome completely, then re-run." >&2
  echo "  Kill: powershell -NoProfile -Command \"Stop-Process -Id $src_procs -Force\"" >&2
  exit 1
fi

if [ -n "$dst_procs" ]; then
  echo "FATAL: Chrome is running on the DEST (debug) profile (PIDs: $dst_procs)." >&2
  echo "Close that window before overwriting its login state." >&2
  echo "  Kill: powershell -NoProfile -Command \"Stop-Process -Id $dst_procs -Force\"" >&2
  exit 1
fi

echo "src: $SRC_WIN"
echo "dst: $DST_WIN"
if [ "$ASSUME_YES" != "1" ]; then
  echo
  echo "This OVERWRITES the login state inside the dedicated debug profile."
  printf "Continue? [y/N] "
  read -r ans
  case "$ans" in y|Y|yes|YES) ;; *) echo "aborted."; exit 130 ;; esac
fi

mkdir -p "$DST/Default" || { echo "FATAL: cannot create $DST/Default" >&2; exit 1; }

# Back up whatever is already there, so a bad seed is recoverable.
if [ -f "$DST/Local State" ]; then
  bk="$DST.bak-$(date +%Y%m%d-%H%M%S)"
  echo "backing up existing dedicated profile -> $bk"
  cp -r "$DST" "$bk" 2>/dev/null || echo "  (warning: backup incomplete)"
fi

copied=0
missing=0

copy_one() {  # copy_one <relative path>
  local rel="$1"
  if [ -e "$SRC/$rel" ]; then
    mkdir -p "$(dirname "$DST/$rel")"
    if cp -r "$SRC/$rel" "$DST/$rel" 2>/dev/null; then
      echo "  + $rel"
      copied=$((copied+1))
    else
      echo "  ! FAILED $rel (locked?)" >&2
    fi
  else
    missing=$((missing+1))
  fi
}

echo "copying login state..."
# "Local State" holds the App-Bound-Encryption key that decrypts Cookies.
# It MUST travel together with the cookie DB or cookies decrypt to garbage.
copy_one "Local State"
copy_one "Default/Network/Cookies"
copy_one "Default/Network/Cookies-journal"
copy_one "Default/Cookies"              # pre-Chrome-96 location, harmless if absent
copy_one "Default/Login Data"
copy_one "Default/Login Data For Account"
copy_one "Default/Preferences"
copy_one "Default/Secure Preferences"
copy_one "Default/Web Data"
copy_one "Default/Local Storage"
copy_one "Default/Session Storage"
copy_one "Default/Trust Tokens"
# IndexedDB is not optional for modern SPAs: AliExpress and most React/Vue
# consoles keep auth tokens and device fingerprints here, not in cookies alone.
# Skipping it is why a cookie-only seed can still land you on the login page.
copy_one "Default/IndexedDB"
copy_one "Default/Service Worker/Database"
# History/visit data makes the profile look aged. A profile with zero history is
# a "brand new device" to a risk engine, which is what triggers SMS/email 2FA.
copy_one "Default/History"
copy_one "Default/Network/Network Persistent State"
copy_one "Default/Network/TransportSecurity"

echo
echo "done: ${copied} item(s) copied, ${missing} not present in source."
cat <<'EOF'

Next:
  bash launch-chrome-debug.sh --url https://csp.aliexpress.com/
  bash check-browser.sh --expect csp.aliexpress.com     # zero-footprint check

Note the check above reads only the CDP HTTP endpoint, so it does NOT attach.
Verify the login state BEFORE attaching anything.

If it still lands on login.aliexpress.com, the copied cookies were rejected.
On Chrome 127+ Windows, cookies are sealed with App-Bound Encryption: the key
in "Local State" is bound to the Chrome INSTALLATION and OS user, not to the
profile path, so a same-machine copy usually decrypts -- but a Chrome update
or key rotation between copy and use can still invalidate it.

That is not fatal, and seeding was only ever a shortcut. Just log in once in
that window while nothing is attached; the dedicated profile keeps the session
from then on.
EOF
