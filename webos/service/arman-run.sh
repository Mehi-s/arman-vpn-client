#!/bin/sh
# Arman VPN core control script for webOS (POSIX sh / busybox compatible).
#
# Subcommands: ensure | start | stop | status | launchlog
#
# The service runs inside a jail on unrooted TVs, so some paths are not
# readable or executable. This script probes a writable, exec-capable folder
# (under /media/developer in Developer Mode, /home/root on rooted TVs, the
# internal storage, or /tmp as the last resort), installs the bundled
# armv7/arm64 core binary there, and supervises it with a pid file.
#
# The core runs in its -app mode as a detached background process (nohup), so
# it keeps running when the Luna service goes idle after the app closes.
set -u

SCRIPT_DIR=$(cd "$(dirname "$0")" 2>/dev/null && pwd)
BUNDLED_DIR="$SCRIPT_DIR/bin"
VERSION_FILE="$SCRIPT_DIR/VERSION"

# --------------------------------------------------------------------------
# Pick a data directory that is both writable and allows execution. Falls back
# through several candidates so it works on retail, dev and rooted firmwares.
# Override with the ARMAN_DATA_DIR environment variable (tests).
# --------------------------------------------------------------------------
pick_datadir() {
    if [ -n "${ARMAN_DATA_DIR:-}" ]; then
        if mkdir -p "$ARMAN_DATA_DIR" 2>/dev/null; then echo "$ARMAN_DATA_DIR"; return 0; fi
    fi
    for d in /media/developer/armanvpn /home/root/armanvpn /media/internal/.armanvpn /tmp/armanvpn; do
        # A folder validated on an earlier run keeps an .exec_ok marker:
        # execution is a mount property, so the write/exec probe is skipped
        # while the marker exists and the folder is still writable.
        if [ -f "$d/.exec_ok" ] && [ -w "$d" ]; then echo "$d"; return 0; fi
        mkdir -p "$d" 2>/dev/null || continue
        if ( echo x >"$d/.w" ) 2>/dev/null; then
            printf '#!/bin/sh\nexit 0\n' >"$d/.x" 2>/dev/null
            chmod +x "$d/.x" 2>/dev/null
            if "$d/.x" 2>/dev/null; then
                rm -f "$d/.w" "$d/.x" 2>/dev/null
                : >"$d/.exec_ok" 2>/dev/null
                echo "$d"; return 0
            fi
        fi
        rm -f "$d/.w" "$d/.x" 2>/dev/null
    done
    echo /tmp/armanvpn
}

DATA_DIR=$(pick_datadir)
BIN_DIR="$DATA_DIR/bin"
BIN="$BIN_DIR/arman-vpn-core"
DATA_SUB="$DATA_DIR/data"
LOG="$DATA_DIR/launch.log"
PIDFILE="$DATA_DIR/core.pid"
VERFILE="$DATA_DIR/bin.version"
mkdir -p "$DATA_DIR" "$BIN_DIR" "$DATA_SUB" "$DATA_DIR/tmp" 2>/dev/null

bundled_version() {
    cat "$VERSION_FILE" 2>/dev/null || echo dev
}

pick_bin_source() {
    case "$(uname -m 2>/dev/null)" in
        aarch64|arm64) echo "$BUNDLED_DIR/arman-vpn-core-linux-arm64" ;;
        *) echo "$BUNDLED_DIR/arman-vpn-core-linux-armv7" ;;
    esac
}

do_install() {
    src=$(pick_bin_source)
    [ -f "$src" ] || src="$BUNDLED_DIR/arman-vpn-core-linux-armv7"
    [ -f "$src" ] || return 1
    cp "$src" "$BIN.tmp" 2>/dev/null || return 1
    chmod 755 "$BIN.tmp" 2>/dev/null
    mv -f "$BIN.tmp" "$BIN" 2>/dev/null || return 1
    bundled_version >"$VERFILE" 2>/dev/null
    return 0
}

# Reinstall the bundled core when it is missing or the package brought a newer
# one (the version marker written at install differs from the bundled VERSION).
ensure_installed() {
    want=$(bundled_version)
    have=$(cat "$VERFILE" 2>/dev/null)
    if [ -x "$BIN" ] && [ "$have" = "$want" ]; then return 0; fi
    do_install
}

is_running() {
    [ -f "$PIDFILE" ] || return 1
    p=$(cat "$PIDFILE" 2>/dev/null)
    [ -n "$p" ] || return 1
    kill -0 "$p" 2>/dev/null || return 1
    # A recycled pid must not be mistaken for our core.
    if [ -r "/proc/$p/cmdline" ]; then
        cat "/proc/$p/cmdline" 2>/dev/null | tr '\0' ' ' | grep -q "arman-vpn-core" || return 1
    fi
    return 0
}

print_status() {
    if is_running; then
        echo "{\"running\":true,\"pid\":$(cat "$PIDFILE" 2>/dev/null),\"dataDir\":\"$DATA_DIR\",\"version\":\"$(cat "$VERFILE" 2>/dev/null)\"}"
    else
        echo "{\"running\":false,\"pid\":0,\"dataDir\":\"$DATA_DIR\",\"version\":\"$(cat "$VERFILE" 2>/dev/null)\"}"
    fi
}

do_ensure() {
    if ensure_installed; then
        echo "{\"dataDir\":\"$DATA_DIR\",\"bin\":\"$BIN\",\"installed\":true,\"version\":\"$(bundled_version)\"}"
    else
        echo "{\"dataDir\":\"$DATA_DIR\",\"bin\":\"$BIN\",\"installed\":false,\"version\":\"$(bundled_version)\"}"
    fi
}

do_start() {
    if is_running; then
        print_status
        return 0
    fi
    rm -f "$PIDFILE" 2>/dev/null
    if ! ensure_installed; then
        echo "error: install failed"
        return 1
    fi
    mkdir -p "$DATA_SUB" "$DATA_DIR/tmp" 2>/dev/null
    cd "$DATA_DIR" 2>/dev/null
    {
        echo "--- starting $(date 2>/dev/null) version=$(bundled_version) arch=$(uname -m 2>/dev/null)"
    } >"$LOG" 2>/dev/null
    nohup env -i \
        GODEBUG=madvdontneed=1 \
        PATH=/usr/bin:/bin \
        HOME="$DATA_DIR" TMPDIR="$DATA_DIR/tmp" \
        "$BIN" -app -data-dir "$DATA_SUB" >>"$LOG" 2>&1 </dev/null &
    p=$!
    echo "$p" >"$PIDFILE"
    echo "{\"started\":true,\"pid\":$p,\"dataDir\":\"$DATA_DIR\",\"version\":\"$(bundled_version)\"}"
    return 0
}

do_stop() {
    if [ -f "$PIDFILE" ]; then
        p=$(cat "$PIDFILE" 2>/dev/null)
        if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then
            kill "$p" 2>/dev/null
            i=0
            while kill -0 "$p" 2>/dev/null; do
                i=$((i + 1)); [ "$i" -ge 10 ] && break
                sleep 1
            done
            if kill -0 "$p" 2>/dev/null; then kill -9 "$p" 2>/dev/null; fi
        fi
        rm -f "$PIDFILE" 2>/dev/null
    fi
    echo "{\"stopped\":true}"
}

do_launchlog() {
    tail -n 20 "$LOG" 2>/dev/null | tr -d '\r'
}

case "${1:-}" in
    ensure)    do_ensure ;;
    start)     do_start ;;
    stop)      do_stop ;;
    status)    print_status ;;
    launchlog) do_launchlog ;;
    *) echo "usage: $0 {ensure|start|stop|status|launchlog}"; exit 1 ;;
esac
