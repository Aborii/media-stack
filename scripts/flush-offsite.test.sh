#!/usr/bin/env bash
# Runs the real sender and status service against the real receiver, on
# loopback addresses in a throwaway folder. Nothing reaches the PC or Telegram.
#
#   scripts/flush-offsite.test.sh
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
root="$(mktemp -d "${TMPDIR:-/var/tmp}/flush-test-XXXXXX")"
pid=
trap '[ -n "$pid" ] && kill "$pid" 2>/dev/null; rm -rf "$root"' EXIT
port=18899 failed=0
export TG_DISABLE=1 DEST="$root/q" UPLOAD_KEY_FILE="$root/pc/receiver.key"
export LOCAL_URL="https://127.0.0.2:$port/upload" LOCAL_CERT="$root/pc/tls.crt"
export TAILSCALE_URL="http://127.0.0.3:$port/upload"
mkdir -p "$DEST/offsite" "$root/pc" "$root/other"
head -c 48 /dev/urandom | base64 -w0 > "$root/pc/receiver.key"
"$repo/receiver/make-cert.sh" "$root/pc" 127.0.0.2 >/dev/null
"$repo/receiver/make-cert.sh" "$root/other" 127.0.0.2 >/dev/null
head -c 2000000 /dev/urandom > "$root/data"

ok() { if eval "$2"; then echo "ok    $1"; else echo "FAIL  $1"; failed=1; sed 's/^/      /' "$root/out"; fi; }
receiver() { # receiver [VAR=value...]
  stop
  env BACKUP_HOME="$root/pc" BACKUP_BIND=127.0.0.3 BACKUP_LAN_BIND=127.0.0.2 \
    BACKUP_LAN_PEERS=127.0.0.1 BACKUP_PORT=$port "$@" node "$repo/receiver/backup-receiver.js" > "$root/receiver.out" 2>&1 &
  pid=$!; sleep 1
}
stop() { [ -z "$pid" ] || { kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null || true; }; pid=; }
n=0
archive() { # a new pending archive, the only one
  rm -f "$DEST"/offsite/*; n=$((n + 1))
  name="media-stack-20270101-0000$(printf %02d $n).tar.gz"; a="$DEST/offsite/$name"
  tar czf "$a" -C "$root" data; sha256sum "$a" | cut -d' ' -f1 > "$a.sha256"
}
flush() { "$repo/scripts/flush-offsite.sh" > "$root/out" 2>&1 || true; }
route() {
  LOCAL_RECEIVER_URL="https://127.0.0.2:$port/status" RECEIVER_URL="http://127.0.0.3:$port/status" \
  BACKUP_KEY_FILE="$UPLOAD_KEY_FILE" STATUS_CACHE="$root/cache" \
  python3 -c "import sys; sys.dont_write_bytecode=True
from importlib.machinery import SourceFileLoader as L
print(L('s','$repo/scripts/backup-status.py').load_module().receiver_state()[1])" 2>/dev/null
}

receiver
archive; flush
ok "sends over the local route first" 'grep -q "sent (.*, local route)" "$root/out" && cmp -s "$a" "$root/pc/archives/$name"'
ok "the status service asks over the local route" '[ "$(route)" = local ]'

archive; LOCAL_CERT="$root/other/tls.crt" flush
ok "another certificate is refused, and Tailscale delivers" 'grep -q "local route failed (http 000, curl 60)" "$root/out" && grep -q "sent (.*, tailscale route)" "$root/out"'
ok "the status service refuses another certificate too" '[ "$(LOCAL_CERT=$root/other/tls.crt route)" = tailscale ]'

archive; LOCAL_CERT="$root/none" flush
ok "no certificate skips the local route" 'grep -q "local route skipped" "$root/out" && grep -q "tailscale route)" "$root/out"'

archive; echo "$(printf 'a%.0s' {1..64})" > "$a.sha256"; flush
ok "a refusal is final, not tried on the next route" '[ -f "$a.bad" ] && [ "$(grep -c "checksum mismatch" "$root/receiver.out")" = 1 ]'

receiver BACKUP_LAN_PEERS=127.0.0.9
archive; flush
ok "an address that is not the server's is turned away, and Tailscale delivers" 'grep -q "local route failed" "$root/out" && grep -q "tailscale route)" "$root/out"'

receiver BACKUP_BIND=127.0.0.4
archive; flush
ok "delivers with Tailscale off" 'grep -q "sent (.*, local route)" "$root/out"'

receiver BACKUP_BIND=192.0.2.1
archive; flush
ok "the receiver takes the local route while it waits for Tailscale" 'grep -q "waiting for 192.0.2.1" "$root/receiver.out" && grep -q "sent (.*, local route)" "$root/out"'

receiver BACKUP_LAN_BIND=192.0.2.1
archive; flush
ok "delivers over Tailscale with the home address missing" 'grep -q "sent (.*, tailscale route)" "$root/out"'

mv "$root/pc/tls.key" "$root/key"; echo junk > "$root/pc/tls.key"
receiver
archive; flush
ok "a broken key leaves Tailscale working" 'grep -q "local route off" "$root/receiver.out" && grep -q "sent (.*, tailscale route)" "$root/out"'
mv "$root/key" "$root/pc/tls.key"

stop
archive; flush
ok "PC off: still pending, not marked bad" 'grep -q "receiver unreachable" "$root/out" && [ ! -f "$a.bad" ] && [ ! -f "$a.sent" ]'
ok "PC off: the status service says so" '[ "$(route)" = None ]'
exit $failed
