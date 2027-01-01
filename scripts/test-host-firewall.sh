#!/usr/bin/env bash
# Tests for host-firewall.sh, with iptables, ip and the home check replaced by
# stubs that log what they were asked. Touches nothing on the host: safe to
# run as aborii anywhere.
#
#   scripts/test-host-firewall.sh
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
PASS=0
FAIL=0

HOME_ROUTES='192.168.71.0/24 proto kernel scope link src 192.168.71.182 metric 600\n'
HOME_DEFAULT='default via 192.168.71.1 proto dhcp src 192.168.71.182 metric 600'

setup() {
  T=$(mktemp -d "${TMPDIR:-/var/tmp}/host-firewall-test-XXXXXX")
  mkdir -p "$T/bin"
  : > "$T/log"
  export LOG=$T/log T
  stub() { printf '#!/bin/sh\n%s\n' "$2" > "$T/bin/$1"; chmod +x "$T/bin/$1"; }
  # Docker's DOCKER-USER chain is there (Docker runs); the INPUT jump is not yet.
  stub iptables  'echo "iptables $*" >> "$LOG"; case "$*" in *" -C "*) exit 1 ;; esac; exit 0'
  stub ip6tables 'echo "ip6tables $*" >> "$LOG"; case "$*" in *" -C "*) exit 1 ;; esac; exit 0'
  stub id 'echo 0'
  # The Wi-Fi (wlan): DEFAULT, the default route line; ROUTES, the kernel
  # routes; ADDRS, its addresses (ip -4 -o addr); \n-separated. The cable
  # (eth): the same as EDEFAULT, EROUTES, EADDRS, empty (unplugged) unless set.
  stub ip 'case "$*" in *"dev eth"*) DEFAULT=${EDEFAULT:-}; ROUTES=${EROUTES:-}; ADDRS=${EADDRS:-} ;; esac
case "$*" in
  *"route show default"*) [ -n "${DEFAULT:-}" ] && printf "%s\n" "$DEFAULT" ;;
  *"proto kernel"*) printf "%b" "${ROUTES:-}" ;;
  *"addr show"*) printf "%b" "${ADDRS:-}" ;;
esac
exit 0'
  # wifi-hotspot is-home: HOME_RC 0 home, 1 another network, 2 cannot tell.
  stub homecheck 'echo "is-home $* IF=$IF" >> "$LOG"; exit ${HOME_RC:-0}'
  export PATH="$T/bin:$PATH" HOME_CHECK=$T/bin/homecheck FIREWALL_LOCK=$T/fw.lock WAN_IF=wlan WIRED_IF=eth
  export DEFAULT=$HOME_DEFAULT ROUTES=$HOME_ROUTES
  unset HOME_RC LAN_CIDR EDEFAULT EROUTES EADDRS
}

teardown() { rm -rf "$T"; }

check() {
  local name=$1; shift
  if "$@"; then PASS=$((PASS + 1)); echo "ok    $name"
  else FAIL=$((FAIL + 1)); echo "FAIL  $name"; echo "----- log:"; cat "$T/log"; echo "----- output:"; cat "$T/out"; echo "-----"
  fi
}

logged() { grep -qF -- "$1" "$T/log"; }
not_logged() { ! grep -qF -- "$1" "$T/log"; }
said() { grep -qF -- "$1" "$T/out"; }
before() { # $1 comes before $2 in the log
  a=$(grep -nF -- "$1" "$T/log" | head -1 | cut -d: -f1); b=$(grep -nF -- "$2" "$T/log" | head -1 | cut -d: -f1)
  [ -n "$a" ] && [ -n "$b" ] && [ "$a" -lt "$b" ]
}

fw() { bash "$HERE/host-firewall.sh" > "$T/out" 2>&1; echo $? > "$T/rc"; }

setup; fw
check "home network: let in" logged "iptables -A HOST-IN -i wlan -s 192.168.71.0/24 -j ACCEPT"
check "home network: its devices reach published container ports" logged "iptables -A DOCKER-USER -i wlan -s 192.168.71.0/24 -j RETURN"
check "home network: the home check is asked about the uplink" logged "is-home is-home IF=wlan"
check "home network: ssh before the drop" before "iptables -A HOST-IN -i wlan -p tcp --dport 22 -j ACCEPT" "iptables -A HOST-IN -i wlan -j DROP"
check "cable unplugged: still filtered, ready for when it comes" logged "iptables -A HOST-IN -i eth -j DROP"
check "cable unplugged: no LAN let in on it" not_logged "iptables -A HOST-IN -i eth -s "
check "nothing else (Tailscale, Docker's bridges) is dropped" not_logged "iptables -A HOST-IN -j DROP"
teardown

setup; HOME_RC=1 fw
check "another network (a café): not let in" not_logged "-s 192.168.71.0/24 -j ACCEPT"
check "another network: no container ports" not_logged "DOCKER-USER -i wlan -s 192.168.71.0/24 -j RETURN"
check "another network: ssh still gets in" logged "iptables -A HOST-IN -i wlan -p tcp --dport 22 -j ACCEPT"
check "another network: Tailscale still gets in" logged "iptables -A HOST-IN -i wlan -p udp --dport 41641 -j ACCEPT"
check "another network: applied" test "$(cat "$T/rc")" = 0
check "another network: says why" said "not a home network"
teardown

setup; HOME_RC=2 fw
check "cannot tell (no list yet): counted as home, as before" logged "-s 192.168.71.0/24 -j ACCEPT"
teardown

setup; rm "$T/bin/homecheck"; fw
check "no wifi-hotspot to ask: counted as home" logged "-s 192.168.71.0/24 -j ACCEPT"
teardown

# A hotspot address left on the radio beside the home one, listed first: the
# subnet the default route uses wins.
setup
ROUTES='10.42.0.0/24 proto kernel scope link src 10.42.0.1\n192.168.71.0/24 proto kernel scope link src 192.168.71.182 metric 600\n' fw
check "two addresses: the one the default route uses is the LAN" logged "-s 192.168.71.0/24 -j ACCEPT"
check "two addresses: the leftover hotspot range is not" not_logged "-s 10.42.0.0/24 -j ACCEPT"
teardown

setup; LAN_CIDR=10.99.0.0/24 fw
check "a pinned LAN_CIDR is ignored: the radio's own subnet" logged "-s 192.168.71.0/24 -j ACCEPT"
check "... never the pinned one" not_logged "10.99.0.0/24"
teardown

setup; DEFAULT= ROUTES= fw
check "no address yet (boot): refuses, rules left as they are" test "$(cat "$T/rc")" -ne 0
check "no address yet: touches no chain" not_logged "iptables"
check "no address yet: says home-net-sync applies it, not 'set LAN_CIDR'" said "home-net-sync applies the firewall"
teardown

setup; DEFAULT='default via 100.64.0.1 proto dhcp src 100.64.3.9 metric 600' ROUTES= \
  ADDRS='3: wlan    inet 100.64.3.9/32 scope global dynamic wlan\n' fw
check "a /32 lease (no subnet of its own): applied" test "$(cat "$T/rc")" = 0
check "a /32 lease: nothing let in but ssh and Tailscale" not_logged "iptables -A HOST-IN -i wlan -s "
check "a /32 lease: no container ports either" not_logged "DOCKER-USER -i wlan -s "
check "a /32 lease: still ends in a drop" logged "iptables -A HOST-IN -i wlan -j DROP"
teardown

# The default route's address with no subnet route yet, and not a /32 (a new
# lease settling beside the old one): the rules stay, never "no LAN".
setup; DEFAULT='default via 192.168.71.1 proto dhcp src 192.168.71.200 metric 600' \
  ADDRS='3: wlan    inet 192.168.71.182/24 scope global wlan\n3: wlan    inet 192.168.71.200/24 scope global secondary wlan\n' fw
check "default route's address without its route yet: refuses, rules left as they are" test "$(cat "$T/rc")" -ne 0
check "... touches no chain" not_logged "iptables"
teardown

# A wedged driver can hang the home check (it asks iw): out of time is
# "cannot tell", so home, and the run finishes.
setup
stub homecheck 'exec /bin/sleep 30'
t0=$(date +%s); fw; took=$(( $(date +%s) - t0 ))
check "home check hangs: the run still finishes, within its limit" test "$took" -lt 10
check "home check hangs: counted as home" logged "-s 192.168.71.0/24 -j ACCEPT"
teardown

# The hotspot itself: no default route, the radio's one subnet.
setup; DEFAULT= ROUTES='10.42.0.0/24 proto kernel scope link src 10.42.0.1\n' fw
check "hotspot: its subnet let in" logged "iptables -A HOST-IN -i wlan -s 10.42.0.0/24 -j ACCEPT"
check "hotspot: DHCP to it let in before the drop" before "iptables -A HOST-IN -i wlan -p udp --sport 68 --dport 67 -j ACCEPT" "iptables -A HOST-IN -i wlan -j DROP"
teardown

# ------------------------------------------------------- the cable to the router

CABLE_DEFAULT='default via 192.168.71.1 proto dhcp src 192.168.71.50 metric 100'
CABLE_ROUTES='192.168.71.0/24 proto kernel scope link src 192.168.71.50 metric 100\n'

# The cable working, the Wi-Fi off (no address): the usual state now.
setup; DEFAULT= ROUTES= EDEFAULT=$CABLE_DEFAULT EROUTES=$CABLE_ROUTES fw
check "cable, Wi-Fi off: applied" test "$(cat "$T/rc")" = 0
check "cable, Wi-Fi off: the home network let in on the cable" logged "iptables -A HOST-IN -i eth -s 192.168.71.0/24 -j ACCEPT"
check "cable, Wi-Fi off: its devices reach published container ports" logged "iptables -A DOCKER-USER -i eth -s 192.168.71.0/24 -j RETURN"
check "cable: filtered, not left open as the old PC cable was" logged "iptables -A HOST-IN -i eth -j DROP"
check "cable: new connections to containers from elsewhere dropped" logged "iptables -A DOCKER-USER -i eth -m conntrack --ctstate NEW -j DROP"
check "cable: ssh and Tailscale in on it" logged "iptables -A HOST-IN -i eth -p tcp --dport 22 -j ACCEPT"
check "cable, Wi-Fi off: the Wi-Fi still filtered" logged "iptables -A HOST-IN -i wlan -j DROP"
check "cable, Wi-Fi off: the home check is not asked (nothing on the Wi-Fi)" not_logged "is-home"
teardown

setup; HOME_RC=1 DEFAULT= ROUTES= EDEFAULT=$CABLE_DEFAULT EROUTES=$CABLE_ROUTES fw
check "the cable always counts as home (the home list is for Wi-Fi)" logged "iptables -A HOST-IN -i eth -s 192.168.71.0/24 -j ACCEPT"
teardown

# Both up at once (the minute before the watchdog turns the Wi-Fi off): each
# port lets in its own subnet.
setup; EDEFAULT=$CABLE_DEFAULT EROUTES=$CABLE_ROUTES fw
check "cable and Wi-Fi both up: each lets in its own network" \
  sh -c 'grep -qF "HOST-IN -i eth -s 192.168.71.0/24 -j ACCEPT" "$1" && grep -qF "HOST-IN -i wlan -s 192.168.71.0/24 -j ACCEPT" "$1"' _ "$T/log"
teardown

setup; HOME_RC=1 EDEFAULT=$CABLE_DEFAULT EROUTES=$CABLE_ROUTES fw
check "cable plus a café Wi-Fi: the Wi-Fi's network not let in on the Wi-Fi" not_logged "iptables -A HOST-IN -i wlan -s "
check "... the cable's still is" logged "HOST-IN -i eth -s 192.168.71.0/24 -j ACCEPT"
teardown

# The cable's lease settling (an address with no subnet route yet): the rules stay.
setup; EDEFAULT='default via 192.168.71.1 proto dhcp src 192.168.71.51 metric 100' EROUTES= \
  EADDRS='2: eth    inet 192.168.71.51/24 scope global dynamic eth\n' fw
check "cable's lease settling: refuses, rules left as they are" test "$(cat "$T/rc")" -ne 0
check "... touches no chain" not_logged "iptables"
teardown

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
