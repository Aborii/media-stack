#!/usr/bin/env bash
# Tests for wifi-watchdog and wifi-hotspot, with every system command replaced
# by a stub that logs what it was asked to do. Touches nothing on the host:
# safe to run as aborii anywhere.
#
#   scripts/test-wifi-hotspot.sh
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
PASS=0
FAIL=0

setup() {
  T=$(mktemp -d "${TMPDIR:-/var/tmp}/wifi-hotspot-test-XXXXXX")
  mkdir -p "$T/bin" "$T/run" "$T/hs" "$T/state" "$T/net" "$T/netplan"
  : > "$T/log"
  export LOG=$T/log
  stub() { printf '#!/bin/sh\n%s\n' "$2" > "$T/bin/$1"; chmod +x "$T/bin/$1"; }
  # The cable (eth) answers only when WIRED_PING_RC says so.
  stub ping       'echo "ping $*" >> "$LOG"; case "$*" in *"-I eth"*) exit ${WIRED_PING_RC:-1} ;; *1.1.1.1*) exit ${PING_INTERNET_RC:-${PING_RC:-1}} ;; esac; exit ${PING_RC:-1}'
  stub sleep      'exit 0'
  stub modprobe   'echo "modprobe $*" >> "$LOG"'
  # As on the mini: networkd held no D-Bus name, so networkctl's reload and
  # reconfigure fail. Only `systemctl reload systemd-networkd` (a signal) reloads.
  stub networkctl 'echo "networkctl $*" >> "$LOG"; echo "Unit dbus-org.freedesktop.network1.service not found." >&2; exit 1'
  stub netplan    'echo "netplan $*" >> "$LOG"; exit ${NETPLAN_RC:-0}'
  # The page's listeners, unless a test says one is not up.
  stub ss         'case "$*" in
  *-lnu*) [ -z "${NO_DNS_LISTEN:-}" ] && echo "UNCONN 0 0 10.42.0.1:5300 0.0.0.0:*" ;;
  *-lnt*) [ -z "${NO_WEB_LISTEN:-}" ] && echo "LISTEN 0 5 10.42.0.1:8099 0.0.0.0:*" ;;
esac
exit 0'
  # The nat rules as a list in $T/nat: -I adds one, -D removes one or fails.
  stub iptables   'echo "iptables $*" >> "$LOG"
op=$3; shift 3; rule="$*"; touch "$T/nat"
case $op in
  -I) echo "$rule" >> "$T/nat" ;;
  -D) n=$(grep -nxF -- "$rule" "$T/nat" | head -1 | cut -d: -f1); [ -n "$n" ] || exit 1; sed -i "${n}d" "$T/nat" ;;
esac
exit 0'
  stub systemctl  'echo "systemctl $*" >> "$LOG"
case "$*" in
  "start wifi-hotspot-ap.service") exit ${AP_RC:-0} ;;
  *is-enabled*) exit 0 ;;
esac
exit 0'
  stub iw         'case "$*" in
  *"station dump"*) i=0; while [ $i -lt ${STATIONS:-0} ]; do echo "Station aa:bb:cc:dd:ee:0$i (on wlan)"; i=$((i+1)); done ;;
  *" link"*) [ -n "${LINK_SSID+x}" ] && printf "Connected to aa:bb:cc:dd:ee:ff (on wlan)\n\tSSID: %s\n\tfreq: 2437\n" "$LINK_SSID" ;;
esac'
  # The cable (eth) has a default route only when WIRED_GW is set (plugged in).
  stub ip         'echo "ip $*" >> "$LOG"
case "$*" in
  *"route show default dev eth"*) [ -n "${WIRED_GW:-}" ] && echo "default via $WIRED_GW dev eth proto dhcp" ;;
  *"neigh show dev eth"*) ;;
  *"route show default"*) gw=${DEFAULT_GW-192.168.70.1}; [ -n "$gw" ] && echo "default via $gw dev wlan proto dhcp" ;;
  *"addr show"*) [ -e "$T/addr" ] && echo "    inet 10.42.0.1/24 brd 10.42.0.255 scope global wlan" ;;
  *"neigh show"*) [ -n "${NEIGH_REACHABLE:-}" ] && echo "${DEFAULT_GW-192.168.70.1} lladdr aa:bb:cc:dd:ee:ff REACHABLE" ;;
esac
exit 0'
  # A networkd reload gives the radio the hotspot address while the hotspot's
  # .network file is in place, and takes it away once it is gone.
  stub systemctl  'echo "systemctl $*" >> "$LOG"
case "$*" in
  "reload systemd-networkd"|"restart systemd-networkd")
    [ -n "${NO_ADDR:-}" ] && exit 0
    if [ "$1" = reload ] && [ -n "${RELOAD_FAILS:-}" ]; then exit 1; fi
    if [ -f "${NET_DIR:-/nonexistent}/05-wifi-hotspot.network" ]; then touch "$T/addr"; else rm -f "$T/addr"; fi
    exit 0 ;;
  "restart media-stack-firewall.service") exit ${FW_RC:-0} ;;
  "start wifi-hotspot-page.service") exit ${PAGE_RC:-0} ;;
  "start wifi-hotspot-ap.service") exit ${AP_RC:-0} ;;
  *"is-active wifi-hotspot-ap.service"*) exit ${AP_ACTIVE_RC:-0} ;;
  *"is-active netplan-wpa-wlan.service"*) exit ${CLIENT_ACTIVE_RC:-0} ;;
  *is-enabled*) [ -n "${FW_OFF:-}" ] && exit 1; exit 0 ;;
esac
exit 0'
  stub wpa_cli    'case "$*" in
  *scan_results*) printf "bssid / frequency / signal level / flags / ssid\n"; [ -f "${SCAN_FILE:-/nonexistent}" ] && cat "$SCAN_FILE"; exit 0 ;;
  *scan*) if [ -n "${SCAN_FAIL_ONCE:-}" ] && [ ! -e "$T/scanned-once" ]; then touch "$T/scanned-once"; exit 1; fi; exit ${SCAN_RC:-0} ;;
esac'
  # The hotspot as the watchdog sees it: logs, and answers known-visible.
  stub hotspot    'echo "hotspot $*" >> "$LOG"; [ "$1" = known-visible ] && exit ${KNOWN_RC:-1}
[ "$1" = current-ssid ] && { [ -n "${CUR_SSID:-}" ] || exit 2; printf "%s" "$CUR_SSID"; exit 0; }
exit ${HOTSPOT_RC:-0}'
  export PATH="$T/bin:$PATH" T
  export RUN_DIR=$T/run STATE_DIR=$T/state HOTSPOT_DIR=$T/hs HOTSPOT=$T/bin/hotspot
  export IF=wlan SETTLE=0 CLIENT_WAIT=0 SCAN_WAIT=0 JOIN_DELAY=0 NETPLAN_DIR=$T/netplan
  export HOTSPOT_NET_FILE=$T/net/05-wifi-hotspot.network HOME_LIST=$T/home-networks WIRED_IF=eth
  # The firewall script, run directly: logs, and fails when FW_RC says so.
  stub firewall   'echo "firewall WAN_IF=$WAN_IF" >> "$LOG"; exit ${FW_RC:-0}'
  export FIREWALL=$T/bin/firewall
  # Booted 100 s ago unless a test says otherwise, so no reboot is allowed.
  echo "100.00 200.00" > "$T/uptime"; export UPTIME_FILE=$T/uptime
  unset FW_OFF SCAN_FAIL_ONCE NO_ADDR RELOAD_FAILS FW_RC PAGE_RC NO_DNS_LISTEN NO_WEB_LISTEN GW PING_RC PING_INTERNET_RC LOCK_WAIT AP_ACTIVE_RC KNOWN_RC STATIONS AP_RC NETPLAN_RC SCAN_RC DEFAULT_GW SCAN_FILE HOTSPOT_RC DRY_RUN NEIGH_REACHABLE LINK_SSID CUR_SSID WIRED_GW WIRED_PING_RC CLIENT_ACTIVE_RC
}

teardown() { rm -rf "$T"; }

check() {
  local name=$1; shift
  if "$@"; then PASS=$((PASS + 1)); echo "ok    $name"
  else FAIL=$((FAIL + 1)); echo "FAIL  $name"; echo "----- log:"; cat "$T/log"; echo "----- output:"; cat "$T/out" 2>/dev/null; echo "-----"
  fi
}

logged() { grep -qF -- "$1" "$T/log"; }
not_logged() { ! grep -qF -- "$1" "$T/log"; }
said() { grep -qF -- "$1" "$T/out"; }
not_in_file() { ! grep -qF -- "$1" "$2"; }

watchdog() { sh "$HERE/wifi-watchdog" > "$T/out" 2>&1; }
hotspot() { sh "$HERE/wifi-hotspot" "$@" > "$T/out" 2>&1; }

# ------------------------------------------------------------------ watchdog

setup
PING_RC=0 watchdog
check "router up: no action, no hotspot" not_logged "hotspot"
teardown

setup
echo 2 > "$T/run/fails"; KNOWN_RC=1 watchdog
check "3rd failure, nothing saved in range: hotspot starts" logged "hotspot start"
check "3rd failure, nothing saved in range: fails reset" test "$(cat "$T/run/fails")" = 0
teardown

setup
echo 2 > "$T/run/fails"; KNOWN_RC=0 watchdog
check "3rd failure, saved network in range: no hotspot" not_logged "hotspot start"
teardown

setup
echo 3 > "$T/run/fails"; KNOWN_RC=0 watchdog
check "4th failure, saved network in range: driver reload as before" logged "modprobe -r"
teardown

setup
echo 2 > "$T/run/fails"; KNOWN_RC=2 watchdog
check "scan failed: no hotspot, keeps healing" not_logged "hotspot start"
teardown

setup
echo 0 > "$T/run/fails"; KNOWN_RC=1 watchdog
check "1st failure: no scan yet" not_logged "known-visible"
teardown

setup
echo 1 > "$T/run/fails"; KNOWN_RC=1 watchdog
check "2nd failure (about a minute in), nothing saved in range: hotspot starts" logged "hotspot start"
teardown

setup
echo 1 > "$T/run/fails"; KNOWN_RC=0 watchdog
check "2nd failure, saved network in range: restart as before, no hotspot" logged "systemctl restart netplan-wpa-wlan.service"
check "... no hotspot" not_logged "hotspot start"
teardown

setup
: > "$T/hs/active"; echo $(( $(date +%s) - 70 )) > "$T/hs/last-recheck"; STATIONS=0 KNOWN_RC=1 watchdog
check "hotspot up 70 s, nobody on it: looks for a saved network (every minute)" logged "hotspot known-visible"
teardown

setup
echo 5 > "$T/run/fails"; KNOWN_RC=1 DEFAULT_GW= watchdog
check "no default route at all (boot somewhere new): hotspot starts" logged "hotspot start"
teardown

setup
echo 2 > "$T/run/fails"; KNOWN_RC=1 HOTSPOT_RC=1 watchdog
check "hotspot fails to start: fails not reset, healing continues" test "$(cat "$T/run/fails")" = 3
teardown

setup
: > "$T/hs/active"; echo $(( $(date +%s) - 600 )) > "$T/hs/last-recheck"; STATIONS=1 watchdog
check "hotspot up, a phone on it: left alone" not_logged "hotspot stop"
teardown

setup
: > "$T/hs/active"; echo $(( $(date +%s) - 4 * 3600 )) > "$T/hs/last-recheck"; STATIONS=1 KNOWN_RC=0 watchdog
check "hotspot up 4 hours with a phone on it: rechecked anyway" logged "hotspot stop"
teardown

setup
: > "$T/hs/active"; date +%s > "$T/hs/last-recheck"; AP_ACTIVE_RC=3 watchdog
check "access point gone (networkd restart): hotspot brought back at once" logged "hotspot start"
check "... after a clean stop" logged "hotspot stop"
teardown

setup
: > "$T/hs/active"; STATIONS=0 KNOWN_RC=2 PING_RC=1 watchdog
check "recheck, scan failed and nothing answers: hotspot back at the next failure" test "$(cat "$T/run/fails")" = 9
teardown

setup
echo 3 > "$T/run/fails"; KNOWN_RC=0 PING_RC=1 PING_INTERNET_RC=0 watchdog
check "router ignores ping, internet answers: no driver reload" not_logged "modprobe"
check "router ignores ping, internet answers: no hotspot" not_logged "hotspot start"
check "router ignores ping, internet answers: count reset" test "$(cat "$T/run/fails")" = 0
teardown

setup
echo 9 > "$T/run/fails"; echo "99999.00 1.00" > "$T/uptime"; KNOWN_RC=0 watchdog
check "10th failure, saved network in range, reboot allowed: reboot first" logged "systemctl reboot"
check "... not the hotspot" not_logged "hotspot start"
teardown

setup
echo 9 > "$T/run/fails"; echo "99999.00 1.00" > "$T/uptime"; KNOWN_RC=1 watchdog
check "10th failure, nothing saved in range, reboot allowed: no reboot" not_logged "systemctl reboot"
check "10th failure, nothing saved in range, reboot allowed: hotspot" logged "hotspot start"
teardown

setup
echo 9 > "$T/run/fails"; KNOWN_RC=0 watchdog
check "10th failure, saved network in range, reboot not allowed: hotspot (the garden)" logged "hotspot start"
teardown

setup
echo 9 > "$T/run/fails"; echo "3000.00 1.00" > "$T/uptime"; chmod 555 "$T/state"; KNOWN_RC=0 watchdog
chmod 755 "$T/state"
check "reboot time cannot be saved (disk full or read-only), under 6 h up: no reboot" not_logged "systemctl reboot"
check "reboot time cannot be saved: the hotspot instead" logged "hotspot start"
teardown

setup
echo 8 > "$T/run/fails"; echo "3000.00 1.00" > "$T/uptime"; chmod 555 "$T/state"; KNOWN_RC=0 HOTSPOT_RC=1 watchdog
chmod 755 "$T/state"
check "reboot time cannot be saved, under 6 h up: the driver reload still runs" logged "modprobe -r"
teardown

setup
echo 8 > "$T/run/fails"; echo "30000.00 1.00" > "$T/uptime"; chmod 555 "$T/state"; KNOWN_RC=0 HOTSPOT_RC=1 watchdog
chmod 755 "$T/state"
check "reboot time cannot be saved, over 6 h up: reboots on uptime alone" logged "systemctl reboot"
teardown

setup
echo 9 > "$T/run/fails"; echo "30000.00 1.00" > "$T/uptime"; chmod 555 "$T/state"; KNOWN_RC=0 watchdog
chmod 755 "$T/state"
check "read-only state, saved network in range, over 6 h up: no reboot (the once-marker cannot stick)" not_logged "systemctl reboot"
check "... the hotspot instead" logged "hotspot start"
teardown

setup
echo 9 > "$T/run/fails"; echo "90000.00 1.00" > "$T/uptime"; chmod 555 "$T/state"; KNOWN_RC=0 watchdog
chmod 755 "$T/state"
check "read-only state, saved network in range, over 24 h up: the reboot still comes" logged "systemctl reboot"
teardown

setup
echo 9 > "$T/run/fails"; echo "99999.00 1.00" > "$T/uptime"; KNOWN_RC=2 watchdog
check "10th failure, the scan itself fails (wedged radio), reboot allowed: reboot first" logged "systemctl reboot"
teardown

setup
# The marker can be made but the reboot time cannot (a full disk: an empty
# file needs no data block), stood in for by a folder where the temp file goes.
mkdir "$T/state/last-reboot.tmp"
echo 9 > "$T/run/fails"; echo "3000.00 1.00" > "$T/uptime"; KNOWN_RC=0 watchdog
check "reboot time cannot be saved, marker can: no reboot" not_logged "systemctl reboot"
check "... and the one reboot is not used up" test ! -e "$T/state/rebooted-before-hotspot"
teardown

setup
echo 9 > "$T/run/fails"; echo "99999.00 1.00" > "$T/uptime"; : > "$T/state/rebooted-before-hotspot"; KNOWN_RC=2 watchdog
check "failed scan, already rebooted once: no second reboot" not_logged "systemctl reboot"
check "... the hotspot" logged "hotspot start"
teardown

setup
# The lock file already exists, as it does after the first run: no new files
# can be made in the folder, as when /run is out of inodes.
: > "$T/hs/lock"; : > "$T/hs/active"; date +%s > "$T/hs/last-recheck"; echo 2 > "$T/hs/ap-drops"; chmod 555 "$T/hs"; AP_ACTIVE_RC=3 watchdog
chmod 755 "$T/hs"
check "giving the hotspot up with /run not writable: it is still stopped" logged "hotspot stop"
teardown

setup
: > "$T/hs/active"; date +%s > "$T/hs/last-recheck"; AP_ACTIVE_RC=3 DRY_RUN=1 watchdog
check "dry run: a drop is not counted" test ! -e "$T/hs/ap-drops"
teardown

setup
: > "$T/hs/broken"; echo 3 > "$T/run/fails"; KNOWN_RC=0 watchdog
check "driver reload: the hotspot gets another try" test ! -e "$T/hs/broken"
teardown

setup
echo 1 > "$T/hs/ap-drops"; PING_RC=0 watchdog
check "connected: earlier access point drops forgotten" test ! -e "$T/hs/ap-drops"
teardown

setup
: > "$T/hs/active"; date +%s > "$T/hs/last-recheck"; echo 2 > "$T/hs/ap-drops"; AP_ACTIVE_RC=3 DRY_RUN=1 watchdog
check "dry run: writes no state" test ! -e "$T/hs/broken"
teardown

setup
echo 9 > "$T/run/fails"; echo "99999.00 1.00" > "$T/uptime"; KNOWN_RC=0 watchdog
check "reboot before the hotspot: marked, so it happens once" test -e "$T/state/rebooted-before-hotspot"
teardown

setup
echo 9 > "$T/run/fails"; echo "99999.00 1.00" > "$T/uptime"; : > "$T/state/rebooted-before-hotspot"; KNOWN_RC=0 watchdog
check "already rebooted once since a network last worked: hotspot, no second reboot" not_logged "systemctl reboot"
check "... the hotspot" logged "hotspot start"
teardown

setup
: > "$T/state/rebooted-before-hotspot"; : > "$T/hs/broken"; PING_RC=0 watchdog
check "connected: may reboot before the hotspot again next time" test ! -e "$T/state/rebooted-before-hotspot"
check "connected: the hotspot may be tried again" test ! -e "$T/hs/broken"
teardown

setup
: > "$T/hs/active"; date +%s > "$T/hs/last-recheck"; AP_ACTIVE_RC=3 KNOWN_RC=0 watchdog
check "access point dropped: checks for a saved network at once" logged "hotspot known-visible"
check "access point dropped: drop counted" test "$(cat "$T/hs/ap-drops")" = 1
teardown

setup
: > "$T/hs/active"; date +%s > "$T/hs/last-recheck"; echo 2 > "$T/hs/ap-drops"; AP_ACTIVE_RC=3 watchdog
check "access point dropped 3 times in a row: hotspot given up" test -e "$T/hs/broken"
check "... stopped" logged "hotspot stop"
check "... and not started again" not_logged "hotspot start"
check "... healing next: reboot rule reached at the next failure" test "$(cat "$T/run/fails")" = 6
teardown

setup
: > "$T/hs/broken"; echo 8 > "$T/run/fails"; KNOWN_RC=1 watchdog
check "hotspot given up, nothing saved in range: no hotspot" not_logged "hotspot start"
check "hotspot given up: the driver reload runs instead" logged "modprobe -r"
teardown

setup
: > "$T/hs/active"; echo $(( $(date +%s) - 600 )) > "$T/hs/last-recheck"; echo 2 > "$T/hs/ap-drops"; STATIONS=1 watchdog
check "access point up a full recheck period: drops forgotten" test ! -e "$T/hs/ap-drops"
teardown

setup
printf 'new\n' > "$T/netplan/70-joined-abc.yaml"; printf 'old\n' > "$T/netplan/70-joined-abc.yaml.bak"; PING_RC=0 watchdog
check "connected, the network's name cannot be read: the setup page's copy waits" test -e "$T/netplan/70-joined-abc.yaml.bak"
check "... and the file beside it is left as it is" grep -qx 'new' "$T/netplan/70-joined-abc.yaml"
teardown

setup
: > "$T/hs/active"; date +%s > "$T/hs/last-recheck"; STATIONS=0 watchdog
check "hotspot up, rechecked under 5 min ago: left alone" not_logged "hotspot stop"
teardown

setup
: > "$T/hs/active"; STATIONS=0 KNOWN_RC=0 watchdog
check "hotspot up, nobody on it, saved network back: hotspot stops" logged "hotspot stop"
check "... and stays stopped" not_logged "hotspot start"
teardown

setup
: > "$T/hs/active"; STATIONS=0 KNOWN_RC=1 watchdog
check "hotspot up, nobody on it, nothing saved in range: restarted" logged "hotspot start"
teardown

setup
: > "$T/hs/active"; echo 6 > "$T/run/fails"; STATIONS=1 watchdog
check "hotspot up: never reloads the driver" not_logged "modprobe"
check "hotspot up: never reboots" not_logged "systemctl reboot"
check "hotspot up: fails reset" test "$(cat "$T/run/fails")" = 0
teardown

setup
: > "$T/hs/firewall-stale"; PING_RC=0 watchdog
check "router back after the hotspot: firewall re-run" logged "firewall WAN_IF=wlan"
check "... and the mark cleared" test ! -e "$T/hs/firewall-stale"
teardown

setup
echo 1 > "$T/run/fails"; KNOWN_RC=1
( exec 9>"$T/hs/lock"; flock 9; watchdog )
check "a join holds the lock: watchdog does not restart the radio" not_logged "systemctl restart netplan-wpa"
check "a join holds the lock: fails not counted" test "$(cat "$T/run/fails")" = 1
teardown

# ------------------------------------------------------------------- hotspot

hs_env() {
  export PASS_FILE=$T/password NET_DIR=$T/net WPA_CONF=$T/wpa.conf RUN_DIR=$T/hs
  # netplan 1.2's own format: ssid=P"..." (see libnetplan's wpa template)
  printf 'ctrl_interface=/run/wpa_supplicant\n\nnetwork={\n  ssid=P"Home Net"\n  key_mgmt=WPA-PSK\n  psk="x"\n}\nnetwork={\n  ssid=P""\n}\n' > "$WPA_CONF"
}

setup; hs_env
hotspot start; rc=$?
check "no password file: refuses" test "$rc" -ne 0
check "no password file: radio untouched" not_logged "systemctl stop netplan-wpa"
check "no password file: not marked active" test ! -e "$T/hs/active"
teardown

setup; hs_env
printf 'short\n' > "$PASS_FILE"; hotspot start
check "7-character password: refuses, radio untouched" not_logged "systemctl stop netplan-wpa"
teardown

setup; hs_env
printf 'pa"ss\\word123\n' > "$PASS_FILE"; hotspot start
check "start: marked active" test -e "$T/hs/active"
check "start: client stopped" logged "systemctl stop netplan-wpa-wlan.service"
check "start: access point started" logged "systemctl start wifi-hotspot-ap.service"
check "start: page started" logged "systemctl start wifi-hotspot-page.service"
check "start: firewall re-run" logged "firewall WAN_IF=wlan"
check "start: password stored only as a 64-hex key" grep -qE '^	psk=[0-9a-f]{64}$' "$T/hs/ap.conf"
check "start: the passphrase itself is not in the config" not_in_file 'word123' "$T/hs/ap.conf"
check "start: config readable by root only" test "$(stat -c %a "$T/hs/ap.conf")" = 600
check "start: address and DHCP server" grep -qx 'DHCPServer=yes' "$T/net/05-wifi-hotspot.network"
check "start: hands out itself as DNS" grep -qx 'DNS=10.42.0.1' "$T/net/05-wifi-hotspot.network"
check "start: firewall marked for re-run once back home" test -e "$T/hs/firewall-stale"
check "start, D-Bus broken as on the mini: the radio still gets 10.42.0.1" test -e "$T/addr"
: > "$T/log"; hotspot start
check "start twice: second does nothing" not_logged "systemctl stop netplan-wpa"
teardown

setup; hs_env
printf 'longenough\n' > "$PASS_FILE"; NO_ADDR=1 ADDR_WAIT=2 hotspot start; rc=$?
check "address never comes: start fails" test "$rc" -ne 0
check "address never comes: no access point nobody could use" not_logged "systemctl start wifi-hotspot-ap.service"
check "address never comes: back to the saved networks" logged "systemctl start netplan-wpa-wlan.service"
check "address never comes: not left marked active" test ! -e "$T/hs/active"
teardown

setup; hs_env
printf 'longenough\n' > "$PASS_FILE"; hotspot start; hotspot stop
check "stop: the hotspot address goes with the hotspot's network file" test ! -e "$T/addr"
teardown

setup; hs_env
printf 'longenough\n' > "$PASS_FILE"; hotspot start
check "start: hotspot DNS goes to the page's answerer" \
  grep -qxF -- 'PREROUTING -i wlan -s 10.42.0.0/24 -p udp --dport 53 -j REDIRECT --to-ports 5300' "$T/nat"
check "start: hotspot plain web goes to the page" \
  grep -qxF -- 'PREROUTING -i wlan -s 10.42.0.0/24 -p tcp --dport 80 -j REDIRECT --to-ports 8099' "$T/nat"
check "start: each rule once" test "$(wc -l < "$T/nat")" = 2
teardown

setup; hs_env
printf 'longenough\n' > "$PASS_FILE"; PAGE_RC=1 hotspot start
check "page did not start: no redirects, so DNS is not sent to a closed port" test ! -s "$T/nat"
check "page did not start: the hotspot itself stays up" test -e "$T/hs/active"
teardown

# Type=simple: the start succeeds before the page binds. A port that never
# listens gets no redirect.
setup; hs_env
printf 'longenough\n' > "$PASS_FILE"; NO_DNS_LISTEN=1 LISTEN_WAIT=1 hotspot start
check "DNS answerer not listening: no DNS redirect" not_in_file '--dport 53' "$T/nat"
check "DNS answerer not listening: plain web still goes to the page" grep -qF -- '--dport 80' "$T/nat"
check "DNS answerer not listening: says so" said "DNS answerer is not listening"
teardown

setup; hs_env
printf 'longenough\n' > "$PASS_FILE"; NO_WEB_LISTEN=1 LISTEN_WAIT=1 hotspot start
check "page not listening: no web redirect" not_in_file '--dport 80' "$T/nat"
teardown

setup; hs_env
printf 'longenough\n' > "$PASS_FILE"; hotspot start
hotspot stop
check "stop: both redirects gone" test ! -s "$T/nat"
teardown

setup; hs_env
# Left behind twice over (a crash, then a start that added again): stop clears all.
for i in 1 2; do
  echo 'PREROUTING -i wlan -s 10.42.0.0/24 -p udp --dport 53 -j REDIRECT --to-ports 5300' >> "$T/nat"
  echo 'PREROUTING -i wlan -s 10.42.0.0/24 -p tcp --dport 80 -j REDIRECT --to-ports 8099' >> "$T/nat"
done
echo 'PREROUTING -i wlan -s 10.42.0.0/24 -p udp --dport 53 -j REDIRECT --to-ports 5300' >> "$T/nat"
echo 'PREROUTING -j DOCKER' >> "$T/nat"
hotspot stop
check "stop: every leftover redirect gone, other rules kept" test "$(cat "$T/nat")" = 'PREROUTING -j DOCKER'
teardown

# Run by hand while the watchdog (another process) holds the lock: wait, and
# give up without touching the radio. On the mini, a hand start raced the
# watchdog's next minute, which took the half-started hotspot for a drop.
setup; hs_env
printf 'longenough\n' > "$PASS_FILE"
( exec 8>"$T/hs/lock"; flock 8; LOCK_WAIT=1 sh "$HERE/wifi-hotspot" start 9>&- > "$T/out" 2>&1; echo $? > "$T/rc" )
check "start by hand while the watchdog runs: gives up" test "$(cat "$T/rc")" -ne 0
check "start by hand while the watchdog runs: radio untouched" not_logged "systemctl stop netplan-wpa"
check "start by hand while the watchdog runs: says it is waiting" said "waiting for the watchdog or a join"
teardown

setup; hs_env
printf 'longenough\n' > "$PASS_FILE"
( exec 9>"$T/hs/lock"; flock 9; LOCK_WAIT=1 hotspot start )
check "start from the watchdog (lock passed down on fd 9): runs" test -e "$T/hs/active"
teardown

setup; hs_env
printf 'longenough\n' > "$PASS_FILE"; hotspot start; : > "$T/log"; RELOAD_FAILS=1 ADDR_WAIT=2 hotspot stop
check "stop, reload does not take: networkd restarted" logged "systemctl restart systemd-networkd"
check "stop, reload does not take: the hotspot settings are gone before the radio joins home" \
  sh -c 'r=$(grep -n "restart systemd-networkd" "$1" | head -1 | cut -d: -f1); j=$(grep -n "start netplan-wpa-wlan" "$1" | head -1 | cut -d: -f1); [ -n "$r" ] && [ -n "$j" ] && [ "$r" -lt "$j" ]' _ "$T/log"
check "stop, reload does not take: no hotspot address left" test ! -e "$T/addr"
teardown

setup; hs_env
printf 'longenough\n' > "$PASS_FILE"; FW_RC=1 hotspot start; rc=$?
check "firewall does not take the hotspot network: the hotspot stays up (ssh still gets in)" test -e "$T/hs/active"
check "firewall does not take the hotspot network: says so" said "WARNING: the firewall did not take"
check "firewall does not take the hotspot network: retried once a network answers" test -e "$T/hs/firewall-stale"
teardown

setup; hs_env
printf 'longenough\n' > "$PASS_FILE"; AP_RC=1 hotspot start
check "access point refuses: back to the saved networks" logged "systemctl start netplan-wpa-wlan.service"
check "access point refuses: not left marked active" test ! -e "$T/hs/active"
check "access point refuses: network file removed" test ! -e "$T/net/05-wifi-hotspot.network"
teardown

setup; hs_env
printf 'longenough\n' > "$PASS_FILE"; hotspot start; : > "$T/log"; hotspot stop
check "stop: client back" logged "systemctl start netplan-wpa-wlan.service"
check "stop: not active" test ! -e "$T/hs/active"
check "stop: network file removed" test ! -e "$T/net/05-wifi-hotspot.network"
teardown

setup; hs_env
printf 'Old Cafe\n' > "$T/hs/scan"; printf 'Could not join X.\n' > "$T/hs/join-error"; hotspot stop
check "stop: the page's old network list goes" test ! -e "$T/hs/scan"
check "stop: the page's last error stays, so a phone back after a recheck still reads it" test -e "$T/hs/join-error"
teardown

setup; hs_env
printf 'longenough\n' > "$PASS_FILE"; touch "$T/hs/scan"; chmod 555 "$T/hs"; hotspot start; rc=$?; chmod 755 "$T/hs"
check "start, state folder not writable: refuses" test "$rc" -ne 0
check "start, state folder not writable: radio untouched" not_logged "systemctl stop netplan-wpa"
teardown

setup; hs_env
printf 'aa\tbb\tcc\tdd\tHome Net\n' > "$T/scanres"; SCAN_FILE=$T/scanres hotspot known-visible; rc=$?
check "known-visible: saved network in the scan → 0" test "$rc" = 0
check "known-visible: the page's list keeps signal, flags and name" \
  test "$(cat "$T/hs/scan")" = "$(printf 'cc\tdd\tHome Net')"
printf 'aa\tbb\tcc\tdd\tCafe\n' > "$T/scanres"; SCAN_FILE=$T/scanres hotspot known-visible; rc=$?
check "known-visible: only strangers → 1 (an empty saved ssid matches nothing)" test "$rc" = 1
printf 'aa\tbb\tcc\tdd\tHome Net Guest\n' > "$T/scanres"; SCAN_FILE=$T/scanres hotspot known-visible; rc=$?
check "known-visible: a longer name is not a match" test "$rc" = 1
SCAN_RC=1 hotspot known-visible; rc=$?
check "known-visible: scan failed → 2" test "$rc" = 2
printf 'aa\tbb\tcc\tdd\tHome Net\n' > "$T/scanres"; rm -f "$T/scanned-once"
SCAN_FAIL_ONCE=1 SCAN_FILE=$T/scanres hotspot known-visible; rc=$?
check "known-visible: a scan busy right after the client starts is tried once more" test "$rc" = 0
teardown

setup; hs_env
printf 'longenough\n' > "$PASS_FILE"; FW_OFF=1 hotspot start
check "firewall unit switched off: rules are still refreshed (disabling leaves them loaded)" logged "firewall WAN_IF=wlan"
check "... and still starts" test -e "$T/hs/active"
teardown

setup; hs_env
: > "$WPA_CONF"; hotspot known-visible; rc=$?
check "known-visible: nothing saved → 1" test "$rc" = 1
teardown

setup; hs_env
printf 'network={\n  ssid="Home Net"\n}\n' > "$WPA_CONF"
printf 'aa\tbb\tcc\tdd\tHome Net\n' > "$T/scanres"; SCAN_FILE=$T/scanres hotspot known-visible; rc=$?
check "known-visible: older netplan's ssid=\"...\" read too" test "$rc" = 0
teardown

setup; hs_env
printf 'network={\n  ssid=50616e\n}\n' > "$WPA_CONF"
printf 'aa\tbb\tcc\tdd\tCafe\n' > "$T/scanres"; SCAN_FILE=$T/scanres hotspot known-visible; rc=$?
check "known-visible: networks saved in a form it cannot read → 2, not 'nothing saved'" test "$rc" = 2
teardown

setup; hs_env
printf 'network={\n  ssid=P"caf\\303\\251"\n}\n' > "$WPA_CONF"
printf 'aa\tbb\tcc\tdd\tcaf\\xc3\\xa9\n' > "$T/scanres"; SCAN_FILE=$T/scanres hotspot known-visible; rc=$?
check "known-visible: non-ASCII name (octal in netplan, hex in the scan) matches" test "$rc" = 0
teardown

setup; hs_env
printf 'network={\n  ssid=P"broken\\\\"\n}\nnetwork={\n  ssid=P"bad\\x"\n}\n' > "$WPA_CONF"
printf 'aa\tbb\tcc\tdd\tCafe\n' > "$T/scanres"; SCAN_FILE=$T/scanres hotspot known-visible; rc=$?
check "known-visible: a saved name that will not decode → 2, never 'nothing saved'" test "$rc" = 2
teardown

setup; hs_env
printf 'longenough\n' > "$PASS_FILE"; hotspot start
recent() { [ -s "$1" ] && [ $(( $(date +%s) - $(cat "$1") )) -lt 5 ]; }
check "start: the 5-minute recheck counts from the start" recent "$T/hs/last-recheck"
teardown

setup
echo 3 > "$T/run/fails"; KNOWN_RC=1 HOTSPOT_RC=1 watchdog
check "hotspot fails to start: driver reload still runs at the 4th failure" logged "modprobe -r"
teardown

setup
echo 9 > "$T/run/fails"; KNOWN_RC=0 watchdog
check "10th failure, saved network in range but never connects: hotspot anyway" logged "hotspot start"
teardown

setup
echo 7 > "$T/run/fails"; KNOWN_RC=0 watchdog
check "8th failure, saved network in range: no hotspot yet" not_logged "hotspot start"
teardown

setup
: > "$T/hs/active"; STATIONS=0 KNOWN_RC=0 PING_RC=1 DEFAULT_GW=192.168.1.1 watchdog
check "recheck: saved network seen but its router never answers → next failure brings the hotspot back" test "$(cat "$T/run/fails")" = 9
teardown

setup
: > "$T/hs/active"; STATIONS=0 KNOWN_RC=0 PING_RC=0 DEFAULT_GW=192.168.1.1 watchdog
check "recheck: saved network back and its router answers → stays a client, count clean" test "$(cat "$T/run/fails")" = 0
teardown

setup
echo 9 > "$T/run/fails"; KNOWN_RC=0 PING_RC=1 PING_INTERNET_RC=0 watchdog
check "10th failure, router ignores ping but the internet answers: no hotspot" not_logged "hotspot start"
teardown

setup
: > "$T/hs/active"; STATIONS=0 KNOWN_RC=0 PING_RC=1 PING_INTERNET_RC=0 DEFAULT_GW=192.168.1.1 watchdog
check "recheck: router ignores ping but the internet answers → stays a client, count clean" test "$(cat "$T/run/fails")" = 0
teardown

setup
: > "$T/hs/active"; STATIONS=0 KNOWN_RC=2 watchdog
check "hotspot recheck, scan failed: stays a client" not_logged "hotspot start"
teardown

# The firewall script's own tests are in scripts/test-host-firewall.sh.

# Boot with Docker down (2026-12-30): the firewall step hung, the watchdog's
# time limit killed the start, and phones got no page and no redirects. A
# firewall that hangs must not hold back the page, the redirects or the start.
setup; hs_env
stub firewall 'echo "firewall started" >> "$LOG"; exec /bin/sleep 30'
printf 'longenough\n' > "$PASS_FILE"
t0=$(date +%s); FIREWALL_WAIT=1 hotspot start; rc=$?; took=$(( $(date +%s) - t0 ))
check "firewall hangs: start still finishes, within its time limit" test "$took" -lt 10
check "firewall hangs: the page started" logged "systemctl start wifi-hotspot-page.service"
check "firewall hangs: the redirects are on" grep -qF -- '--dport 53' "$T/nat"
check "firewall hangs: page and redirects come before the firewall" \
  sh -c 'p=$(grep -n "start wifi-hotspot-page" "$1" | head -1 | cut -d: -f1); f=$(grep -n "firewall started" "$1" | head -1 | cut -d: -f1); [ -n "$p" ] && [ -n "$f" ] && [ "$p" -lt "$f" ]' _ "$T/log"
check "firewall hangs: says so" said "WARNING: the firewall did not take"
teardown

setup; hs_env
printf 'longenough\n' > "$PASS_FILE"; hotspot start
grep -q 'restart media-stack-firewall' "$T/log"; rc=$?
check "start never waits on the firewall's unit (it waits for Docker)" test "$rc" -ne 0
teardown

# "Try my Wi-Fi again" from the page.
setup; hs_env
printf 'longenough\n' > "$PASS_FILE"; hotspot start; : > "$T/log"
DEFAULT_GW=192.168.1.1 PING_RC=0 hotspot retry; rc=$?
check "retry, a saved network answers: back on it" test "$rc" = 0
check "retry, a saved network answers: hotspot off" test ! -e "$T/hs/active"
check "retry, a saved network answers: hotspot not started again" not_logged "systemctl start wifi-hotspot-ap.service"
teardown

setup; hs_env
printf 'longenough\n' > "$PASS_FILE"; hotspot start
JOIN_WAIT=10 hotspot retry; rc=$?
check "retry, nothing answers: fails" test "$rc" -ne 0
check "retry, nothing answers: hotspot back" test -e "$T/hs/active"
check "retry, nothing answers: the page says so" grep -qF 'No saved Wi-Fi answered' "$T/hs/join-error"
teardown

setup; hs_env
printf 'longenough\n' > "$PASS_FILE"
( exec 8>"$T/hs/lock"; flock 8; LOCK_WAIT=1 sh "$HERE/wifi-hotspot" retry 9>&- > "$T/out" 2>&1; echo $? > "$T/rc" )
check "retry while the watchdog runs: gives up without touching the radio" not_logged "systemctl stop netplan-wpa"
teardown

# join: the file must be one the page wrote
setup; hs_env
hotspot join /etc/passwd; rc=$?
check "join: refuses a file that is not a joined network" test "$rc" -ne 0
check "join: ... and does not touch the radio" not_logged "systemctl"
teardown

joined() {
  export NETPLAN_DIR=$T/netplan
  J=$T/netplan/70-joined-abc.yaml
  printf 'network:\n  wifis:\n    wlan:\n      access-points:\n        "Cafe \\"5G\\"":\n          password: "x"\n' > "$J"
  printf 'longenough\n' > "$PASS_FILE"
}

setup; hs_env; joined
: > "$T/hs/active"; DEFAULT_GW=192.168.1.1 PING_RC=0 hotspot join "$J"; rc=$?
check "join, network answers: success" test "$rc" = 0
check "join, network answers: file kept" test -f "$J"
check "join, network answers: hotspot stopped" test ! -e "$T/hs/active"
check "join, network answers: applied" logged "netplan apply"
check "join, network answers: no error left" test ! -e "$T/hs/join-error"
teardown

setup; hs_env; joined
: > "$T/hs/active"; JOIN_WAIT=10 hotspot join "$J"; rc=$?
check "join, never online: fails" test "$rc" -ne 0
check "join, never online: file deleted" test ! -e "$J"
check "join, never online: hotspot back" test -e "$T/hs/active"
check "join, never online: says which network, by its real name" grep -qF 'Could not join Cafe "5G": no answer within 10 seconds' "$T/hs/join-error"
teardown

setup; hs_env; joined
printf 'old settings\n' > "$J.bak"
JOIN_WAIT=10 hotspot join "$J"
check "re-join fails: the network saved before comes back" grep -qx 'old settings' "$J"
check "re-join fails: no backup left" test ! -e "$J.bak"
teardown

setup; hs_env; joined
printf 'old settings\n' > "$J.bak"
DEFAULT_GW=192.168.1.1 PING_RC=0 hotspot join "$J"
check "re-join works: new settings kept, backup dropped" test ! -e "$J.bak" -a -f "$J"
check "... and they are the new ones" grep -qF 'Cafe' "$J"
teardown

setup; hs_env; joined
: > "$T/hs/active"; DEFAULT_GW=192.168.1.1 PING_RC=1 PING_INTERNET_RC=0 hotspot join "$J"; rc=$?
check "join, router ignores ping but the internet answers: success" test "$rc" = 0
teardown

setup; hs_env; joined
printf 'old settings\n' > "$J.bak"
( exec 9>"$T/hs/lock"; flock 9; LOCK_WAIT=1 hotspot join "$J" )
check "join, lock never free: the settings from before come back" grep -qx 'old settings' "$J"
check "join, lock never free: the page says so" test -s "$T/hs/join-error"
check "join, lock never free: radio untouched" not_logged "systemctl"
teardown

setup; hs_env; joined
NETPLAN_RC=1 hotspot join "$J"; rc=$?
check "join, netplan rejects the file: file deleted, hotspot back" test ! -e "$J" -a -e "$T/hs/active"
teardown

setup; hs_env; joined
hotspot join "$T/netplan/../password"; rc=$?
check "join: a path that climbs out of the folder is refused" test "$rc" -ne 0
teardown

# ----------------------------------------------------- the cable to the router

setup
WIRED_GW=192.168.71.1 WIRED_PING_RC=0 watchdog
check "cable works, first check: the Wi-Fi left on (two in a row first)" not_logged "systemctl stop netplan-wpa-wlan.service"
check "... counted" test "$(cat "$T/run/wired-ok")" = 1
WIRED_GW=192.168.71.1 WIRED_PING_RC=0 watchdog
check "cable works twice: the Wi-Fi switched off" logged "systemctl stop netplan-wpa-wlan.service"
check "... marked as turned off by the watchdog" test -e "$T/run/wifi-off"
teardown

setup
echo 1 > "$T/run/wired-ok"; echo 5 > "$T/run/fails"; WIRED_GW=192.168.71.1 WIRED_PING_RC=0 KNOWN_RC=1 watchdog
check "cable works, Wi-Fi failing: no hotspot" not_logged "hotspot start"
check "... no Wi-Fi healing either" not_logged "modprobe"
check "... the Wi-Fi's failure count cleared" test "$(cat "$T/run/fails")" = 0
teardown

setup
echo 5 > "$T/run/wired-ok"; CLIENT_ACTIVE_RC=3 WIRED_GW=192.168.71.1 WIRED_PING_RC=0 watchdog
check "cable works, Wi-Fi already off: nothing to do" not_logged "systemctl stop netplan-wpa-wlan.service"
teardown

setup
echo 5 > "$T/run/wired-ok"; : > "$T/run/wifi-off"; echo 9 > "$T/run/fails"; WIRED_GW=192.168.71.1 PING_RC=1 watchdog
check "cable router stops answering: the Wi-Fi back on at once" logged "systemctl start netplan-wpa-wlan.service"
check "... the mark cleared" test ! -e "$T/run/wifi-off"
check "... the cable's count reset" test "$(cat "$T/run/wired-ok")" = 0
check "... no hotspot in the same minute" not_logged "hotspot start"
teardown

setup
echo 5 > "$T/run/wired-ok"; : > "$T/run/wifi-off"; watchdog
check "cable unplugged (no route): the Wi-Fi back on" logged "systemctl start netplan-wpa-wlan.service"
check "... no link bounce (nothing to drop)" not_logged "ip link set dev eth down"
teardown

setup
echo 5 > "$T/run/wired-ok"; : > "$T/run/wifi-off"; WIRED_GW=192.168.71.1 watchdog
check "cable plugged in but carrying nothing: its link bounced, so its routes go" logged "ip link set dev eth down"
check "... and brought back up" logged "ip link set dev eth up"
check "... the Wi-Fi back on too" logged "systemctl start netplan-wpa-wlan.service"
: > "$T/log"; WIRED_GW=192.168.71.1 watchdog
check "... not bounced again within 10 minutes" not_logged "ip link set dev eth down"
teardown

setup
echo "1000.00 1.00" > "$T/uptime"; echo 300 > "$T/run/wired-bounced"; WIRED_GW=192.168.71.1 PING_RC=0 watchdog
check "cable still dead 10 minutes (of uptime) later: bounced again" logged "ip link set dev eth down"
teardown

# The gap is counted in uptime: a clock set back (NTP fixing a fast clock)
# must not hold the next bounce off.
setup
echo "1000.00 1.00" > "$T/uptime"; echo $(( $(date +%s) + 3600 )) > "$T/run/wired-bounced"; WIRED_GW=192.168.71.1 PING_RC=0 watchdog
check "a bounce time from a clock that ran ahead: bounced anyway" logged "ip link set dev eth down"
teardown

setup
echo "1000.00 1.00" > "$T/uptime"; echo 900 > "$T/run/wired-bounced"; WIRED_GW=192.168.71.1 PING_RC=0 watchdog
check "bounced 100 s of uptime ago: not again yet" not_logged "ip link set dev eth down"
teardown

# In the minute the cable is bounced it has no address for a few seconds: a
# firewall run then would leave its home network out, and clear the mark.
setup
: > "$T/hs/firewall-stale"; WIRED_GW=192.168.71.1 PING_RC=0 watchdog
check "cable bounced, Wi-Fi connected, firewall marked stale: not re-read this minute" not_logged "firewall WAN_IF=wlan"
check "... the mark kept for the next check" test -e "$T/hs/firewall-stale"
: > "$T/log"; echo "9999.00 1.00" > "$T/uptime"; rm -f "$T/run/wired-bounced"; PING_RC=0 watchdog
check "... next check, no bounce: re-read" logged "firewall WAN_IF=wlan"
teardown

setup
: > "$T/hs/active"; date +%s > "$T/hs/last-recheck"; : > "$T/hs/firewall-retry"; STATIONS=1 WIRED_GW=192.168.71.1 watchdog
check "cable bounced while the hotspot's firewall waits for a retry: not this minute" test -e "$T/hs/firewall-retry"
teardown

# The hotspot's start runs the firewall itself, in its own process: in the
# minute the cable was bounced that run may see the cable with no address, so
# it is marked to be re-read at a later check.
setup
: > "$T/hs/active"; STATIONS=0 KNOWN_RC=1 WIRED_GW=192.168.71.1 PING_RC=0 watchdog
check "hotspot restarted in the minute the cable was bounced: firewall marked to retry" test -e "$T/hs/firewall-retry"
teardown

setup
echo 1 > "$T/run/fails"; KNOWN_RC=1 WIRED_GW=192.168.71.1 watchdog
check "hotspot started after failed checks, cable bounced: firewall marked to retry" test -e "$T/hs/firewall-retry"
teardown

setup
echo 1 > "$T/run/fails"; KNOWN_RC=1 watchdog
check "hotspot started with no bounce: no extra retry mark" test ! -e "$T/hs/firewall-retry"
teardown

setup
: > "$T/hs/broken"; : > "$T/state/rebooted-before-hotspot"; : > "$T/hs/join-error"; echo 1 > "$T/run/wired-ok"
WIRED_GW=192.168.71.1 WIRED_PING_RC=0 watchdog
check "cable works: a given-up hotspot may be tried again later" test ! -e "$T/hs/broken"
check "... and the one reboot before the hotspot is free again" test ! -e "$T/state/rebooted-before-hotspot"
check "... the page's old error gone" test ! -e "$T/hs/join-error"
teardown

setup
echo 1 > "$T/run/fails"; KNOWN_RC=1 watchdog
check "no cable at all: as before, the hotspot at the 2nd failure" logged "hotspot start"
check "... the Wi-Fi never switched off" not_logged "systemctl stop netplan-wpa-wlan.service"
teardown

setup
: > "$T/hs/active"; echo 1 > "$T/run/wired-ok"; STATIONS=0 WIRED_GW=192.168.71.1 WIRED_PING_RC=0 watchdog
check "cable starts working while the hotspot runs, nobody on it: the hotspot stops" logged "hotspot stop"
check "... and does not come back" not_logged "hotspot start"
check "... the Wi-Fi off" logged "systemctl stop netplan-wpa-wlan.service"
teardown

setup
: > "$T/hs/active"; date +%s > "$T/hs/last-recheck"; echo 1 > "$T/run/wired-ok"; STATIONS=1 WIRED_GW=192.168.71.1 WIRED_PING_RC=0 watchdog
check "cable works, a phone on the hotspot: the hotspot stays for now" not_logged "hotspot stop"
check "... the Wi-Fi radio left to the hotspot" not_logged "systemctl stop netplan-wpa-wlan.service"
teardown

setup
: > "$T/hs/firewall-stale"; echo 1 > "$T/run/wired-ok"; WIRED_GW=192.168.71.1 WIRED_PING_RC=0 watchdog
check "cable works after the hotspot: the firewall re-read" logged "firewall WAN_IF=wlan"
check "... the mark cleared" test ! -e "$T/hs/firewall-stale"
teardown

# ------------------------------------------------- the network audit, 2026-12-31

setup
echo 3 > "$T/run/fails"; KNOWN_RC=0 PING_RC=1 PING_INTERNET_RC=1 NEIGH_REACHABLE=1 watchdog
check "router ignores ping, internet down, router answers ARP: no failure" test "$(cat "$T/run/fails")" = 0
check "... no driver reload" not_logged "modprobe"
teardown

setup
echo 3 > "$T/run/fails"; KNOWN_RC=0 PING_RC=1 PING_INTERNET_RC=1 watchdog
check "nothing answers, not even ARP: still a failure" test "$(cat "$T/run/fails")" = 4
check "... healed as usual" logged "modprobe -r"
teardown

setup
: > "$T/net/05-wifi-hotspot.network"; PING_RC=0 watchdog
check "hotspot's network file left with no hotspot: removed" test ! -e "$T/net/05-wifi-hotspot.network"
check "... and networkd told" logged "systemctl reload systemd-networkd"
teardown

setup
: > "$T/net/05-wifi-hotspot.network"; : > "$T/hs/active"; date +%s > "$T/hs/last-recheck"; STATIONS=1 watchdog
check "hotspot's network file while the hotspot runs: kept" test -e "$T/net/05-wifi-hotspot.network"
teardown

setup
: > "$T/hs/active"; date +%s > "$T/hs/last-recheck"; : > "$T/hs/firewall-retry"; STATIONS=1 watchdog
check "hotspot whose firewall run failed: tried again" logged "firewall WAN_IF=wlan"
check "... and the mark cleared once it works" test ! -e "$T/hs/firewall-retry"
teardown

setup
: > "$T/hs/active"; date +%s > "$T/hs/last-recheck"; : > "$T/hs/firewall-retry"; STATIONS=1 FW_RC=1 watchdog
check "hotspot firewall still failing: the mark stays for next minute" test -e "$T/hs/firewall-retry"
teardown

setup
: > "$T/hs/firewall-stale"; PING_RC=0 FIREWALL=$T/none watchdog
check "firewall script missing: not taken as done (the mark stays)" test -e "$T/hs/firewall-stale"
check "... and says so" said "no firewall script"
teardown

id12() { printf '%s' "$1" | sha256sum | cut -c1-12; }

setup
f=$T/netplan/70-joined-$(id12 Cafe).yaml
printf 'untried\n' > "$f"; printf 'last good\n' > "$f.bak"
PING_RC=0 CUR_SSID=Cafe watchdog
check "cut-off join, the mini is on that network now: the new file is kept" grep -qx 'untried' "$f"
check "... the copy from before dropped" test ! -e "$f.bak"
teardown

setup
f=$T/netplan/70-joined-$(id12 Cafe).yaml
printf 'untried\n' > "$f"; printf 'last good\n' > "$f.bak"
PING_RC=0 CUR_SSID=Home watchdog
check "cut-off join, the mini is on another network: the settings from before come back" grep -qx 'last good' "$f"
check "... no copy left" test ! -e "$f.bak"
teardown

setup
PING_RC=0 watchdog
check "connected, no copy waiting: the network's name is not even asked" not_logged "hotspot current-ssid"
teardown

# A hand-run start stopped during its scan (Ctrl-C), before it marked itself
# active: the hotspot's network file must not be left for networkd to find.
setup; hs_env
printf 'longenough\n' > "$PASS_FILE"
stub wpa_cli 'case "$*" in *scan*) exec /bin/sleep 5 ;; esac'
timeout 2 sh "$HERE/wifi-hotspot" start > "$T/out" 2>&1
check "start stopped during its scan: no hotspot network file left behind" test ! -e "$T/net/05-wifi-hotspot.network"
check "... and not marked active" test ! -e "$T/hs/active"
teardown

setup; hs_env
printf 'longenough\n' > "$PASS_FILE"; FW_RC=1 hotspot start
check "start, firewall fails: marked to be tried every minute" test -e "$T/hs/firewall-retry"
hotspot stop
check "stop: that mark goes with the hotspot" test ! -e "$T/hs/firewall-retry"
teardown

setup; hs_env
printf 'longenough\n' > "$PASS_FILE"; FIREWALL=$T/none hotspot start
check "start, firewall script missing: a failure, retried" test -e "$T/hs/firewall-retry"
check "... and says so" said "no firewall script"
teardown

setup; hs_env
printf 'Home Net\n' > "$HOME_LIST"
LINK_SSID='Home Net' hotspot is-home; rc=$?
check "is-home: on a listed network → 0" test "$rc" = 0
LINK_SSID='Cafe' hotspot is-home; rc=$?
check "is-home: on another network → 1" test "$rc" = 1
hotspot is-home; rc=$?
check "is-home: not on any network → 2 (cannot tell)" test "$rc" = 2
: > "$T/hs/active"; LINK_SSID='Cafe' hotspot is-home; rc=$?
check "is-home: the hotspot itself → 0" test "$rc" = 0
rm "$T/hs/active" "$HOME_LIST"; LINK_SSID='Cafe' hotspot is-home; rc=$?
check "is-home: no list yet → 2" test "$rc" = 2
printf 'caf\303\251\n' > "$HOME_LIST"; LINK_SSID='caf\xc3\xa9' hotspot is-home; rc=$?
check "is-home: a non-ASCII name (iw's \\xNN) matches the list's bytes" test "$rc" = 0
teardown

setup; hs_env
LINK_SSID='caf\xc3\xa9 \x5c' sh "$HERE/wifi-hotspot" current-ssid > "$T/name"
check "current-ssid: iw's escapes decoded to the real name" test "$(cat "$T/name")" = 'café \'
teardown

setup; hs_env
printf 'network={\n  ssid=P"Home Net"\n  scan_ssid=1\n}\n' > "$WPA_CONF"
printf 'aa\tbb\tcc\tdd\tCafe\n' > "$T/scanres"; SCAN_FILE=$T/scanres hotspot known-visible; rc=$?
check "known-visible: a hidden network saved, nothing else seen → 3 (it never shows its name)" test "$rc" = 3
printf 'aa\tbb\tcc\tdd\tHome Net\n' > "$T/scanres"; SCAN_FILE=$T/scanres hotspot known-visible; rc=$?
check "known-visible: ... and it is still 0 when it is seen" test "$rc" = 0
teardown

setup
echo 1 > "$T/run/fails"; KNOWN_RC=3 watchdog
check "only a hidden network saved could be in range: healed as usual (it may be there)" logged "systemctl restart netplan-wpa-wlan.service"
check "... no hotspot at the 2nd failure" not_logged "hotspot start"
check "... and the log says why, not 'could not scan'" said "only a saved hidden network could be in range"
teardown

setup
echo 3 > "$T/run/fails"; KNOWN_RC=3 watchdog
check "only a hidden network saved, 4th failure: the driver reload" logged "modprobe -r"
teardown

setup
echo 9 > "$T/run/fails"; echo "99999.00 1.00" > "$T/uptime"; KNOWN_RC=3 watchdog
check "only a hidden network saved, 10th failure, reboot allowed: the one reboot first" logged "systemctl reboot"
teardown

setup
echo 9 > "$T/run/fails"; KNOWN_RC=3 watchdog
check "only a hidden network saved, 10th failure, no reboot allowed: the hotspot" logged "hotspot start"
teardown

setup
: > "$T/hs/active"; STATIONS=0 KNOWN_RC=3 PING_RC=1 watchdog
check "hotspot recheck, only a hidden network could be in range: tried once" not_logged "hotspot start"
check "... and when" test -s "$T/hs/hidden-tried"
teardown

setup
: > "$T/hs/active"; date +%s > "$T/hs/hidden-tried"; STATIONS=0 KNOWN_RC=3 watchdog
check "hotspot recheck, hidden network tried under 10 min ago: hotspot back at once (no on and off)" logged "hotspot start"
teardown

setup
: > "$T/hs/active"; date +%s > "$T/hs/hidden-tried"; STATIONS=0 KNOWN_RC=3 PING_RC=0 watchdog
check "hotspot recheck, hidden network already rejoined since the stop: kept, no hotspot" not_logged "hotspot start"
teardown

setup; hs_env
: > "$T/hs/home-change"; hotspot join /etc/passwd
check "join refuses a file: the page's home change goes too" test ! -e "$T/hs/home-change"
: > "$T/hs/home-change"; hotspot join "$T/netplan/70-joined-gone.yaml"
check "join of a file that is gone: the page's home change goes too" test ! -e "$T/hs/home-change"
teardown

setup; hs_env; joined
printf 'Home\n' > "$HOME_LIST"; printf '+Cafe "5G"\n' > "$T/hs/home-change"
: > "$T/hs/active"; DEFAULT_GW=192.168.1.1 PING_RC=0 hotspot join "$J"
check "join works: the page's home change is applied" test "$(cat "$HOME_LIST")" = "$(printf 'Cafe "5G"\nHome')"
check "... and gone" test ! -e "$T/hs/home-change"
check "... the list readable by root only" test "$(stat -c %a "$HOME_LIST")" = 600
teardown

setup; hs_env; joined
printf 'Cafe "5G"\nHome\n' > "$HOME_LIST"; printf -- '-Cafe "5G"\n' > "$T/hs/home-change"
DEFAULT_GW=192.168.1.1 PING_RC=0 hotspot join "$J"
check "join works with the box unticked from ticked: taken off the list" test "$(cat "$HOME_LIST")" = "Home"
teardown

setup; hs_env; joined
printf '=\n' > "$T/hs/home-change"
DEFAULT_GW=192.168.1.1 PING_RC=0 hotspot join "$J"
check "join works with no list yet: an empty list is made, so the box counts from now on" test -f "$HOME_LIST" -a ! -s "$HOME_LIST"
teardown

setup; hs_env; joined
printf 'Home\n' > "$HOME_LIST"; printf -- '-Home\n' > "$T/hs/home-change"
JOIN_WAIT=10 hotspot join "$J"
check "join fails: the home list is untouched (nothing changed, as the page says)" test "$(cat "$HOME_LIST")" = "Home"
check "... and the change dropped" test ! -e "$T/hs/home-change"
teardown

setup; hs_env; joined
printf 'Home\n' > "$HOME_LIST"; printf -- '-Home\n' > "$T/hs/home-change"
( exec 9>"$T/hs/lock"; flock 9; LOCK_WAIT=1 hotspot join "$J" )
check "join never got the lock: the home list is untouched" test "$(cat "$HOME_LIST")" = "Home"
check "... and the change dropped" test ! -e "$T/hs/home-change"
teardown

# Killed by the watchdog's time limit while its firewall runs: the retry mark
# must already be there.
setup; hs_env
printf 'longenough\n' > "$PASS_FILE"
stub firewall 'echo "firewall started" >> "$LOG"; exec /bin/sleep 30'
timeout 3 sh "$HERE/wifi-hotspot" start > "$T/out" 2>&1
check "start killed during its firewall run: still marked to retry" test -e "$T/hs/firewall-retry"
teardown

setup; hs_env; joined
: > "$T/hs/active"; DEFAULT_GW=192.168.1.1 PING_RC=1 PING_INTERNET_RC=1 NEIGH_REACHABLE=1 hotspot join "$J"; rc=$?
check "join, router ignores ping, no internet, answers ARP: joined" test "$rc" = 0
teardown

setup; hs_env; joined
NETPLAN_RC=1 hotspot join "$J"
check "join, netplan refuses: the page blames the settings, not the password" grep -qF 'could not apply its settings' "$T/hs/join-error"
check "... never 'check the password'" not_in_file 'check the password' "$T/hs/join-error"
teardown

setup; hs_env
export NETPLAN_DIR=$T/netplan; J=$T/netplan/70-joined-abc.yaml
printf 'network:\n  wifis:\n    wlan:\n      access-points:\n        "caf\\u00e9":\n          password: "x"\n' > "$J"
printf 'longenough\n' > "$PASS_FILE"; JOIN_WAIT=5 hotspot join "$J"
check "join fails: a non-ASCII name shown as itself, not \\u00e9" grep -qF 'Could not join café:' "$T/hs/join-error"
teardown

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
