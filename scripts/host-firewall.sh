#!/usr/bin/env bash
# The host firewall: the home network and the tailnet get in, nothing else does.
#
# Two chains, and both are needed. INPUT covers what runs on the host itself
# (ssh, Samba, Caddy, the backup and pcswitch services). DOCKER-USER covers
# published container ports, which never pass through INPUT because Docker
# routes them through FORWARD. Doing only one is how "SSH is closed but every
# web UI is still open" happens.
#
# Only the uplink is filtered. Tailscale, the docker bridges (Glance reaches the
# host services at 172.28.10.1) and a direct cable are left alone, which is the
# same shape the Pi had with wlan0.
#
# Safe to run any number of times: each run flushes and refills its own chain
# and adds the jump only if it is missing. Installed as /usr/local/sbin/host-firewall
# (scripts/install-wifi-hotspot.sh), so root never runs the checkout's copy.
# Run by media-stack-firewall.service after docker starts and whenever docker
# restarts, by the hotspot and the watchdog, and by home-net-sync once the
# Wi-Fi has an address (at boot the unit's run often comes too early).
set -euo pipefail

# The uplink, named rather than guessed: at boot the Wi-Fi may not have a
# default route yet, and a rule on an interface name works before it is up.
WAN_IF=${WAN_IF:-$(ip route show default | awk '{print $5; exit}')}
[ -n "$WAN_IF" ] || { echo "no WAN_IF and no default route - set WAN_IF" >&2; exit 1; }
# The network the uplink is on, read from its own routes on every run, so a
# new router needs no edit here (a fixed 192.168.0.0/24 locked the LAN out
# when the network moved to 10.123.1.0/24). Never pinned from outside: a
# pinned subnet, re-applied at every Docker restart, would lock out the next
# network. The subnet whose address the default route uses, so a second
# address left on the radio (a hotspot's 10.42.0.1) cannot be taken for it;
# with no default route (the hotspot itself), the radio's one subnet.
# Checked before either chain is touched, so a miss leaves the rules in place.
src=$(ip -4 route show default dev "$WAN_IF" 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n 1 || true)
routes=$(ip -4 route show dev "$WAN_IF" proto kernel scope link 2>/dev/null || true)
if [ -n "$src" ]; then
  LAN_CIDR=$(printf '%s\n' "$routes" | awk -v s="$src" '{for (i = 1; i < NF; i++) if ($i == "src" && $(i + 1) == s) { print $1; exit }}')
  # No subnet route for that address: a /32 lease has none and is applied
  # below with no LAN; anything else is a route not there yet (a new lease
  # settling), so the rules stay as they are until the next run.
  if [ -z "$LAN_CIDR" ] && ! ip -4 -o addr show dev "$WAN_IF" 2>/dev/null | grep -qF "inet $src/32 "; then
    echo "the Wi-Fi ($WAN_IF) address $src has no subnet route yet; the rules stay as they are" >&2
    exit 1
  fi
else
  LAN_CIDR=$(printf '%s\n' "$routes" | awk 'NF { print $1; exit }')
  [ -n "$LAN_CIDR" ] || { echo "the Wi-Fi ($WAN_IF) has no IPv4 address yet; home-net-sync applies the firewall within a minute of it getting one" >&2; exit 1; }
fi
# A default route with no subnet of its own (a /32 lease): there is no home
# network to let in, only ssh and Tailscale below.
# Only a home network (on the setup page's list, or the hotspot itself) is let
# in: a café's Wi-Fi joined from the page gets ssh and Tailscale only. Asked
# of wifi-hotspot, which keeps that list; when it cannot tell (no list yet,
# no wifi-hotspot), the network counts as home, as before there was a list:
# locking the home network out is worse.
HOME_CHECK=${HOME_CHECK:-/usr/local/sbin/wifi-hotspot}
home=yes
if [ -n "$LAN_CIDR" ] && [ -x "$HOME_CHECK" ]; then
  # A time limit: it asks the radio (iw), which a wedged driver can hang.
  # Out of time (124) is "cannot tell", so home.
  rc=0; timeout 5 env IF="$WAN_IF" "$HOME_CHECK" is-home || rc=$?
  [ "$rc" -eq 1 ] && home=no
fi
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }

# One run at a time: the unit, the hotspot and home-net-sync can all run this,
# and two runs flushing and refilling the same chain side by side could leave
# it half-built.
exec 8>"${FIREWALL_LOCK:-/run/media-stack-firewall.lock}"
flock -w 20 8 || { echo "another firewall run holds the lock" >&2; exit 1; }

# $1 = iptables or ip6tables
host_in() {
  local ipt=$1
  $ipt -N HOST-IN 2>/dev/null || true
  $ipt -F HOST-IN
  $ipt -A HOST-IN -i lo -j ACCEPT
  $ipt -A HOST-IN -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
  $ipt -A HOST-IN ! -i "$WAN_IF" -j RETURN
  # Tailscale's own direct connections, and ssh from anywhere as the way back in.
  $ipt -A HOST-IN -p udp --dport 41641 -j ACCEPT
  $ipt -A HOST-IN -p tcp --dport 22 -j ACCEPT
  if [ "$ipt" = iptables ]; then
    # DHCP requests to the mini's own hotspot (scripts/wifi-hotspot) come from
    # 0.0.0.0, before a phone has an address in LAN_CIDR. Nothing listens on 67
    # while the mini is a client, so this opens nothing at home.
    $ipt -A HOST-IN -p udp --sport 68 --dport 67 -j ACCEPT
    $ipt -A HOST-IN -p icmp -j ACCEPT
    if [ -n "$LAN_CIDR" ] && [ "$home" = yes ]; then
      $ipt -A HOST-IN -s "$LAN_CIDR" -j ACCEPT
    fi
  else
    # Neighbour discovery and router adverts are ICMPv6; block them and IPv6
    # stops working. DHCPv6 answers come from the router's link-local address.
    $ipt -A HOST-IN -p ipv6-icmp -j ACCEPT
    $ipt -A HOST-IN -s fe80::/10 -p udp --dport 546 -j ACCEPT
  fi
  $ipt -A HOST-IN -j DROP
  # Appended, so tailscale's ts-input (which it keeps first) still runs first.
  $ipt -C INPUT -j HOST-IN 2>/dev/null || $ipt -A INPUT -j HOST-IN
}

# Docker creates DOCKER-USER and jumps to it first in FORWARD; its contents are
# ours. NEW connections only: replies to what containers opened still pass.
docker_user() {
  local ipt=$1
  $ipt -L DOCKER-USER -n >/dev/null 2>&1 || return 0
  $ipt -F DOCKER-USER
  if [ "$ipt" = iptables ] && [ -n "$LAN_CIDR" ] && [ "$home" = yes ]; then
    $ipt -A DOCKER-USER -i "$WAN_IF" -s "$LAN_CIDR" -j RETURN
  fi
  $ipt -A DOCKER-USER -i "$WAN_IF" -m conntrack --ctstate NEW -j DROP
  $ipt -A DOCKER-USER -j RETURN
}

for ipt in iptables ip6tables; do
  host_in "$ipt"
  docker_user "$ipt"
done
if [ -z "$LAN_CIDR" ]; then
  echo "firewall applied on $WAN_IF (no subnet of its own: ssh and Tailscale only)"
elif [ "$home" = yes ]; then
  echo "firewall applied on $WAN_IF (LAN $LAN_CIDR)"
else
  echo "firewall applied on $WAN_IF ($LAN_CIDR is not a home network: ssh and Tailscale only)"
fi
