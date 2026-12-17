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
install -m 755 "$REPO/scripts/wifi-hotspot" /usr/local/sbin/wifi-hotspot
install -d -m 755 /usr/local/lib/wifi-hotspot
install -m 644 "$REPO/scripts/wifi_hotspot_page.py" /usr/local/lib/wifi-hotspot/page.py
note "installed into /usr/local/sbin and /usr/local/lib/wifi-hotspot (the watchdog comes last)"

echo
echo "== units =="
for unit in wifi-watchdog.service wifi-watchdog.timer wifi-hotspot-ap.service wifi-hotspot-page.service; do
  install -m 644 "$REPO/systemd/$unit" "$UNITS/$unit"
done
systemctl daemon-reload

echo
echo "== settings =="
# The page links each service by its name under the home domain.
domain=$(sed -n 's/^HOME_DOMAIN=//p' "$REPO/docker-compose.env" 2>/dev/null | tail -n 1 || true)
printf 'HOME_DOMAIN=%s\n' "$domain" > /etc/default/wifi-hotspot
note "home domain for the page: ${domain:-(none found, links by address only)}"

install -d -m 700 /etc/wifi-hotspot
if [ -s "$PASS_FILE" ]; then
  note "hotspot password already set (delete $PASS_FILE to set a new one)"
else
  while :; do
    read -rsp "  Password for the aboriis-mini hotspot (8 to 63 characters): " p1; echo
    read -rsp "  Again: " p2; echo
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
if systemctl -q is-enabled media-stack-firewall.service 2>/dev/null; then
  systemctl restart media-stack-firewall.service
  note "firewall re-applied (DHCP for the hotspot)"
fi
install -m 755 "$REPO/scripts/wifi-watchdog" /usr/local/sbin/wifi-watchdog
systemctl enable --now wifi-watchdog.timer
note "watchdog installed and its timer enabled; the hotspot units are started by it only"

echo
echo "== by hand, once, in AdGuard (Filters -> Custom filtering rules) =="
note "So the home names lead to the mini for phones on the hotspot only:"
note "||${domain:-home.almofleh.dev}^\$dnsrewrite=NOERROR;A;10.42.0.1,client=10.42.0.0/24"

echo
echo "== state =="
systemctl list-timers wifi-watchdog.timer --no-pager | head -2
