#!/bin/bash
# Install the Wi-Fi watchdog and the hotspot it falls back to.
#
# Run once, and again after any change to these files:
#
#   sudo /home/aborii/media-stack/scripts/install-wifi-hotspot.sh
#
# Copies the scripts out of the repo into root-owned places, so a later edit
# in the checkout cannot change what root runs until this is run again. Asks
# for the hotspot's password the first time; it is kept in
# /etc/wifi-hotspot/password, readable by root only. Changes nothing on the
# radio: the hotspot only starts when the watchdog finds no saved network.
set -euo pipefail

REPO=${REPO:-/home/aborii/media-stack}
UNITS=${UNITS:-/etc/systemd/system}
PASS_FILE=/etc/wifi-hotspot/password

[ "$(id -u)" -eq 0 ] || { echo "run with sudo" >&2; exit 1; }

note() { printf '  %s\n' "$*"; }

echo "== scripts =="
# The firewall first: everything below that runs it runs this copy.
install -m 755 "$REPO/scripts/host-firewall.sh" /usr/local/sbin/host-firewall
install -m 755 "$REPO/scripts/wifi-hotspot" /usr/local/sbin/wifi-hotspot
install -d -m 755 /usr/local/lib/wifi-hotspot
install -m 644 "$REPO/scripts/wifi_hotspot_page.py" /usr/local/lib/wifi-hotspot/page.py
install -d -m 755 /usr/local/lib/home-net-sync
install -m 644 "$REPO/scripts/home_net_sync.py" /usr/local/lib/home-net-sync/home_net_sync.py
note "installed into /usr/local/sbin and /usr/local/lib (the watchdog comes last)"

echo
echo "== units =="
for unit in wifi-watchdog.service wifi-watchdog.timer wifi-hotspot-ap.service wifi-hotspot-page.service \
            home-net-sync.service home-net-sync.timer media-stack-firewall.service; do
  install -m 644 "$REPO/systemd/$unit" "$UNITS/$unit"
done
systemctl daemon-reload

echo
echo "== settings =="
# The page links each service by its name under the home domain.
domain=$(sed -n 's/^HOME_DOMAIN=//p' "$REPO/docker-compose.env" 2>/dev/null | tail -n 1 || true)
printf 'HOME_DOMAIN=%s\n' "$domain" > /etc/default/wifi-hotspot
note "home domain for the page: ${domain:-(none found, links by address only)}"

[ -e /etc/default/media-stack-firewall ] || echo WAN_IF=wlp132s0f0 > /etc/default/media-stack-firewall

install -d -m 700 /etc/wifi-hotspot
# The networks whose devices may reach the mini's apps and Samba: the one it
# is on now, the first time. Others are ticked as home on the setup page.
HOME_LIST=/etc/wifi-hotspot/home-networks
if [ -e "$HOME_LIST" ]; then
  note "home networks already listed in $HOME_LIST"
elif name=$(/usr/local/sbin/wifi-hotspot current-ssid); then
  (umask 077; printf '%s\n' "$name" > "$HOME_LIST")
  note "home network: $name (more are ticked as home on the setup page)"
else
  note "not on a Wi-Fi now: no home list yet, so every network counts as home until one is ticked"
fi
if [ -s "$PASS_FILE" ]; then
  note "hotspot password already set (delete $PASS_FILE to set a new one)"
else
  while :; do
    # IFS= keeps spaces at either end: they are part of the password.
    IFS= read -rsp "  Password for the aboriis-mini hotspot (8 to 63 characters): " p1; echo
    IFS= read -rsp "  Again: " p2; echo
    if [ "$p1" != "$p2" ]; then note "they differ, try again"; continue; fi
    if [ "${#p1}" -lt 8 ] || [ "${#p1}" -gt 63 ]; then note "8 to 63 characters, try again"; continue; fi
    break
  done
  (umask 077; printf '%s\n' "$p1" > "$PASS_FILE")
  unset p1 p2
  note "saved to $PASS_FILE"
fi

echo
echo "== watchdog =="
# Last, once the password is in: the firewall needs the DHCP rule for phones
# on the hotspot, and the watchdog must not reach a hotspot it cannot start.
# The firewall script itself with a time limit, not its unit, which waits for
# Docker (and Docker for the storage disk). Its unit now runs the installed
# copy too.
systemctl enable --quiet media-stack-firewall.service
if timeout 30 env WAN_IF=wlp132s0f0 /usr/local/sbin/host-firewall >/dev/null 2>&1; then
  note "firewall re-applied (DHCP for the hotspot)"
else
  note "firewall not re-applied now; home-net-sync applies it within a minute"
fi
install -m 755 "$REPO/scripts/wifi-watchdog" /usr/local/sbin/wifi-watchdog
systemctl enable --now wifi-watchdog.timer
note "watchdog installed and its timer enabled; the hotspot units are started by it only"

echo
echo "== network follower =="
# Moves Tailscale's route, the tunnel's route, the DNS and the firewall to
# whatever network the mini is on, within a minute of a change; and warns on
# Telegram when the storage disk is missing.
systemctl enable --now home-net-sync.timer
note "home-net-sync enabled; it runs every minute (journalctl -u home-net-sync)"

echo
echo "== state =="
systemctl list-timers wifi-watchdog.timer home-net-sync.timer --no-pager | head -3
