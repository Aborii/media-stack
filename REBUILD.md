# Rebuilding this on a new Pi

The compose files and scripts get you most of the way. This covers the rest —
the settings that live inside an application's own database or config directory,
which no file in this repo can carry, and which are invisible until something
quietly does not work.

**Read the order.** Several steps only work if an earlier one is already done.

---

## Phase 1 — the host

Use [Aborii/pi5-nas-setup](https://github.com/Aborii/pi5-nas-setup). Its
`TROUBLESHOOTING.md` is the important file; the script is short.

```bash
sudo bash pi5-setup.sh --country US --device /dev/sda1
sudo reboot
```

It handles the Wi-Fi ccode-map overlay (without it a Pi 5 cannot see 5 GHz
channels 149-165 and no country setting helps), the memory cgroup, mounting the
data disk by UUID, Docker, and Samba.

**The one that is easy to miss:** `data-root` in `daemon.json` is not enough.
Since Docker 28 the image layers live in **containerd's** store, which has its
own `root` that `daemon.json` does not govern. Miss it and `docker info` reports
the data disk while tens of gigabytes of layers fill the SD card — and `du` will
not show them unless you are root, so the space just looks unaccounted for. The
setup script now does both; on an older copy, check `/etc/containerd/config.toml`
has a `root` line.

Then the network access and Samba hardening scripts from the same repo:

```bash
sudo scripts/lan-access.sh      # LAN reaches the Pi without tailscale
sudo scripts/samba-harden.sh    # SMB3, mandatory signing, required encryption
```

`lan-access.sh` touches **two** chains and that is the whole point. `INPUT`
covers host services; `DOCKER-USER` covers published container ports, which
never traverse `INPUT` because Docker routes them through `FORWARD`. Doing one
and not the other is why "SSH works but every web UI times out".

**On the mini (Ubuntu Server)** the same rules come from this repo instead:
`scripts/host-firewall.sh`, installed by `scripts/install-wifi-hotspot.sh` as
`/usr/local/sbin/host-firewall` (root-owned, so a branch or a half-saved edit
in the checkout never runs as root). `systemd/media-stack-firewall.service`
runs it after every docker restart, and the hotspot, the watchdog and
`home-net-sync` run it too. It filters both uplinks, each on its own: the
cable to the router (`enp131s0`) and the Wi-Fi (named in
`/etc/default/media-stack-firewall`). Each port's subnet is read from its own
routes on every run (never pinned). At boot the unit's run often comes before
either has an address and fails, leaving no rules (nothing blocked);
`home-net-sync` applies them within a minute of an address coming. Only a
**home network** is let in. The cable always counts as home. On the Wi-Fi, a
network ticked as home on the hotspot page counts (the network the mini was on
at install is listed first, in `/etc/wifi-hotspot/home-networks`). Any other
Wi-Fi network, a café's, gets ssh and Tailscale only.

**The cable to the router.** `enp131s0` takes its address from the router
(DHCP, route metric 100, below the Wi-Fi's 600), so while it is plugged in
everything goes over it. The watchdog switches the Wi-Fi off once the cable has
worked for two checks in a row, and back on at the first check it fails
(unplugged, or its router not answering), so the hotspot can only start when
the cable does not work. A cable still plugged in but carrying nothing keeps
its lease and routes for up to a day, below the Wi-Fi's metric, so everything
would still go down it: the watchdog then bounces its link (down and up, at
most every 10 minutes), networkd drops those routes, and the Wi-Fi carries the
traffic until the cable gets a lease again. `home-net-sync` and home-dns both
follow the default route, so the home names point at the cable's address
while it has one, then at the Wi-Fi's. Moving from one to the other takes up to
about two minutes (the watchdog's next check, then the Wi-Fi joining), during
which the mini is not reachable on the home network.

`libnss-mdns` is worth installing on Ubuntu Server too, so `ssh pcswitch.local`
and friends work from the host. `pcswitch` itself does not need it: it asks
mDNS on its own.

Tailscale last — see `TAILSCALE.md` in that repo. Two things cannot be set from
the Pi: **approve the subnet route** and **disable key expiry**, both in the
admin console. Key expiry is 180 days, and when it fires the Pi silently leaves
the tailnet.

---

### Wi-Fi — the UGREEN AX900 adapter carries the link

The onboard radio is no longer the uplink. A **UGREEN AX900** USB adapter is,
and it is worth about seven times the throughput: **16.6 MB/s against 2.27
MB/s**, measured on the same box minutes apart, on a *weaker* signal (-59 dBm
against -54).

**It is not the chipset the marketing implies.** It enumerates as an **AICSemi
AIC8800D80**, and nothing in the kernel binds it:

```bash
lsusb
# as plugged in:  a69c:5724 aicsemi "Aic MSC"   <- a 3.9 MB read-only vfat disk
# after eject:    368b:8d88 AICSemi AIC 8800D80 <- the actual radio
```

The advertised "built-in Linux driver" is a **file on that fake disk**. The
adapter only becomes a radio once something ejects it, which is what the udev
rule below does. Do not infer the chipset from the product name — `lsusb` after
plugging in is the only answer that counts, and mass-storage is the normal first
state.

Build from [ronnyf/AIC8800-Linux-Driver](https://github.com/ronnyf/AIC8800-Linux-Driver).
It compiles clean on 6.18 aarch64 with gcc 14, no patching:

```bash
sudo apt install -y dkms build-essential linux-headers-rpi-2712 eject usb-modeswitch
git clone --depth 1 https://github.com/ronnyf/AIC8800-Linux-Driver.git
cd AIC8800-Linux-Driver/drivers/aic8800 && make -j4

sudo cp -r ../../fw/aic8800D80 /lib/firmware/
sudo cp ../../tools/aic.rules /etc/udev/rules.d/     # the eject rule; a69c:5724 is listed by name
sudo udevadm control --reload && sudo udevadm trigger
```

Three things are needed and they live in three places — firmware in
`/lib/firmware/aic8800D80`, the udev rule in `/etc/udev/rules.d`, and the two
modules. **Only the modules are kernel-bound, so only they need DKMS**, but they
do need it: the onboard radio is deliberately down (below), so a kernel update
that drops this driver leaves the Pi with no Wi-Fi at all.

```bash
# the version is PACKAGE_VERSION in the driver's own dkms.conf - read it rather
# than hardcoding, or a newer upstream registers a version these paths do not use
VER=$(awk -F'"' '/^PACKAGE_VERSION=/{print $2}' ../../dkms.conf)
sudo install -dm755 "/usr/src/aic8800-fdrv-dkms-$VER"
sudo cp -r aic_load_fw aic8800_fdrv Makefile Kconfig "/usr/src/aic8800-fdrv-dkms-$VER/"
sudo cp ../../dkms.conf "/usr/src/aic8800-fdrv-dkms-$VER/"
sudo dkms add     -m aic8800-fdrv-dkms -v "$VER"
sudo dkms build   -m aic8800-fdrv-dkms -v "$VER" -k "$(uname -r)"
sudo dkms install -m aic8800-fdrv-dkms -v "$VER" -k "$(uname -r)" --force
```

Cold boot to working radio takes about **five seconds** and needs no help:
`Aic MSC` at 1.1s, ejected at 2.1s, `AIC Wlan` at 4.2s, `AIC 8800D80` at 5.2s.
`AICWFDBG(LOGERROR) Number of interfaces: 1 not supported` and the two
`invalid cmd:` lines appear on every load and are harmless.

### Wi-Fi — one radio up, one deliberately down

`wlan1` (the AX900) is the only Wi-Fi link. `wlan0` is **disconnected on
purpose**, and the fallback is the direct Ethernet cable to the dev PC. This is
not a fault to fix:

```bash
nmcli connection modify netplan-wlan0-Ap_606 connection.autoconnect no
```

Set it on the **profile**, not with `nmcli device set` — the device flag is
runtime only and does not survive a reboot.

**Why both cannot be up:** each interface sends the DHCP hostname `aboriis-pi`,
so with two associated the router registers two addresses for one name and
flip-flops between them. One radio means one address means one correct DNS
record.

**Pin profiles by MAC, not by interface name.** Netplan owns
`netplan-wlan0-Ap_606` and silently strips `connection.interface-name` — it
reads back empty and the setting appears to have worked. MAC binding survives
that, and survives interface renames:

```bash
nmcli connection modify Ap_606-5GHz 802-11-wireless.mac-address 6C:1F:F7:E2:B9:68 \
                                    connection.autoconnect-priority 10
```

Priority matters too: the 2.4 GHz profile ships at priority 5 and the 5 GHz one
at 0, and NetworkManager takes the **higher** number — which is why the Pi kept
choosing the slow band on its own.

### Wi-Fi — the name `aboriis-pi`, and the three resolvers that disagree

Losing this costs you LAN access from every phone in the house while the dev PC
carries on working, which makes it look like a client problem when it is not.

1. **The router (`192.168.0.1`) is what phones and other LAN clients ask.** It
   builds its record from the **DHCP hostname**, and it will keep answering an
   address that no longer exists.
2. **The Windows hosts file** carries a Tailscale-written line per node
   (`100.77.199.76 ... aboriis-pi`). It overrides the router, and Tailscale
   **rewrites it if deleted** — which is why one machine can keep working while
   everything else fails. Do not hand-edit those lines.
3. **`aboriis-pi.local`** resolves over mDNS to whatever address the Pi
   currently holds, with no configuration, and fails cleanly when you are away.
   It is the most robust local name.

To make the router publish the right address, put the hostname on the lease of
the interface that actually holds it, then re-activate:

```bash
nmcli connection modify Ap_606-5GHz ipv4.dhcp-send-hostname yes \
                                    ipv4.dhcp-hostname aboriis-pi
nmcli connection up Ap_606-5GHz ifname wlan1
```

The router picked this up immediately — no waiting for the stale lease to
expire. **Verify from a LAN client**, not from the Pi: `nslookup aboriis-pi
192.168.0.1`. On the Pi itself `getent hosts aboriis-pi` just returns its own
`127.0.1.1` line, and `nslookup` is not installed there.

Bounce `wlan1` **detached** (`setsid nohup ... &` writing to a log). It is the
only link, so an SSH stall would otherwise kill the command half-way through.

### Wi-Fi — do not build a hotspot on this box

Both radios can run an access point, and it works, but the throughput does not
justify it and the cause is physical rather than configuration:

| state | the Pi's own uplink |
| --- | --- |
| no AP | 16.6 MB/s |
| 5 GHz AP up and **idle**, no clients | 12.6 MB/s |
| a client routing through it | ~46 Mbps at the client |

`wlan1`'s signal and negotiated rate were unchanged throughout, so this is not
link quality — two 5 GHz radios centimetres apart deafen each other's receivers.
An idle AP on channel 36 cost 24% of an uplink on channel 149, and those are
~600 MHz apart. The house router's own 2.4 GHz band beat the Pi's 5 GHz hotspot.
Fixing it needs the external antenna physically moved well away, or the AP on
2.4 GHz — not a setting.

Two findings worth keeping if an AP is ever needed anyway:

- **`802-11-wireless.channel-width` defaults to `auto`, and `man
  nm-settings-nmcli` says auto means the "safest (smallest)" width.** That
  silently gives a 20 MHz AP — 86.6 Mbit/s PHY, ~29 Mbps real. Always set it
  explicitly (`20mhz`, `40mhz`, `80mhz`; 2.4 GHz caps at 40).
- **A client that associates then drops ~17 seconds later is a DHCP timeout, not
  a bad password.** `AP-STA-CONNECTED` followed by `EAPOL-4WAY-HS-COMPLETED`
  means the PSK was accepted. Look at dnsmasq and the firewall instead.

### Wi-Fi — the mini's fallback hotspot

The section above is about the Pi running an access point *beside* its uplink.
The mini does something else: with one radio, it becomes an access point only
**instead of** a client, when no saved network is in range at all — carried to
a garden, or to a new flat before the password is known. Nothing shares the air
with an uplink, so the Pi's finding does not apply.

- **How it starts.** Only while the cable to the router does not work (see
  above): with the cable working, the Wi-Fi is off and none of this runs.
  `wifi-watchdog` (every minute) counts failed checks: a
  check passes when the router answers, to ping or to ARP, or the internet
  (1.1.1.1) does through the radio, so a router that ignores ping is left
  alone even while the internet is down. Its first run is 30
  seconds after boot. From the second failure (about a minute and a half
  after a boot with no Wi-Fi), it asks `wifi-hotspot known-visible`: if no saved network is in the
  scan, it runs `wifi-hotspot start` instead of the usual restart, driver
  reload and reboot. A saved network that is in range but failing gets the
  usual healing first, and the hotspot from the 10th failed check anyway (a
  home network still visible from the garden but too weak to use), except that
  a reboot the reboot rule allows (30 minutes up, 6 hours since the last
  watchdog reboot) comes before it, once until a network works again, so a
  radio only a reboot fixes is not left bouncing between hotspot and client
  (a scan that fails by then gets that reboot too: a wedged radio cannot
  scan). Before the 10th check, a scan that fails, or a hotspot that will not
  start, falls back to the usual healing. netplan 1.2
  writes saved names as `ssid=P"..."` with octal escapes, `wpa_cli` with hex
  ones; both are decoded to bytes before comparing, so a name like `café`
  still matches. A hidden network never shows its name in a scan: with one
  saved and nothing else in range, it may still be there, so the usual
  healing comes first (restart, driver reload, the one reboot) and the
  hotspot from the 10th failed check. While the hotspot runs, the hidden
  network is tried every 10 minutes (instead of every minute, so the hotspot
  is not down half the time), and kept if the radio rejoined it meanwhile.
- **What runs.** wpa_supplicant in access-point mode (`aboriis-mini`, WPA2,
  2.4 GHz channel 6; the card will not start an AP on 5 GHz under its
  regulatory rules) and a systemd-networkd file in `/run` that gives the radio
  `10.42.0.1/24` and a DHCP server. No hostapd or dnsmasq. networkd is told
  with `systemctl reload systemd-networkd` (a signal), not `networkctl
  reload`, which goes through D-Bus: after one boot networkd held no bus
  name, and `networkctl`'s reload and reconfigure failed. The hotspot checks
  that the radio really has `10.42.0.1` before it starts the access point,
  and goes back to the saved networks if not. A firewall that does not take
  the hotspot's network gets a warning and is tried again every minute while
  the hotspot runs: ssh still gets through meanwhile, and tearing the hotspot
  down would leave no way in. Stopping checks that networkd dropped the
  hotspot's settings (restarting it if a reload did not take), so the
  hotspot's DHCP server never comes back on the home network. The networkd
  file is written only once the hotspot is marked running, the access point's
  unit removes it whenever it stops, and the watchdog removes one it finds
  with no hotspot running.
- **What phones get.** `http://10.42.0.1:8099` says plainly that the phone is
  offline, lists every service by name grouped under the Caddyfile's own
  headings (hand-written sites like Coming Manager's too; `*-api` names and
  the dashboard's button helpers are left off), with a search box, a theme
  switch (auto, dark, light, kept on the phone) and a form to join a Wi-Fi.
  The networks the radio saw just before the hotspot started are listed
  strongest first, with signal bars and "open" marked, to tap instead of
  typing. A hidden network is typed, with its "Hidden network" box ticked
  (only then is it saved as hidden). The "This is my home network" box
  decides whether the network's devices may reach the mini's apps and Samba
  (see the firewall above); tapping a network already listed as home ticks
  it. The list changes only once the join works. The box only adds: a network
  leaves the list only when it was shown ticked and then unticked, so a home
  network typed by name never loses its place. With no list yet, the first
  join makes one. A network joined without the box gets one Telegram note
  from `home-net-sync`, with the command that marks it as home:
  `printf '%b\n' 'name' | sudo tee -a /etc/wifi-hotspot/home-networks`
  (a name with odd characters comes as `\0nnn` escapes, byte for byte)
  (it opens up within a minute). A service whose port is open
  to every address also gets a link by address. The page answers the hotspot's DNS itself (port 53 from hotspot
  phones is redirected to its port 5300; AdGuard keeps `*:53`): every name is
  `10.42.0.1`. The home names reach Caddy, whose wildcard certificate is real,
  so they work with no internet and wake sleeping apps. Any other name lands
  on the page: port 80 is redirected to it too, and it sends other hosts to
  itself, so Android's sign-in check opens the page by itself when a phone
  joins. An `https://` address typed by hand for another site shows a
  certificate warning instead; nothing can redirect those. The dashboard is
  by name only, since port 80 goes to the page. Both redirects match the
  hotspot's subnet as well as the radio, and go with each stop, and each goes
  on only once its port on the page is listening. Android then treats the hotspot as a
  sign-in network and may keep sending Chrome over mobile data: in the
  sign-in window's menu choose "Use this network as is", or turn mobile data
  off, or the home names may go out over mobile data and not reach the mini.
- **Joining.** The form checks the new file with netplan first, on copies of
  every saved file in a scratch folder: a file netplan refuses makes it refuse
  them all, at boot too, so one is never written. Names are written ASCII-only
  (`\uXXXX` for the rest), so no character YAML refuses raw gets in. Then it
  writes `/etc/netplan/70-joined-<id>.yaml` and runs
  `wifi-hotspot join`, which stops the hotspot and tries the network for 90
  seconds. If it cannot get online, the settings from before come back (a
  network joined earlier is kept as `.bak` meanwhile), and the hotspot comes
  back with the reason on the page: no answer (check the password and the
  range), or settings that could not be applied. A `.bak` the watchdog finds
  once a network answers is from a join cut off half-way (a power cut): the
  new file stays only if the mini is on that network, and otherwise the copy
  from before comes back. Only a phone with a hotspot address may
  post the form: containers, LXD guests and devices on the cable's network can
  route to 10.42.0.1 too.
- **Getting back.** Every minute with nobody on the hotspot, the watchdog
  stops it and looks for a saved network: with none in range the hotspot is
  back within about 20 seconds. If one is in range but nothing answers on it
  once the radio has had 30 seconds to join, the hotspot is back at the next
  check. With a phone on the hotspot, the page's "Try my saved Wi-Fi again"
  button does the same at once (`wifi-hotspot retry`): the saved networks get
  90 seconds, then the hotspot comes back with a note on the page. A phone on it is not cut off
  for 3 hours (a film); after that the check runs anyway, so a phone left
  connected cannot keep the mini off its home network. If the access point
  goes down on its own (a networkd restart stops it), the next check looks for
  a saved network at once and starts it again if there is none. Three drops in
  a row give the hotspot up for a while, so the usual healing gets its turn.
  A driver reload gives the hotspot another try. The watchdog reboots once it
  has saved the reboot time; on a full or read-only disk, where it cannot, it
  reboots only when the uptime itself is past 6 hours, so it neither loops
  nor stops healing. The one reboot before the hotspot needs its marker saved
  too; without it (read-only disk) it waits for 24 hours of uptime. A reboot always comes back as a normal client: everything that marks
  the hotspot lives in `/run`. The page's network list goes with each stop;
  its last error stays until the next join or retry, or a working network, so
  a phone back after a recheck still reads it.
- **Firewall.** `host-firewall.sh` takes the network from the radio's own
  route: the subnet the default route's address is on, so an address left
  behind beside it is never taken for it; on the hotspot, with no default
  route, `10.42.0.0/24`, always counted as home. A lease with no subnet of its
  own (a `/32`) gets ssh and Tailscale only; any other address with no
  subnet route yet leaves the rules as they are until the next run. The home
  check has 5 seconds (it asks the radio), and out of time counts as home.
  The hotspot re-runs it when it
  starts, and the watchdog re-runs it once a router answers again; a missing
  script counts as a failure, tried again, never as done. It also lets
  in DHCP requests (UDP 68 → 67) at all times: they come from `0.0.0.0`, before
  a phone has a hotspot address, and nothing listens on 67 while the mini is a
  client. The hotspot and the watchdog run the script itself with a 30-second
  limit, never `media-stack-firewall.service`: that unit is ordered after
  Docker, and on 2026-12-30 (storage disk missing, so Docker down) a restart
  of it waited until the watchdog's own limit killed the hotspot half-started,
  with no page and no redirects. The page and its redirects also start before
  the firewall step. Runs of the script take a lock, one at a time.
- **Following a move (`home-net-sync`).** Every minute, outside Docker, it
  reads the network the Wi-Fi is on (the address its default route uses) and,
  for each part not yet done for that network: first the firewall re-reads
  the subnet (once per boot as well, and again when the network is ticked as
  home or unticked, even with its unit disabled, since that leaves its rules
  loaded); Tailscale advertises that subnet in place of the one it advertised
  before; the `home-mini` tunnel's route moves the same way, for a home
  network only (routes set by hand, on either, stay; the cloudflared step
  runs as aborii, never root); and `home.<domain>` and `*.home.<domain>`
  point at the mini's address (the same token as home-dns). It follows the
  cable while the cable has a route, else the Wi-Fi: the default route with
  the lower metric, as the kernel and home-dns do, so the two never fight over
  the records. Only a private
  subnet of `/30` or wider gets the Tailscale and tunnel routes. Tailscale is
  checked every run, the tunnel and the DNS every half hour, so a route or a
  record changed by hand is put back. A Wi-Fi network not marked as home gets
  one Telegram note. On
  its first run it keeps routes it did not add, so a route left from a move
  done by hand before install (an old `192.168.x.0/24`) is removed by hand
  once, in Tailscale's route settings or `cloudflared tunnel route ip delete`.
  A part that fails is
  tried the next minute; a crash still saves what was done. Nothing runs while
  the hotspot is up and the cable has no route (told by its marker, not its
  range: a real router can use `10.42.0.0/24`). A new Tailscale range is
  approved by hand in the admin page.
- **The storage disk (`home-net-sync` too).** Docker and every app need
  `/srv/storage`. When it is missing, or still mounted from a disk pulled out
  (the kernel marks it `shutdown`; on 2026-12-30 it sat like that, Docker down,
  until it was unmounted by hand), it posts a Telegram message (topic
  backups). As soon as the disk's `UUID=` device from `/etc/fstab` is there
  again, it detaches the dead mount (`umount -l`), starts `srv-storage.mount`,
  then starts every enabled unit that needs the disk (Docker, `smbd`, `nmbd`,
  and restarts `media-stack-backup-trigger.path` so it watches the new mount).
  Samba and the watcher fail at boot without the disk and nothing else
  restarts them; Docker comes back by itself only when something connects to
  its socket. It posts once more when Docker is running, if it had posted
  that the disk was gone. Around that:
  - With nothing mounted, a mount still queued or running (fsck of a 10 TB
    disk can take hours) is waited for, with no "unplug it" message, and one
    message after ten minutes. A disk that is plugged in but won't mount gets
    its own message, pointing at `journalctl -u srv-storage.mount`. A dead
    mount that won't clear gets one message and is tried again every minute;
    no mount is tried over it, and nothing counts as a remount.
  - This job undoes nothing done by hand: a Docker stopped with the disk
    mounted stays stopped, and a disk unmounted while still plugged in is
    left unmounted (one message says so). Systemd itself still mounts it
    again, and starts Docker, when something connects to Docker's socket.
  - A disk that drops out again after it was remounted gets a message each
    time; after two good remounts it is left unmounted (each drop cuts the
    apps' databases off mid-write) until a reboot. Mounted by hand meanwhile,
    a later drop is reported again but still not remounted. The count starts
    again once the disk has stayed mounted for an hour, so drops more than an
    hour apart are always remounted.
  - Docker that still won't start after three tries gets one message, and is
    left to `journalctl -u docker`.
  State in
  `/var/lib/home-net-sync/state.json`; log `journalctl -u home-net-sync`.

Install, or reinstall after a change:

```bash
sudo /home/aborii/media-stack/scripts/install-wifi-hotspot.sh
```

It asks for the hotspot's password the first time. No AdGuard rule is
needed: the page answers the hotspot's DNS. One added earlier for
`10.42.0.0/24` does no harm, and can be removed.

Tests, with every system command stubbed (safe anywhere):

```bash
scripts/test-wifi-hotspot.sh
scripts/test-host-firewall.sh
python3 -I scripts/test_wifi_hotspot_page.py
python3 -I scripts/test_home_net_sync.py
```

To try it without leaving: `sudo wifi-hotspot start`, then `sudo wifi-hotspot
stop` from the hotspot or a screen (the mini has no other way in while it
runs, unless the cable to the router is plugged in, in which case the watchdog
stops the hotspot at its next check with no phone on it). Run by hand, start and stop
take the watchdog's lock, so its every-minute check cannot stop a hotspot
that is still coming up. With no phone on it, the watchdog takes the mini
home again a minute or two after the start.

## Phase 2 — the stack

```bash
git clone https://github.com/Aborii/media-stack.git ~/media-stack
cd ~/media-stack
cp docker-compose.env.example docker-compose.env    # then fill it in

docker network create mediastack --driver bridge \
  --subnet 172.28.10.0/24 --gateway 172.28.10.1

# Seerr runs as the image's own node user, uid 1000, and ignores PUID.
# Skip this and Docker creates the directory as root, Seerr cannot write
# to its own config, and the container crash-loops.
mkdir -p /srv/appdata/seerr && chown 1000:1000 /srv/appdata/seerr

# Prometheus runs as nobody (65534) and Grafana as uid 472. Skip this and
# Docker creates both directories as root, and both crash-loop on start.
mkdir -p /srv/appdata/prometheus /srv/appdata/grafana
chown 65534:65534 /srv/appdata/prometheus
chown 472:0 /srv/appdata/grafana
# Beszel charts the media disk through an empty folder on it.
mkdir -p /srv/storage/.beszel

for s in vpn arr media immich monitoring management postgres; do
  (cd stacks/$s && docker compose up -d)
done
```

**vpn first.** Everything in it shares gluetun's network namespace and waits on
its healthcheck.

---

## Phase 3 — the settings no file can carry

This is the part that costs a day if it is not written down.

### qBittorrent — bind it to the tunnel

**Options > Advanced > Network Interface > tun0**, and the optional IP address
to `10.2.0.2`.

Without this libtorrent opens a socket on *every* interface including the Docker
bridge. Gluetun routes bridge-sourced traffic out `eth0`, where its firewall only
permits the bridge, the LAN and the VPN endpoint, so those announces are dropped
— and a locally generated packet killed by OUTPUT returns EPERM, which
qBittorrent reports as **"Operation not permitted"** on every UDP tracker.

Symptoms: `dht_nodes` stuck at 0, zero peers, nothing downloads, while the tunnel
itself tests perfectly healthy. It looks like a VPN fault and is not.

It doubles as a kill switch: the interface disappears if the tunnel drops.

### qBittorrent — the rest

- WebUI password: **Options > Web UI > Authentication**. Stored as a PBKDF2 hash,
  so it cannot be recovered, only reset.
- Save path `/data/torrents/complete`, temp `/data/torrents/incomplete`.
- Categories: `radarr` to `/data/torrents/movies`, `tv-sonarr` to `/data/torrents/tv`.

Downloads and library **must** sit under the same mount or imports copy instead
of hardlinking and every file is stored twice. Linux refuses `link()` across
mount points even on one filesystem, and a bind mount counts as a separate mount
— verified, not assumed. That is why there is a single `/data` mount rather than
`/downloads` and `/media`.

### Sonarr and Radarr

- Download client host is **gluetun**, not `qbittorrent`. Anything sharing
  gluetun's namespace has no hostname of its own on the bridge.
- Categories must match the ones set in qBittorrent above.
- Root folders: `/data/library/tv`, `/data/library/anime`, `/data/library/movies`,
  and in Sonarr `/data/library/arabic-shows`, which Jellyfin shows as its own
  library (see Pinchflat below).

**If you restore an old database**, movies, **collections** and **import lists**
each carry their own `rootFolderPath`. Fixing the movies alone leaves Radarr
health complaining — 256 collections and one import list also needed changing.

### Prowlarr

- Apps: Sonarr `http://sonarr:8989`, Radarr `http://radarr:7878`.
- Prowlarr Server field: **`http://gluetun:9696`**, again because it has no name
  of its own.
- FlareSolverr is at `http://localhost:8191` *from Prowlarr* — same namespace.
- Byparr is at `http://localhost:8291`. Add it as a second proxy of type
  **FlareSolverr**, with its own `byparr` tag, on 1337x, Uindex and
  TorrentDownload. FlareSolverr stopped getting past their Cloudflare check in
  December 2026. Give an indexer one of the two tags, not both.
- The proxy only applies to indexers carrying its **tag**. An untagged indexer
  behind Cloudflare fails while every other one passes, which looks like that
  indexer being down.
- Set the FlareSolverr proxy **requestTimeout to 120**, not the default 60. A Pi
  running headless Chrome through a VPN exiting in another country is slower
  than the desktop that default was chosen for, and a challenge needing 65
  seconds fails purely on the clock. It costs nothing on the fast path.

### Seerr

The Radarr and Sonarr servers are seeded into `appdata/seerr/settings.json`
and come back with a restore. **The Jellyfin connection does not** — Seerr
authenticates against Jellyfin with an admin username and password, so that
half is a browser step every time.

Open `http://aboriis-mini:5055`, sign in with a Jellyfin admin account, and
pick the libraries to sync. The API returns **403 on every route** until that
is done, so there is no way to script around it.

- Internal addresses are `radarr:7878` and `sonarr:8989`; `externalUrl` is
  what ends up in links handed to a browser, so it is `aboriis-mini` instead.
- Anime is split off to `/data/library/anime` with `animeSeriesType: anime`.
  Without that, anime requests land in `/data/library/tv` and Sonarr numbers
  them by season rather than absolute episode.

### gluetun — DNS

`DNS_UPSTREAM_RESOLVER_TYPE=doh` is in the compose file and matters more than it
looks. The default is DoT, and ProtonVPN resets those handshakes on port 853.
Nothing in the namespace can then resolve a hostname, and because gluetun's own
healthcheck resolves a name, it fails and restarts the tunnel in a loop.

That presents as "the VPN keeps dropping" for weeks. It is DNS.

### gluetun — proxies for devices that are not containers

Only the four containers in the `vpn` stack ride the tunnel. `SHADOWSOCKS=on`
and `HTTPPROXY=on` let a phone or a PC do the same without joining it.

Shadowsocks (8388 tcp **and** udp) encrypts the hop from the device to the Pi
and needs a client app on each device. The HTTP proxy is typed straight into
Windows or browser settings with nothing installed, but that hop is plaintext,
so it carries its own password and a different one.

**8888 is already dozzle**, which is why the HTTP proxy is published on 3128.
Compose does not warn about this in advance — gluetun recreates fine and then
fails to start with `Bind for 0.0.0.0:8888 failed: port is already allocated`,
having already torn down qBittorrent, Prowlarr and FlareSolverr with it. Check
`docker ps --format '{{.Ports}}'` before publishing any new port on this host.

Both ports are open to the LAN, so anyone who reaches them and knows the
password sends traffic out of the VPN subscription as you. Long random
passwords, not memorable ones.

Verify by comparing three addresses — the Pi's own, gluetun's, and the proxy's.
The first must differ from the other two:

```bash
curl -s ifconfig.me/ip                                    # the Pi, not the VPN
docker exec gluetun wget -qO- https://ifconfig.me/ip      # the VPN
curl -s -x http://user:pass@<pi>:3128 https://ifconfig.me/ip   # must match gluetun
curl -s -o /dev/null -w '%{http_code}
' -x http://<pi>:3128 https://ifconfig.me/ip  # must fail
```

### gluetun — the control server answers 401 until you write a config

Since v3.40 every control-server route is private by default. With no file at
`/gluetun/auth/config.toml` the whole API returns 401 — including the routes the
dashboard reads — and nothing in the log explains why, because 401 *is* the
configured behaviour.

Grant only what is needed. `PUT /v1/vpn/status` stops the tunnel, so a key that
leaks should not reach it:

```toml
[[roles]]
name = "homepage"
routes = ["GET /v1/publicip/ip", "GET /v1/vpn/status", "GET /v1/portforward",
          "GET /v1/openvpn/portforwarded"]
auth = "apikey"
apikey = "..."
```

The role is still named `homepage` because that is the string in the live
gluetun config; the dashboard it was named for is gone, the key is not.

`/v1/openvpn/portforwarded` is the old path and **301s** to `/v1/portforward`.
Both are listed because a redirect lands on a route that must itself be granted.
A client that asks for the old path and will not follow the redirect fails the
*entire* tile, not just the port field, and it renders with no numbers and no
error anywhere — which reads as a bad API key.

Validate the file before restarting the real thing, since a bad config takes the
whole stack down with it:

```bash
docker run --rm --cap-add NET_ADMIN -v /path/auth:/gluetun/auth   -e VPN_SERVICE_PROVIDER=custom -e VPN_TYPE=wireguard ... qmcgaw/gluetun
# want: "read 1 roles from authentication file"
```

**Recreating gluetun alone is not enough.** The four containers using
`network_mode: service:gluetun` hold its old container id. Recreate gluetun by
itself and all four keep pointing at a namespace that no longer exists — they
report Up and have no network at all. Recreate the whole stack.

### Immich

The database is **not** in the file store. Backing up `library/` and restoring it
onto a fresh install gives you an empty Immich with all your photos on disk and
no way to see them.

Automatic dumps land in `UPLOAD_LOCATION/backups`. To restore:

1. Pin `IMMICH_VERSION` to the version **in the dump's filename**.
2. Drop and recreate the database, then restore with
   `psql --single-transaction --set ON_ERROR_STOP=on` so a failure rolls back.
3. Start Immich on that version and confirm users and assets are there.
4. Only then move to the current version and let it migrate.

Restoring a 2.x dump straight into 3.x is not worth the gamble.

### The Intel iGPU — Jellyfin and Immich

The compose files hand `/dev/dri` over; using it is a setting in each app.

- **Jellyfin**, Dashboard > Playback > Transcoding: **Intel QuickSync (QSV)**,
  device `/dev/dri/renderD128`, decoding for H264, HEVC, MPEG2, VC1, VP8, VP9
  and AV1, both **Intel Low-Power** encoders on. For HDR use **VPP Tone
  mapping**, not plain **Tone mapping**: that one needs OpenCL, which the
  linuxserver image does not ship, and every HDR transcode fails with it on.
- **Immich**, Administration > Settings > Video Transcoding > Hardware
  Acceleration: **Quick Sync**, hardware decoding on. The face and search models
  need nothing in the UI: the `-openvino` image picks the GPU by itself
  (`OpenVINOExecutionProvider` in the machine-learning log).

### Postgres — TLS

Port 5432 is published. On a network you do not control, scram-sha-256 protects
the login but **everything after it is plaintext** without TLS.

Generate the certificate as **uid 70** — postgres in the alpine image, not the
999 a Debian-based image uses:

```bash
docker run --rm -u 70:70 -v <datadir>:/d -w /d alpine/openssl \
  req -new -x509 -days 3650 -nodes -out server.crt -keyout server.key \
  -subj "/CN=aboriis-mini" \
  -addext "subjectAltName=IP:<lan-ip>,IP:<tailscale-ip>,DNS:aboriis-mini"
```

No domain is needed — the SAN carries the addresses, so `verify-full` works.

Then force it, because *offering* TLS only helps clients that remember to ask:

```bash
docker exec -u 0 postgres17 sed -i \
  "s|^host all all all scram-sha-256|hostssl all all all scram-sha-256|" \
  /var/lib/postgresql/data/pg_hba.conf
docker exec postgres17 psql -U postgres -c "select pg_reload_conf();"
```

Both files live in the data directory, so a fresh initdb silently restores
plaintext. Verify with `sslmode=disable` — it must be refused **before** any
password check.

Clients need the cert. libpq reads `%APPDATA%\postgresql\root.crt` on Windows
automatically. Node's `pg` ignores `sslmode` in the URL entirely and needs
`ssl: { ca, rejectUnauthorized: true }` passed explicitly.

### Kavita

Every book must sit in **its own folder**. Kavita refuses a library that has
files loose at its root — "One or more folders contains files at the root" —
and it treats a folder as a series, so two books in one folder become one series
with two chapters.

Metadata is read from **inside the files**: the OPF block in an EPUB, or a
ComicInfo.xml inside a CBZ. A PDF carries almost nothing, so PDFs stay bare no
matter how long the scan runs. Matching against an external database is a
Kavita+ feature and is not free. Run books through Calibre first if you want
covers and descriptions.

For a comic library pick the type **Comic (Flexible)**, not **Comic** — the
latter is the strict ComicVine naming scheme and will misparse ordinary files.

The dashboard tile needs an API key from **avatar > Settings > Account > API
Key**, which is empty until you generate it. It shows two numbers, series count
and file count — there is no queue or activity to display like the *arr tiles.

### Audiobookshelf

Audio only, and it shares Kavita's folder: a work folder under `books/` can hold
the audio beside its PDF and EPUB. Audiobookshelf reads that tree read-only.
Kavita never sees the audio, because its Books library matches only `.epub` and
`.pdf`.

The container runs as the stack's uid, so create its appdata first, under
`FOLDER_FOR_DATA` from the env file (`/srv/appdata` on this Pi). Left to Docker,
the directories come out root-owned and the server cannot write its database:

```bash
mkdir -p /srv/appdata/audiobookshelf/config /srv/appdata/audiobookshelf/metadata
```

The first visit creates the root user. Then, in this order:

1. **Settings**: turn off "Automatically watch libraries for changes", then
   restart the container. Jellyfin holds nearly every inotify watch on this host
   (65,091 of the 65,118 limit when last counted), so the watcher cannot work
   here anyway. Leave "Store covers with item" and "Store metadata with item"
   off: the books mount is read-only, and either one writes into the work
   folders.
2. **Add a library**: type Books, folder `/books`.
3. **In that library's settings**: turn on **Audiobooks only**, and give it a
   daily scheduled scan.

**Audiobooks only** is what keeps the ebooks out. With it on, a folder holding
only a PDF or an EPUB is not a library item at all. A folder with audio becomes
one audiobook, and the PDF or EPUB beside it is attached as a supplementary
ebook.

With the watcher off, nothing is picked up on its own. The Malak bot asks for a
scan after it files audio (`POST /api/libraries/<id>/scan`, which needs an admin
API key from **Settings > API Keys**). Anything copied in by hand waits for the
scheduled scan, or a manual one.

The folders are named `Title -- Author` with no author folder above them, so
Audiobookshelf's folder parsing gives the whole name as the title and no author.
A `metadata.opf` beside the audio sets the real title, author and narrator, and
it outranks the tags inside the audio files. Parts of one book are numbered at
the **start** of the file name, `01 - Title -- Author.mp3`, because the scanner
takes the first number it finds and a title can contain digits.

### Pinchflat and MeTube

Both are in `stacks/youtube`. Create their folders first, as this uid. Pinchflat
runs as the stack's uid and cannot fix ownership itself, and a folder Docker
creates on its own comes out root-owned. Then link the env file in, since the
stack reads every setting through it:

```bash
mkdir -p /srv/appdata/pinchflat /srv/appdata/metube \
  /srv/storage/data/media/library/youtube /srv/storage/data/media/youtube
ln -s ../../docker-compose.env ~/media-stack/stacks/youtube/.env
cd ~/media-stack/stacks/youtube && docker compose up -d
```

**Pinchflat is on the `dev` tag on purpose.** Development has been paused since
September 2025, the last release's image build failed, and `:latest` is amd64
only, so it does not start on the Pi. `dev` is built for arm64 too. The image is
frozen, but it updates yt-dlp itself, at every start and once a day after that:
the December 2025 image came up with yt-dlp 2026.08.19. Restarting the container
only makes the update happen now.

Nothing is set up in its UI, and no Jellyfin library reads `library/youtube`.
It sits inside `library/` so that Sonarr, which mounts the media folder as
`/data`, can import from it at `/data/library/youtube`.

That is the route for an Arabic series that only exists on YouTube. Sonarr owns
it, in the `/data/library/arabic-shows` root folder, and Jellyfin shows that
folder as its own **Arabic Shows** library: type Shows, metadata language
Arabic, real-time monitoring off. Pinchflat only downloads:

1. Create a media profile first; any preset will do, since the Source overrides
   the path, but a Source cannot be saved without one. Add the playlist as a
   Source with **Download Media** off. Playlist order and upload dates rarely
   match episode numbers, so when the titles carry them, write
   `extras/yt-dlp-configs/source-<id>-config.txt` containing
   `--parse-metadata 'title:.*?(?:Ep|Episode)\s*(?P<episode_number>\d+)'` and
   set the Source's output path override to
   `/{{ source_custom_name }}/Season 1/s01e%(episode_number)02d - {{ title }}.{{ ext }}`.
   Then turn downloading on.
2. In Sonarr, use **Manual Import** and set the series, episode, quality and
   language yourself. Sonarr cannot match these files alone: their names carry
   no series title and no quality tag, so it guesses SDTV and "Unknown Series".
3. Scan the Arabic Shows library in Jellyfin. Sonarr has no Jellyfin connection
   here, and the watcher is off.

Remove the Source in Pinchflat once the import is done, so a weekly index never
downloads the series again. Then rename its `source-<id>-config.txt`, for
example to `.removed-<date>`: Pinchflat's SQLite tables can hand a deleted ID to
the next Source, which would silently inherit that config.

**MeTube** needs no setup. Downloads land in `media/youtube`, which the PC sees
at `T:\media\youtube`, and the queue and history live in `/srv/appdata/metube`.
At every start it chowns its download folder recursively to `PUID:PGID`, so
never point it at a folder another app writes to.

### HTTPS over Tailscale — built, then switched back off

`scripts/tailscale-https.sh` still works and is still reversible, but it is
**not in use**. It was turned off the same day it went in.

It did what it claimed: fifteen services behind real certificates, validated by
the client trust store with nothing installed anywhere. What sank it was the
second set of URLs. Every service was suddenly reachable two ways, and which one
applied depended on where you were standing — and the dashboard could not help,
because arriving at `aboriis-mini` looks identical whether you came over the LAN or
the tailnet, so the links had nothing to key off.

Worth being honest about the value too. Tailscale already encrypts the tailnet
path, so this bought browser behaviour — password managers, no insecure warning,
secure-context APIs — not transport security. The genuine plaintext exposure is
on the LAN, and this did not address that case at all. If LAN encryption is the
goal, the internal-CA route is the one that gets there, at the cost of installing
a root certificate on every device.

Turn it back on with `./scripts/tailscale-https.sh`, off with `--off`. The rest
of this section is the reasoning, kept because it is the part worth re-reading
before trying again.


`scripts/tailscale-https.sh` puts every web UI behind a real Let's Encrypt
certificate on the tailnet name. Two things have to exist first, and neither can
be done from the Pi by a script:

1. **HTTPS Certificates** enabled at <https://login.tailscale.com/admin/dns>.
   Until then `tailscale status --json` reports `CertDomains: null` and no
   certificate can be issued.
2. `sudo tailscale set --operator=$USER`, so certificates can be requested and
   renewed without root.

**Ports, not paths.** The certificate covers one name and Tailscale issues no
wildcards, so everything shares a hostname. Paths would need each app to support
a base URL — Immich and Portainer do not. Ports work with every app unchanged,
so the rule is the HTTP port plus 10000. The *same* port cannot be reused:
Docker publishes on `0.0.0.0`, which already includes the Tailscale address.

**The dashboard is not served here, and 443 is free.** Glance is on port 80 and
published on `0.0.0.0`, so the tailnet name already opens it over plain HTTP.
443 is the obvious place to front it with TLS — the front door should answer at
the bare hostname — but that is a decision about Glance's own sign-in and has
not been made yet.

**The LAN is untouched** and still plain HTTP on the original ports. That is
deliberate: local access must keep working when the internet is down.

Verify from a client, without `-k`. `ssl_verify_result: 0` means the system
trust store accepted it, which is the whole point of using real certificates:

```bash
curl -s -o /dev/null -w '%{http_code} %{ssl_verify_result}
'   https://<host>.<tailnet>.ts.net:18096/
```

### Backups — and getting them off this disk

`scripts/backup.sh` runs nightly from `media-stack-backup.timer` at 03:30, as
root. Root matters: two directories are mode 700 owned by the container's user,
not by you.

```
appdata/immich/postgres    owner 999
appdata/postgres17/data    owner 70
```

The service and timer live in `systemd/`. Install them with:

```
sudo cp systemd/media-stack-backup.service systemd/media-stack-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now media-stack-backup.timer
```

An rsync as a normal user hits permission denied on both, **skips them, and
reports success**. That is exactly how Immich arrived on this Pi with 61 GB of
photos and an empty database. Databases are therefore dumped, not copied — a
live PostgreSQL directory copied file-by-file can capture a torn state that will
not replay.

It also refuses to trust rsync's exit code, comparing sizes in **both**
directions. Too small means something was skipped; too large means excluded
paths are lingering in the destination from a previous run.

35 of appdata's 36 GB is regenerable — transcodes, thumbnails, posters, ML
models — and is excluded. What is protected is the roughly 1 GB of
configuration. Losing artwork costs time after a restore; losing a config file
costs an evening remembering what was in it.

That list needs keeping up. New apps bring new caches and new databases, and
twice the archive crept past 4 GB unnoticed: first a Docker registry cache, then
Jellyfin's trickplay images and extracted subtitles. Every Postgres the stack
runs also needs a `dump_db` line in `backup.sh` and its data directory in
`EXCLUDES` — Dawarich ran for weeks with its live data directory copied
file-by-file and no dump at all. The archive warning (below) is what now
catches the size half of that.

Each run posts to the Telegram backups topic (`TELEGRAM_TOPIC_BACKUPS` in
`docker-compose.env`, same bot and group as the arr apps): OK or FAILED with
the archive size, the dumps and whether it reached the PC; a separate warning
when the archive passes 12 GB; and a message if a run dies partway. The PC's
hard cap is 16 GB, so the warning arrives with room to act.

**All of that still lands on the disk it is backing up.** So the last step packs
the newest snapshot plus that run's dumps into one dated `.tar.gz`, checksums
it, and uploads it to the PC.

#### The receiver

Full notes in `receiver/README.md`. The shape matters more than the code:

- **The Pi pushes; the PC never reaches in.** The alternative — the PC pulling
  on a timer — needs standing credentials to the Pi kept on the PC, and a key
  with no passphrase so a scheduled task can use it. Pushing means the only
  credential anywhere is one that can do a single thing.
- **It is not an FTP or SSH server.** Those accept whatever they are handed and
  write wherever the account reaches. This accepts a gzipped tar named like the
  Pi's archives whose checksum was declared before sending, writes to one
  directory, never extracts anything, and serves nothing back.
- **It binds to the Tailscale address, never `0.0.0.0`.** That wifi is not ours.
- **A failed upload does not fail the backup.** The PC is often off; the local
  backup has already succeeded by then and the archive waits for the next run.

The archive **must** be built on the Pi as root for the same reason the backup
is: the snapshot contains root-owned files — scrutiny's influxdb, wud's
database, both PostgreSQL directories — and anything assembling it as an
ordinary user would silently produce a backup missing them.

Verify by trying to break it, not by watching one success:

```bash
# each of these must be refused, with nothing left in .incoming
curl -T good.tar.gz -H "X-Backup-Key: $KEY" -H "X-Backup-Name: ../../evil.tar.gz" ...
curl -T good.tar.gz -H "X-Backup-Key: $KEY" -H "X-Backup-Sha256: 0000..." ...
curl -T notatar.gz  -H "X-Backup-Key: $KEY" ...
curl -T good.tar.gz ...            # no key at all
```

### Dashboard — process tile gotchas

**The process tile's order comes from glances, not from the dashboard.** The
tile shows the first few entries in the order the API hands them over and does
no sorting of its own — there is no option for it. `--sort-processes
memory_percent` on the glances container is the only way to change it. Memory is
the better default here: CPU is spiky, so whatever happens to be busy the
instant the page loads wins, while memory is the constrained resource on 8 GB
and moves slowly enough for the answer to mean something.

**qBittorrent will head that list on memory it is not using.** glances reports
RSS, and libtorrent 2.0 maps torrent files into memory rather than reading them
normally, so the kernel counts every cached page against the process:

```
VmRSS     1148400 kB   what the tile shows
RssAnon     16224 kB   what qBittorrent actually owns
RssFile   1132176 kB   page cache, reclaimed the instant anything needs it
```

Sorted by private memory it is not in the top eight — jellyfin leads at ~168 MB.
This is the most common "qBittorrent is eating my RAM" false alarm and it
arrived with libtorrent 2.0. There is no sort-by-private-memory option, so the
caveat has to be carried rather than fixed. Check it with:

```bash
grep -E "^(VmRSS|RssAnon|RssFile)" /proc/$(pgrep -f qbittorrent-nox)/status
```

**The glances widget does not understand every glances metric.** It handles
`cpu`, `memory`, `info`, `process`, `containers`, and the prefixed `disk:`,
`network:`, `sensor:` and `gpu:` forms. Anything else — `load`, for instance —
renders the tile with **no numbers in it and nothing in the log**, which reads
as the endpoint being down. Reach past it with a `customapi` widget against the
glances API directly.

**Use `widgets:` (plural) to stack two on one service.** Scrutiny's own widget is
pass/fail only: it is equally green at 40 °C and at 68 °C. Since this disk hit
68 °C in its old enclosure, stopped answering under write load and took the array
read-only, the number itself is what matters — so a `customapi` sits beside it
reading `data.summary.<WWN>.smart.temp`. The key is the drive's WWN, which is
also how the device is mapped into the Scrutiny container.

### Uptime Kuma

```bash
python3 -m venv ~/.venv-kuma && ~/.venv-kuma/bin/pip install uptime-kuma-api
~/.venv-kuma/bin/python scripts/uptime-kuma-monitors.py <user> <password>
~/.venv-kuma/bin/python scripts/uptime-kuma-status-page.py <user> <password>
```

Pin the image to `:2`. The `1` and `latest` tags are the old branch — `latest`
still points at v1, so following it keeps you on a line last updated in 2025.

`uptime-kuma-api` targets v1 and breaks three ways against v2. All three are
patched inside those scripts; read the comments before "fixing" them.

### Scrutiny

`collector.yaml` needs an explicit device and `type: sat` — autodetection misses
a drive behind a USB bridge. Map the device by its **WWN** path in compose, not
`/dev/sdX`, which changes when a disk moves port.

`S6_CMD_WAIT_FOR_SERVICES_MAXTIME=0` is required or it half-starts on a cold
boot: `s6-rc: fatal: timed out`, after which the container sits there reporting
Up while serving nothing, and `restart: unless-stopped` never fires because it
only reacts to an exit.

### Portainer

Set the admin password within a few minutes of first start or it locks itself.

---

## Phase 4 — verifying

Do not trust "the container is running".

```bash
# containerd really is on the disk, not the card. Any container with a shell
# will do - glance is a static binary and has none.
docker exec radarr grep -oE "upperdir=[^,]*" /proc/mounts

# hardlinks work, so imports do not duplicate
docker exec radarr sh -c "touch /data/torrents/movies/.t && ln /data/torrents/movies/.t /data/library/movies/.t && echo OK; rm -f /data/torrents/movies/.t /data/library/movies/.t"

# torrenting is actually connectable
docker exec gluetun wget -qO- http://127.0.0.1:8200/api/v2/transfer/info
#   want connection_status "connected" and dht_nodes climbing

# the split is right: gluetun on the VPN, the Pi on its own line
docker exec gluetun wget -qO- https://ifconfig.me/ip
curl -s ifconfig.me

# postgres refuses plaintext
psql "postgresql://user@host:5432/db?sslmode=disable"   # must FAIL
```

**Then reboot and check again.** Saved is not the same as proven — the firewall
rules, the mount, the containerd root and qBittorrent's interface binding all
have to survive a boot, and services take about **8 minutes** to fully answer.
Checking at 3 minutes produces false failures.

---

## Things that will bite you

| Symptom | Cause |
|---|---|
| SSH fine, every web UI times out | Only `INPUT` opened, not `DOCKER-USER` |
| VPN "keeps dropping" for weeks | gluetun DoT blocked; use DoH |
| Grabs work, nothing downloads | qBittorrent not bound to `tun0` |
| Imports duplicate every file | Downloads and library on separate mounts |
| `docker info` says disk, SD still fills | containerd root not set |
| Immich asks to create an admin | Database not restored; files alone are not enough |
| Dashboard fine, every link dead remotely | `href` on a `.local` name |
| Container Up but serving nothing | s6 init timed out; needs a healthcheck to notice |
| One indexer fails, the rest fine | FlareSolverr tag missing on that indexer |
