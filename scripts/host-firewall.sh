#!/usr/bin/env bash
# The host firewall: the home network and the tailnet get in, nothing else does.
#
# Two chains, and both are needed. INPUT covers what runs on the host itself
# (ssh, Samba, Caddy, the backup and pcswitch services). DOCKER-USER covers
# published container ports, which never pass through INPUT because Docker
# routes them through FORWARD. Doing only one is how "SSH is closed but every
# web UI is still open" happens.
#
# Only the uplinks are filtered: the cable to the router (WIRED_IF) and the
# Wi-Fi (WAN_IF), each on its own. Tailscale and the docker bridges (Glance
# reaches the host services at 172.28.10.1) are left alone, which is the same
# shape the Pi had with wlan0.
#
# Safe to run any number of times: each run flushes and refills its own chain
# and adds the jump only if it is missing. Installed as /usr/local/sbin/host-firewall
# (scripts/install-wifi-hotspot.sh), so root never runs the checkout's copy.
# Run by media-stack-firewall.service after docker starts and whenever docker
# restarts, by the hotspot and the watchdog, and by home-net-sync once the
# Wi-Fi has an address (at boot the unit's run often comes too early).
set -euo pipefail

# The uplinks, named rather than guessed: at boot neither may have a default
# route yet, and a rule on an interface name works before it is up. WAN_IF is
# the Wi-Fi (the unit names it in /etc/default/media-stack-firewall, callers
# pass it), WIRED_IF the cable to the router.
WAN_IF=${WAN_IF:-wlp132s0f0}
WIRED_IF=${WIRED_IF:-enp131s0}
UPLINKS=$WIRED_IF
[ "$WAN_IF" = "$WIRED_IF" ] || UPLINKS="$WIRED_IF $WAN_IF"

# The network one uplink is on, read from its own routes on every run, so a
# new router needs no edit here (a fixed 192.168.0.0/24 locked the LAN out
# when the network moved to 10.123.1.0/24). Never pinned from outside: a
# pinned subnet, re-applied at every Docker restart, would lock out the next
# network. The subnet whose address the default route uses, so a second
# address left on the radio (a hotspot's 10.42.0.1) cannot be taken for it;
# with no default route (the hotspot itself), its one subnet. Prints the
# subnet, "none" for an address with no subnet of its own (a /32 lease: only
# ssh and Tailscale), or nothing for no address; exits 3 for an address whose
# subnet route is not there yet (a new lease settling).
lan_of() {
  local dev=$1 src routes net
  src=$(ip -4 route show default dev "$dev" 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n 1 || true)
  routes=$(ip -4 route show dev "$dev" proto kernel scope link 2>/dev/null || true)
  if [ -z "$src" ]; then
    printf '%s\n' "$routes" | awk 'NF { print $1; exit }'
    return 0
  fi
  net=$(printf '%s\n' "$routes" | awk -v s="$src" '{for (i = 1; i < NF; i++) if ($i == "src" && $(i + 1) == s) { print $1; exit }}')
  if [ -n "$net" ]; then echo "$net"; return 0; fi
  ip -4 -o addr show dev "$dev" 2>/dev/null | grep -qF "inet $src/32 " && { echo none; return 0; }
  return 3
}

# Only a home network is let in. The cable always counts as home. On the Wi-Fi,
# a network on the setup page's list, or the hotspot itself: a café's Wi-Fi
# joined from the page gets ssh and Tailscale only. Asked of wifi-hotspot,
# which keeps that list; when it cannot tell (no list yet, no wifi-hotspot),
# the network counts as home, as before there was a list: locking the home
# network out is worse.
HOME_CHECK=${HOME_CHECK:-/usr/local/sbin/wifi-hotspot}
declare -A LAN HOME
any=no
# Checked before either chain is touched, so a miss leaves the rules in place.
for dev in $UPLINKS; do
  rc=0; net=$(lan_of "$dev") || rc=$?
  if [ "$rc" -eq 3 ]; then
    echo "$dev has an address with no subnet route yet; the rules stay as they are" >&2
    exit 1
  fi
  [ -n "$net" ] && any=yes
  [ "$net" = none ] && net=
  LAN[$dev]=$net
  HOME[$dev]=yes
  if [ "$dev" = "$WAN_IF" ] && [ -n "$net" ] && [ -x "$HOME_CHECK" ]; then
    # A time limit: it asks the radio (iw), which a wedged driver can hang.
    # Out of time (124) is "cannot tell", so home.
    rc=0; timeout 5 env IF="$WAN_IF" "$HOME_CHECK" is-home || rc=$?
    [ "$rc" -eq 1 ] && HOME[$dev]=no
  fi
done
[ "$any" = yes ] || { echo "neither uplink ($UPLINKS) has an IPv4 address yet; home-net-sync applies the firewall within a minute of one getting one" >&2; exit 1; }
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }

# One run at a time: the unit, the hotspot and home-net-sync can all run this,
# and two runs flushing and refilling the same chain side by side could leave
# it half-built.
exec 8>"${FIREWALL_LOCK:-/run/media-stack-firewall.lock}"
flock -w 20 8 || { echo "another firewall run holds the lock" >&2; exit 1; }

# $1 = iptables or ip6tables. One block per uplink, each ending in its own
# drop; anything on another interface matches none and goes back to INPUT.
host_in() {
  local ipt=$1 dev
  $ipt -N HOST-IN 2>/dev/null || true
  $ipt -F HOST-IN
  $ipt -A HOST-IN -i lo -j ACCEPT
  $ipt -A HOST-IN -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
  for dev in $UPLINKS; do
    # Tailscale's own direct connections, and ssh from anywhere as the way back in.
    $ipt -A HOST-IN -i "$dev" -p udp --dport 41641 -j ACCEPT
    $ipt -A HOST-IN -i "$dev" -p tcp --dport 22 -j ACCEPT
    if [ "$ipt" = iptables ]; then
      # DHCP requests to the mini's own hotspot (scripts/wifi-hotspot) come from
      # 0.0.0.0, before a phone has an address in the LAN. Nothing listens on 67
      # while the mini is a client, so this opens nothing at home.
      $ipt -A HOST-IN -i "$dev" -p udp --sport 68 --dport 67 -j ACCEPT
      $ipt -A HOST-IN -i "$dev" -p icmp -j ACCEPT
      if [ -n "${LAN[$dev]}" ] && [ "${HOME[$dev]}" = yes ]; then
        $ipt -A HOST-IN -i "$dev" -s "${LAN[$dev]}" -j ACCEPT
      fi
    else
      # Neighbour discovery and router adverts are ICMPv6; block them and IPv6
      # stops working. DHCPv6 answers come from the router's link-local address.
      $ipt -A HOST-IN -i "$dev" -p ipv6-icmp -j ACCEPT
      $ipt -A HOST-IN -i "$dev" -s fe80::/10 -p udp --dport 546 -j ACCEPT
    fi
    $ipt -A HOST-IN -i "$dev" -j DROP
  done
  # Appended, so tailscale's ts-input (which it keeps first) still runs first.
  $ipt -C INPUT -j HOST-IN 2>/dev/null || $ipt -A INPUT -j HOST-IN
}

# Docker creates DOCKER-USER and jumps to it first in FORWARD; its contents are
# ours. NEW connections only: replies to what containers opened still pass.
docker_user() {
  local ipt=$1 dev
  $ipt -L DOCKER-USER -n >/dev/null 2>&1 || return 0
  $ipt -F DOCKER-USER
  for dev in $UPLINKS; do
    if [ "$ipt" = iptables ] && [ -n "${LAN[$dev]}" ] && [ "${HOME[$dev]}" = yes ]; then
      $ipt -A DOCKER-USER -i "$dev" -s "${LAN[$dev]}" -j RETURN
    fi
    $ipt -A DOCKER-USER -i "$dev" -m conntrack --ctstate NEW -j DROP
  done
  $ipt -A DOCKER-USER -j RETURN
}

for ipt in iptables ip6tables; do
  host_in "$ipt"
  docker_user "$ipt"
done
for dev in $UPLINKS; do
  if [ -z "${LAN[$dev]}" ]; then
    echo "firewall applied on $dev (no subnet of its own: ssh and Tailscale only)"
  elif [ "${HOME[$dev]}" = yes ]; then
    echo "firewall applied on $dev (LAN ${LAN[$dev]})"
  else
    echo "firewall applied on $dev (${LAN[$dev]} is not a home network: ssh and Tailscale only)"
  fi
done
