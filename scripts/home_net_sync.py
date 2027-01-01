"""Keeps everything that points at the mini's home network in step with it.

Run every minute by home-net-sync.timer, as root, outside Docker: Docker needs
the storage disk, and nothing here may wait for it (2026-12-30: the disk was
missing after a move, Docker stayed down, and home-dns, the DNS updater in
Docker, never moved the record).

Each run reads the network the mini is on, through the cable to the router
while it has a route, else through the Wi-Fi (the default route the kernel
uses), and, for anything not yet done for that network, does it:

  firewall   host-firewall.sh re-reads the network, or devices on a new one
             are locked out; first, as it is local and lockouts matter most
  tailscale  advertise the subnet in place of the one it advertised before
             (routes set by hand stay), so *.home names reach the mini over
             Tailscale; a new range is approved by hand in Tailscale's admin
             page. Checked every run, so a reset of Tailscale's settings is
             put right within a minute
  tunnel     the Cloudflare tunnel's private route moves to the subnet, for
             the phone abroad (Cloudflare One Agent). Home networks only (the
             cable always; on Wi-Fi the setup page's "home network" box): a
             café's network gets none
  dns        home.<domain> and *.home.<domain> point at the mini's address on
             that network: the cable's while it works, else the Wi-Fi's

The tunnel and the DNS are checked again every half hour, so a route or a
record changed by hand is put back. Only a private subnet of /30 or wider gets
the Tailscale and tunnel routes. Each step that fails is tried again the next
minute; a step is only marked done when it worked. Nothing runs while the
mini's own hotspot is up and the cable has no route (no internet, and no home
network). A Wi-Fi network not marked as home gets one Telegram note.

It also watches the storage disk. When /srv/storage is missing, or still
mounted from a device that is gone, a Telegram message says so. When the disk
is plugged back in, the dead mount is detached, the disk mounted and the
enabled units that need it (Docker, Samba, the backup button's watcher)
started, with a note once Docker runs. A mount still running (fsck) is waited
for, with a note after ten minutes; a disk unmounted by hand while plugged in
is left alone; a disk that keeps dropping out is left unmounted after two good
remounts, until a reboot or an hour mounted.

Standard library only. Installed to /usr/local/lib/home-net-sync/home_net_sync.py.
"""

import ipaddress
import json
import os
import re
import shlex
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
# By name: this module's own http() below would hide the http package.
from http.client import HTTPException

IF = os.environ.get("IF", "wlp132s0f0")          # the Wi-Fi
WIRED_IF = os.environ.get("WIRED_IF", "enp131s0")  # the cable to the router
ENV_FILE = os.environ.get("ENV_FILE", "/home/aborii/media-stack/docker-compose.env")
STATE_FILE = os.environ.get("STATE_FILE", "/var/lib/home-net-sync/state.json")
HOTSPOT_ACTIVE = os.environ.get("HOTSPOT_ACTIVE", "/run/wifi-hotspot/active")
CLOUDFLARED = os.environ.get("CLOUDFLARED", "/home/aborii/.local/bin/cloudflared")
CF_CERT = os.environ.get("CF_CERT", "/home/aborii/.cloudflared/cert.pem")
CF_USER = os.environ.get("CF_USER", "aborii")
TUNNEL = os.environ.get("TUNNEL", "home-mini")
FIREWALL = os.environ.get("FIREWALL", "/usr/local/sbin/host-firewall")
HOTSPOT = os.environ.get("HOTSPOT", "/usr/local/sbin/wifi-hotspot")
RECHECK = {"tailscale": 0, "tunnel": 1800, "dns": 1800}
# Seconds a join's pending home change holds back the "not home" note.
CHANGE_FRESH = 600
STORAGE = os.environ.get("STORAGE", "/srv/storage")
MOUNT_UNIT = os.environ.get("MOUNT_UNIT", "srv-storage.mount")
FSTAB = os.environ.get("FSTAB", "/etc/fstab")
BY_UUID = "/dev/disk/by-uuid"
BOOT_ID_FILE = os.environ.get("BOOT_ID_FILE", "/proc/sys/kernel/random/boot_id")
CF_API = "https://api.cloudflare.com/client/v4"
COMMAND_WAIT = 60
MAX_REMOUNTS = 2
MAX_STARTS = 3
DISK_OK_RESET = 3600
DISK_CHECK_NOTE = 600
HTTP_WAIT = 15


def log(msg):
    print(msg, flush=True)


def run(cmd, timeout=COMMAND_WAIT):
    """(exit code, output). A command that cannot start or overruns is a
    failure, never an exception that stops the other steps."""
    try:
        # errors="replace": a network name need not be UTF-8.
        r = subprocess.run(cmd, capture_output=True, text=True, errors="replace",
                           timeout=timeout, check=False)
        return r.returncode, r.stdout
    except (OSError, subprocess.TimeoutExpired) as e:
        return 1, str(e)


def http(method, url, token, body=None):
    """(status, parsed JSON or None). Network errors are status 0."""
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
    })
    try:
        with urllib.request.urlopen(req, timeout=HTTP_WAIT) as r:
            return r.status, json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"null")
        except (ValueError, OSError, HTTPException):
            return e.code, None
    except (OSError, ValueError, HTTPException):
        return 0, None


def env_value(text, key):
    """A key's value from the Compose env file: last assignment wins and one
    pair of surrounding quotes goes, as Compose does. Never sourced: it is not
    shell, and nothing in it is printed."""
    value = ""
    for line in text.splitlines():
        m = re.match(rf"^\s*(?:export\s+)?{re.escape(key)}\s*=(.*)$", line)
        if m:
            value = m.group(1).strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
        value = value[1:-1]
    return value


def home_network(addr_output, route_output):
    """(address, subnet) of the Wi-Fi's network, or None: no default route on
    it, or no global IPv4 address. The address the default route uses (its
    src), the one host-firewall.sh picks too, so a second address left on the
    radio (a hotspot's 10.42.0.1) is never taken for it. The hotspot itself is
    told by its marker, not its range: a real router can use 10.42.0.0/24."""
    if not route_output.strip():
        return None
    src = re.search(r"\bsrc (\d+\.\d+\.\d+\.\d+)\b", route_output)
    for m in re.finditer(r"\binet (\d+\.\d+\.\d+\.\d+/\d+)\b[^\n]*\bscope global\b", addr_output):
        iface = ipaddress.ip_interface(m.group(1))
        if src is None or str(iface.ip) == src.group(1):
            return str(iface.ip), str(iface.network)
    return None


def routable(subnet):
    """Whether the subnet is worth a Tailscale or tunnel route: private (a
    public range routed to the mini would take that range over for the
    phone), and with room for other devices (a /32 lease has none)."""
    net = ipaddress.ip_network(subnet)
    return net.is_private and net.prefixlen <= 30


def is_home():
    """False only when wifi-hotspot says the radio is on another network
    (exit 1); "cannot tell", a missing wifi-hotspot or one out of time count
    as home, as in host-firewall.sh."""
    try:
        r = subprocess.run([HOTSPOT, "is-home"], capture_output=True, timeout=5, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return True
    return r.returncode != 1


def current_ssid_bytes():
    """The network the radio is on, as raw bytes, or None when it cannot be
    read now (none, a slow radio, no wifi-hotspot)."""
    try:
        r = subprocess.run([HOTSPOT, "current-ssid"], capture_output=True, timeout=5, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return r.stdout if r.returncode == 0 and r.stdout else None


def shell_bytes(name):
    """A shell word that `printf '%b'` turns back into exactly these bytes:
    plain when they are printable ASCII with no backslash (which %b would
    read as an escape), otherwise \\0nnn octal escapes, the form %b knows in
    bash and dash alike (a name need not be UTF-8, and the list compares
    bytes)."""
    if all(32 <= b < 127 and b != 0x5C for b in name):
        return shlex.quote(name.decode("ascii"))
    return "'" + "".join(f"\\0{b:03o}" for b in name) + "'"


def note_away(state, subnet, env_text):
    """One Telegram note per network not marked home: its devices are shut
    out of the apps and Samba, and the hotspot page that could tick it only
    comes up when no saved network works, so the way back is by hand. Not
    while a join's change to the home list is still pending (it may make it
    home a moment later), nor with no name to put in the command."""
    if state.get("away_noted") == subnet:
        return
    # A join writes the list before it removes the change: so either the
    # change is still there, or the list already holds the name, and asking
    # again now (after the steps, which take seconds) sees it. A change older
    # than any join (its longest run is about 6 minutes) is a leftover of one
    # cut off, and holds nothing back.
    change = os.path.join(os.path.dirname(HOTSPOT_ACTIVE), "home-change")
    try:
        if time.time() - os.path.getmtime(change) < CHANGE_FRESH:
            return
    except OSError:
        pass
    if is_home():
        return
    name = current_ssid_bytes()
    if name is None:
        if state.get("away_unnamed") != subnet:
            log(f"network {subnet} is not marked as home; its name cannot be read yet, "
                f"so no note is sent until it can")
            state["away_unnamed"] = subnet
        return
    shown = name.decode("utf-8", "replace")
    log(f"network {subnet} ({shown}) is not marked as home")
    if telegram(env_text, f"aboriis-mini joined {shown} ({subnet}), which is not marked as a "
                          f"home network: devices on it reach only ssh and Tailscale, not the "
                          f"apps or shared folders. If it is your home network, run on the "
                          f"mini:\nprintf '%b\\n' {shell_bytes(name)} | sudo tee -a "
                          f"/etc/wifi-hotspot/home-networks\nIt opens up within a minute."):
        state["away_noted"] = subnet


def sync_tailscale(subnet, previous):
    """Advertise the home subnet in place of the one this job advertised
    before (previous); any other route, set by hand, stays."""
    code, out = run(["tailscale", "debug", "prefs"])
    if code != 0:
        return False
    try:
        prefs = json.loads(out)
    except ValueError:
        return False
    if not isinstance(prefs, dict):
        return False
    current = prefs.get("AdvertiseRoutes") or []
    if not isinstance(current, list):
        return False
    wanted = [r for r in current if r != previous and r != subnet] + [subnet]
    if sorted(wanted) == sorted(current):
        return True
    code, _ = run(["tailscale", "set", f"--advertise-routes={','.join(wanted)}"])
    if code == 0:
        log(f"tailscale: advertising {','.join(wanted)}")
    return code == 0


def sync_tunnel(subnet, added):
    """The tunnel's route to the home subnet, in place of the ones this job
    added before (added, kept in the state and updated here); any other route
    of the tunnel stays. Every route it adds is recorded before any delete, so
    two moves before a failed delete is retried leave none behind. Run as the
    tunnel's owner, with its own certificate: root never runs a file that a
    normal user can replace."""
    base = ["runuser", "-u", CF_USER, "--", CLOUDFLARED, "--origincert", CF_CERT, "tunnel"]
    code, out = run(base + ["route", "ip", "show", "--output", "json"])
    if code != 0:
        return False
    try:
        data = json.loads(out) or []
    except ValueError:
        return False
    if not isinstance(data, list):
        return False
    routes = [r for r in data if isinstance(r, dict) and r.get("tunnel_name") == TUNNEL]
    nets = {r.get("network") for r in routes}
    if subnet not in nets:
        code, _ = run(base + ["route", "ip", "add", subnet, TUNNEL])
        if code != 0:
            return False
        log(f"tunnel: route {subnet} added")
    if subnet not in added:
        added.append(subnet)
    ok = True
    for old in [n for n in added if n != subnet]:
        if old in nets:
            code, _ = run(base + ["route", "ip", "delete", old])
            if code != 0:
                ok = False
                continue
        added.remove(old)
    return ok


def sync_dns(address, env_text):
    token = env_value(env_text, "CLOUDFLARE_API_TOKEN")
    domain = env_value(env_text, "HOME_DOMAIN")
    if not token or not domain:
        log("dns: CLOUDFLARE_API_TOKEN or HOME_DOMAIN missing from the env file")
        return False
    zone_name = ".".join(domain.split(".")[-2:])
    status, body = http("GET", f"{CF_API}/zones?name={urllib.parse.quote(zone_name)}", token)
    zones = body.get("result") if isinstance(body, dict) else None
    if status != 200 or not isinstance(zones, list) or not zones or not isinstance(zones[0], dict) \
            or "id" not in zones[0]:
        log(f"dns: zone {zone_name} not found (HTTP {status})")
        return False
    zone = zones[0]["id"]
    ok = True
    for name in (domain, f"*.{domain}"):
        status, body = http(
            "GET", f"{CF_API}/zones/{zone}/dns_records?type=A&name={urllib.parse.quote(name)}", token)
        records = body.get("result") if isinstance(body, dict) else None
        if status != 200 or not isinstance(records, list):
            ok = False
            continue
        if not records:
            log(f"dns: no A record for {name}")
            ok = False
            continue
        for rec in records:
            if not isinstance(rec, dict) or "id" not in rec:
                ok = False
                continue
            if rec.get("content") == address:
                continue
            status, _ = http("PATCH", f"{CF_API}/zones/{zone}/dns_records/{rec['id']}", token,
                             {"content": address})
            if status != 200:
                ok = False
            else:
                log(f"dns: {name} now {address}")
    return ok


def sync_firewall():
    """The firewall script itself, never its unit (ordered after Docker).
    Always, even with the unit disabled: disabling it leaves its rules in
    place, and rules holding the old home subnet lock the new one out."""
    if not os.access(FIREWALL, os.X_OK):
        log(f"firewall: no script at {FIREWALL}")
        return False
    code, _ = run(["env", f"WAN_IF={IF}", FIREWALL], timeout=30)
    return code == 0



def telegram(env_text, text):
    token = env_value(env_text, "TELEGRAM_BOT_TOKEN")
    chat = env_value(env_text, "TELEGRAM_CHAT_ID")
    topic = env_value(env_text, "TELEGRAM_TOPIC_BACKUPS")
    if not token or not chat:
        return False
    body = {"chat_id": chat, "text": text}
    if topic:
        body["message_thread_id"] = topic
    req = urllib.request.Request(
        f"https://api.telegram.org/bot{token}/sendMessage",
        data=json.dumps(body).encode(), method="POST",
        headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=HTTP_WAIT) as r:
            return r.status == 200
    except (OSError, ValueError, HTTPException):
        return False


def read(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return ""


def load_state():
    try:
        return json.loads(read(STATE_FILE) or "{}")
    except ValueError:
        return {}


def save_state(state):
    os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
    tmp = STATE_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f)
    os.replace(tmp, STATE_FILE)


def storage_state():
    """"ok", "dead" or "missing". A disk pulled out while mounted stays mounted
    (the kernel marks it shutdown and its device is gone), and `mountpoint`
    still says yes: 2026-12-30 it sat like that, Docker down, until someone
    unmounted it by hand."""
    code, out = run(["findmnt", "-n", "-o", "SOURCE,OPTIONS", STORAGE], timeout=10)
    lines = [line.strip() for line in out.splitlines() if line.strip()]
    if code != 0 or not lines:
        return "missing"
    # One line per stacked mount, bottom first; the top one is what is used.
    source, _, options = lines[-1].partition(" ")
    if "shutdown" in options.split(",") or not os.path.exists(source):
        return "dead"
    try:
        os.statvfs(STORAGE)
    except OSError:
        return "dead"
    return "ok"


def storage_device():
    """The disk's device path from /etc/fstab (UUID=...), or None."""
    for line in read(FSTAB).splitlines():
        fields = line.split()
        if len(fields) >= 2 and fields[1] == STORAGE and fields[0].startswith("UUID="):
            return os.path.join(BY_UUID, fields[0][5:])
    return None


def mount_busy():
    """A start of the mount is queued or running: fsck of a 10 TB disk can
    take far longer than one pass, and it must not be told to unplug it."""
    _, out = run(["systemctl", "list-jobs", "--no-legend", MOUNT_UNIT], timeout=10)
    if out.strip():
        return True
    _, out = run(["systemctl", "is-active", MOUNT_UNIT], timeout=10)
    return out.strip() == "activating"


def docker_active():
    code, _ = run(["systemctl", "is-active", "--quiet", "docker.service"], timeout=10)
    return code == 0


def disk_units():
    """The enabled units that need the disk (Docker, Samba, the backup button's
    watcher), or None when systemd could not be asked. Samba and the watcher
    fail at boot without the disk and nothing restarts them (Docker only comes
    back when something connects to its socket); units a timer starts (static)
    are left to their timer."""
    code, out = run(["systemctl", "show", "-p", "RequiredBy", "--value", MOUNT_UNIT], timeout=10)
    if code != 0:
        return None
    units = []
    for unit in out.split():
        _, enabled = run(["systemctl", "is-enabled", unit], timeout=10)
        enabled = enabled.strip()
        if not enabled:
            return None
        if enabled in ("enabled", "enabled-runtime"):
            units.append(unit)
    return units


def start_units(units):
    # --no-block: Docker takes its time, and nothing here may wait on it.
    services = [u for u in units if not u.endswith(".path")]
    if services:
        run(["systemctl", "start", "--no-block", *services], timeout=30)
    # A path unit that stayed up through a drop may still watch the old mount.
    paths = [u for u in units if u.endswith(".path")]
    if paths:
        run(["systemctl", "restart", "--no-block", *paths], timeout=30)


def tell(state, env_text, key, boot, text):
    """One Telegram message per boot for each key; retried until sent."""
    if state.get(key) == boot:
        return True
    log(f"storage: {text}")
    if telegram(env_text, f"aboriis-mini: {text}"):
        state[key] = boot
        return True
    return False


def forget_told_drops(state):
    for key in [k for k in state if k.startswith("disk_drop") or k == "disk_flaky_told"]:
        state.pop(key)


def forget_drops(state):
    for key in ("disk_remounts", "disk_remount_pending", "disk_flaky"):
        state.pop(key, None)
    forget_told_drops(state)


def handle_storage(state, env_text):
    """Alert when the storage disk is missing, and bring everything back by
    itself when it returns: a dead mount is detached, the disk mounted, and the
    units that need it started. It never undoes what was done by hand: a disk
    unmounted while still plugged in, or a Docker stopped with the disk
    mounted, is left alone by this job. A disk that dropped out again after
    MAX_REMOUNTS good remounts is left unmounted, since each drop cuts the
    apps' databases off mid-write, until a reboot or an hour mounted."""
    boot = read(BOOT_ID_FILE).strip()
    if state.get("disk_boot") != boot:
        # A reboot starts every unit itself, so a recovery does not carry over.
        for key in ("disk_held", "disk_starts", "disk_last", "disk_recovering",
                    "disk_told", "disk_wait_since", "disk_ok_since"):
            state.pop(key, None)
        forget_drops(state)
        state["disk_boot"] = boot
    now = time.monotonic()
    status = storage_state()
    last = state.get("disk_last")
    state["disk_last"] = status
    if status == "ok":
        # A later drop this boot is news again.
        for key in ("disk_alerted", "disk_held", "disk_wait_since", "disk_checking_told",
                    "disk_stuck_told"):
            state.pop(key, None)
        ok_since = state.setdefault("disk_ok_since", now)
        # A remount counts once it worked, however long its mount took.
        if state.pop("disk_remount_pending", None):
            state["disk_remounts"] = state.get("disk_remounts", 0) + 1
        if now - ok_since >= DISK_OK_RESET:
            forget_drops(state)
        elif state.get("disk_flaky"):
            # Mounted again while held (by hand, or by systemd for something
            # that wanted Docker): a later drop is news, but still not
            # remounted by this job until an hour mounted.
            forget_told_drops(state)
        if state.get("disk_recovering"):
            finish_recovery(state, env_text, boot)
        return
    state.pop("disk_ok_since", None)
    held_text = (f"the storage disk was unmounted while still plugged in, so this job "
                 f"leaves it alone. The apps stay down until it is mounted again "
                 f"(systemctl start {MOUNT_UNIT} docker) or the mini reboots.")
    if state.get("disk_held"):
        tell(state, env_text, "disk_held_told", boot, held_text)
        return
    device = storage_device()
    present = bool(device and os.path.exists(device))
    if status == "missing" and present and last == "ok":
        # Unmounted while plugged in, between two passes: by hand (a pulled
        # disk stays mounted, dead). Leave it, and say so.
        state["disk_held"] = True
        tell(state, env_text, "disk_held_told", boot, held_text)
        return
    state["disk_recovering"] = True
    state.pop("disk_starts", None)
    # Dead means it was mounted from a device now gone: a pending remount did
    # happen, even if it dropped before any pass saw it mounted.
    if status == "dead" and state.pop("disk_remount_pending", None):
        state["disk_remounts"] = state.get("disk_remounts", 0) + 1
    remounts = state.get("disk_remounts", 0)
    # Only with nothing mounted: over a dead mount, a queued start is one
    # waiting for the old device, which never comes (2026-12-30).
    if status == "missing" and present and mount_busy():
        wait_for_mount(state, env_text, boot, now)
        return
    state.pop("disk_wait_since", None)
    if present:
        if remounts >= MAX_REMOUNTS:
            state["disk_flaky"] = True
            tell(state, env_text, "disk_flaky_told", boot,
                 f"the storage disk dropped out again after {remounts} remounts, so it is "
                 f"no longer remounted by itself: each drop cuts the apps off mid-write. "
                 f"Check its power and cable, then reboot the mini.")
            return
        log(f"storage: the disk is back ({status} mount); mounting it")
        if status == "dead":
            run(["umount", "-l", STORAGE], timeout=30)
            status = storage_state()
            state["disk_last"] = status
            if status == "ok":
                # A dead mount stacked on a good one: nothing was remounted.
                finish_recovery(state, env_text, boot)
                return
            if status == "dead":
                # Not cleared (a hung device, or another dead layer under it,
                # peeled next pass). No mount tried, so nothing is counted.
                if tell(state, env_text, "disk_stuck_told", boot,
                        f"the storage disk is plugged in again, but its old mount won't "
                        f"clear, so Docker and every app are down. Trying every minute; "
                        f"by hand: umount -l {STORAGE}"):
                    state["disk_told"] = True
                return
        if remounts and tell(state, env_text, f"disk_drop{remounts}_told", boot,
                             "the storage disk dropped out again after it was remounted; "
                             "trying once more. If it keeps doing this, check its power "
                             "and cable."):
            state["disk_told"] = True
        # Counted on the first pass that finds it mounted, here or later (a
        # disk check can outlast this start's time limit).
        state["disk_remount_pending"] = True
        run(["systemctl", "start", MOUNT_UNIT], timeout=60)
        status = storage_state()
        state["disk_last"] = status
        if status == "ok":
            state.pop("disk_remount_pending", None)
            state["disk_remounts"] = remounts + 1
            finish_recovery(state, env_text, boot)
            return
        if status == "missing" and mount_busy():
            wait_for_mount(state, env_text, boot, now)
            return
        if tell(state, env_text, "disk_alerted", boot,
                f"the storage disk is plugged in but won't mount, so Docker and every "
                f"app are down. Its log: journalctl -u {MOUNT_UNIT}"):
            state["disk_told"] = True
        return
    if remounts >= MAX_REMOUNTS:
        text = (f"the storage disk ({STORAGE}) is missing, and it kept dropping out, so it "
                f"is no longer remounted by itself. Check its power and cable, plug it "
                f"back in, then reboot the mini.")
    else:
        text = (f"the storage disk ({STORAGE}) is missing, so Docker and every app are "
                f"down. Check its power and cable, then unplug and plug it back in: the "
                f"mini mounts it and starts the apps by itself within a minute.")
    if tell(state, env_text, "disk_alerted", boot, text):
        state["disk_told"] = True


def wait_for_mount(state, env_text, boot, now):
    """A mount still queued or running, maybe a disk check of hours: never
    "unplug it", but say so once it has taken DISK_CHECK_NOTE seconds."""
    log("storage: the disk's mount is still running (fsck?); waiting")
    since = state.setdefault("disk_wait_since", now)
    if now - since >= DISK_CHECK_NOTE and tell(
            state, env_text, "disk_checking_told", boot,
            f"the storage disk is plugged in, but it has been mounting for over "
            f"{DISK_CHECK_NOTE // 60} minutes, most likely a disk check. Docker and the "
            f"apps are down until it finishes; don't unplug it. Its log: "
            f"journalctl -u {MOUNT_UNIT}"):
        state["disk_told"] = True


def finish_recovery(state, env_text, boot):
    """After the disk is back: start what needs it, until Docker runs."""
    units = disk_units()
    if units is None:
        log("storage: could not read which units need the disk; trying next pass")
        return
    if "docker.service" in units and not docker_active():
        starts = state.get("disk_starts", 0)
        if starts >= MAX_STARTS:
            # Kept until the message is out; no more starts meanwhile.
            if tell(state, env_text, "docker_failed_told", boot,
                    "the storage disk is back, but Docker won't start. "
                    "Its log: journalctl -u docker"):
                state.pop("disk_recovering", None)
                state.pop("disk_starts", None)
            return
        state["disk_starts"] = starts + 1
        log("storage: disk mounted; starting " + " ".join(units))
        start_units(units)
        return
    if units and not state.get("disk_starts"):
        start_units(units)
    log("storage: disk back and its units started")
    # Cleared whether or not the message goes out: with the flag left on, a
    # later stop of Docker by hand would be undone.
    state.pop("disk_recovering", None)
    state.pop("disk_starts", None)
    if state.pop("disk_told", None):
        telegram(env_text, "aboriis-mini: the storage disk is back, and Docker and the apps "
                           "are starting again.")


def sync(state, env_text):
    """One pass. Returns the state to save. The network steps go first: a slow
    disk recovery must not use up the run's time limit before them. A bug in
    them must not stop the disk's recovery either (a stop by the time limit,
    SystemExit, skips it: that run is out of time)."""
    try:
        sync_network(state, env_text)
    except Exception:
        handle_storage(state, env_text)
        raise
    handle_storage(state, env_text)
    return state


def uplink():
    """(interface, address, subnet) the mini is reached by, or None: of the
    cable and the Wi-Fi, the one whose default route has the lowest metric,
    as the kernel picks (and home-dns, which points the names the same way),
    the cable on a tie. The cable while it has a route, so, then the Wi-Fi.
    None while the Wi-Fi would be it and the hotspot runs (no home network)."""
    best = None
    for dev in (WIRED_IF, IF):
        _, route = run(["ip", "-4", "route", "show", "default", "dev", dev])
        if not route.strip():
            continue
        m = re.search(r"\bmetric (\d+)", route)
        metric = int(m.group(1)) if m else 0
        if best is None or metric < best[0]:
            best = (metric, dev, route)
    if best is None:
        return None
    _, dev, route = best
    if dev == IF and os.path.exists(HOTSPOT_ACTIVE):
        return None
    _, addrs = run(["ip", "-4", "-o", "addr", "show", "dev", dev])
    net = home_network(addrs, route)
    return (dev,) + net if net else None


def sync_network(state, env_text):
    link = uplink()
    if not link:
        return state
    dev, address, subnet = link
    done = state.setdefault("done", {})
    checked = state.setdefault("checked", {})
    now = time.time()
    # The firewall's rules go with every reboot (its unit can fail at boot,
    # before there is an address), so it is due once per boot as well as per
    # network and per interface (each lets in its own subnet: moving from the
    # cable to the Wi-Fi on the same router needs a new rule), and again when
    # the network is ticked as home or unticked.
    boot = read(BOOT_ID_FILE).strip()
    # The cable always counts as home; the home list is for Wi-Fi networks.
    home = dev == WIRED_IF or is_home()
    # Seeded from the last route recorded before this list existed.
    tunnel_added = state.setdefault(
        "tunnel_added", [done["tunnel"]] if done.get("tunnel") else [])
    # The firewall first: it is local, and a lockout matters most. A route for
    # a subnet nothing else can use (public, or a /31 or /32) is left out.
    steps = {"firewall": (f"{boot}:{dev}:{subnet}:{'home' if home else 'away'}", sync_firewall)}
    if routable(subnet):
        steps["tailscale"] = (subnet, lambda: sync_tailscale(subnet, done.get("tailscale")))
        if home:
            steps["tunnel"] = (subnet, lambda: sync_tunnel(subnet, tunnel_added))
    steps["dns"] = (address, lambda: sync_dns(address, env_text))
    for name, (key, step) in steps.items():
        fresh = now - checked.get(name, 0) < RECHECK.get(name, float("inf"))
        if done.get(name) == key and fresh:
            continue
        if step():
            if done.get(name) != key:
                log(f"{name}: in step with {key}")
            done[name] = key
            checked[name] = now
        else:
            log(f"{name}: not done for {key}; trying again next minute")
    # The note last: it can wait on Telegram, and must not hold back the
    # firewall or a route.
    if home:
        state.pop("away_noted", None)
        state.pop("away_unnamed", None)
    else:
        note_away(state, subnet, env_text)
    return state


def main():
    # Saved whatever happens: an alert already sent, or a step already done,
    # must not be repeated next minute because a later step crashed, or
    # because the unit's time limit stopped the run (SIGTERM, turned into an
    # exit so the finally below runs).
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
    state = load_state()
    try:
        sync(state, read(ENV_FILE))
    finally:
        save_state(state)


if __name__ == "__main__":
    sys.exit(main())
