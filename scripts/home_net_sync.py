"""Keeps everything that points at the mini's home network in step with it.

Run every minute by home-net-sync.timer, as root, outside Docker: Docker needs
the storage disk, and nothing here may wait for it (2026-12-30: the disk was
missing after a move, Docker stayed down, and home-dns, the DNS updater in
Docker, never moved the record).

Each run reads the network the Wi-Fi is on and, for anything not yet done for
that network, does it:

  tailscale  advertise the home subnet in place of the one it advertised
             before (routes set by hand stay), so *.home names reach
             the mini over Tailscale; a new range still needs approving in
             Tailscale's admin page unless an autoApprovers rule covers it
  tunnel     the Cloudflare tunnel's private route moves to the home subnet,
             for the phone abroad (Cloudflare One Agent)
  dns        home.<domain> and *.home.<domain> point at the mini's address
  firewall   host-firewall.sh re-reads the home subnet, or devices on the new
             network are locked out

Each step that fails is tried again the next minute; a step is only marked
done when it worked. Nothing runs while the mini's own hotspot is up (no
internet, and its 10.42.0.0/24 is no home network).

It also watches the storage disk. When /srv/storage is missing, or still
mounted from a device that is gone, one Telegram message per boot says so.
When the disk is plugged back in, the dead mount is detached, the disk
mounted and Docker started, with a Telegram note once Docker runs.

Standard library only. Installed to /usr/local/lib/home-net-sync/home_net_sync.py.
"""

import ipaddress
import json
import os
import re
import signal
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
# By name: this module's own http() below would hide the http package.
from http.client import HTTPException

IF = os.environ.get("IF", "wlp132s0f0")
ENV_FILE = os.environ.get("ENV_FILE", "/home/aborii/media-stack/docker-compose.env")
STATE_FILE = os.environ.get("STATE_FILE", "/var/lib/home-net-sync/state.json")
HOTSPOT_ACTIVE = os.environ.get("HOTSPOT_ACTIVE", "/run/wifi-hotspot/active")
CLOUDFLARED = os.environ.get("CLOUDFLARED", "/home/aborii/.local/bin/cloudflared")
CF_CERT = os.environ.get("CF_CERT", "/home/aborii/.cloudflared/cert.pem")
CF_USER = os.environ.get("CF_USER", "aborii")
TUNNEL = os.environ.get("TUNNEL", "home-mini")
FIREWALL = os.environ.get("FIREWALL", "/home/aborii/media-stack/scripts/host-firewall.sh")
STORAGE = os.environ.get("STORAGE", "/srv/storage")
MOUNT_UNIT = os.environ.get("MOUNT_UNIT", "srv-storage.mount")
FSTAB = os.environ.get("FSTAB", "/etc/fstab")
BY_UUID = "/dev/disk/by-uuid"
BOOT_ID_FILE = os.environ.get("BOOT_ID_FILE", "/proc/sys/kernel/random/boot_id")
CF_API = "https://api.cloudflare.com/client/v4"
COMMAND_WAIT = 60
HTTP_WAIT = 15


def log(msg):
    print(msg, flush=True)


def run(cmd, timeout=COMMAND_WAIT):
    """(exit code, output). A command that cannot start or overruns is a
    failure, never an exception that stops the other steps."""
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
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
    it, no global IPv4 address, or the mini's own hotspot address."""
    if not route_output.strip():
        return None
    m = re.search(r"\binet (\d+\.\d+\.\d+\.\d+/\d+)\b.*\bscope global\b", addr_output)
    if not m:
        return None
    iface = ipaddress.ip_interface(m.group(1))
    if iface.network == ipaddress.ip_network("10.42.0.0/24"):
        return None
    return str(iface.ip), str(iface.network)


def sync_tailscale(subnet, previous):
    """Advertise the home subnet in place of the one this job advertised
    before (previous); any other route, set by hand, stays."""
    code, out = run(["tailscale", "debug", "prefs"])
    if code != 0:
        return False
    try:
        current = json.loads(out).get("AdvertiseRoutes") or []
    except ValueError:
        return False
    wanted = [r for r in current if r != previous and r != subnet] + [subnet]
    if sorted(wanted) == sorted(current):
        return True
    code, _ = run(["tailscale", "set", f"--advertise-routes={','.join(wanted)}"])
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
        routes = [r for r in json.loads(out) or [] if r.get("tunnel_name") == TUNNEL]
    except ValueError:
        return False
    nets = {r.get("network") for r in routes}
    if subnet not in nets:
        code, _ = run(base + ["route", "ip", "add", subnet, TUNNEL])
        if code != 0:
            return False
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
    if status != 200 or not body or not body.get("result"):
        log(f"dns: zone {zone_name} not found (HTTP {status})")
        return False
    zone = body["result"][0]["id"]
    ok = True
    for name in (domain, f"*.{domain}"):
        status, body = http(
            "GET", f"{CF_API}/zones/{zone}/dns_records?type=A&name={urllib.parse.quote(name)}", token)
        if status != 200 or body is None:
            ok = False
            continue
        records = body.get("result") or []
        if not records:
            log(f"dns: no A record for {name}")
            ok = False
            continue
        for rec in records:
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
        return True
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
    if code != 0 or not out.strip():
        return "missing"
    source, _, options = out.strip().partition(" ")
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


def docker_active():
    code, _ = run(["systemctl", "is-active", "--quiet", "docker.service"], timeout=10)
    return code == 0


def handle_storage(state, env_text):
    """Alert when the storage disk is missing, and bring everything back by
    itself when it returns: a dead mount is detached, the disk mounted, and
    Docker started (it refuses to run without the disk). Docker is started
    only after this job saw the disk gone, never after a stop by hand."""
    boot = read(BOOT_ID_FILE).strip()
    status = storage_state()
    if status != "ok":
        state["disk_recovering"] = True
        device = storage_device()
        if device and os.path.exists(device):
            log(f"storage: the disk is back ({status} mount); mounting it")
            if status == "dead":
                run(["umount", "-l", STORAGE], timeout=30)
            run(["systemctl", "start", MOUNT_UNIT], timeout=120)
            status = storage_state()
        if status != "ok":
            if state.get("disk_alerted") != boot:
                log(f"storage: {STORAGE} is {status}")
                if telegram(env_text, f"aboriis-mini: the storage disk ({STORAGE}) is missing, so "
                                      "Docker and every app are down. Check its power and cable, "
                                      "then unplug and plug it back in: the mini mounts it and "
                                      "starts the apps by itself within a minute."):
                    state["disk_alerted"] = boot
            return
    state.pop("disk_alerted", None)
    if not state.get("disk_recovering"):
        return
    if not docker_active():
        log("storage: disk mounted; starting Docker")
        # --no-block: Docker takes its time, and nothing here may wait on it.
        run(["systemctl", "start", "--no-block", "docker.service"], timeout=30)
        return
    log("storage: disk back and Docker running")
    # Cleared whether or not the message goes out: with the flag left on, a
    # later stop of Docker by hand would be undone.
    state.pop("disk_recovering", None)
    telegram(env_text, "aboriis-mini: the storage disk is back, and Docker and the apps are "
                       "starting again.")


def sync(state, env_text):
    """One pass. Returns the state to save."""
    handle_storage(state, env_text)
    if os.path.exists(HOTSPOT_ACTIVE):
        return state
    _, addrs = run(["ip", "-4", "-o", "addr", "show", "dev", IF])
    _, route = run(["ip", "-4", "route", "show", "default", "dev", IF])
    net = home_network(addrs, route)
    if not net:
        return state
    address, subnet = net
    done = state.setdefault("done", {})
    # The firewall's rules go with every reboot (its unit can fail at boot,
    # before the Wi-Fi has an address), so it is due once per boot as well as
    # per network.
    boot = read(BOOT_ID_FILE).strip()
    # Seeded from the last route recorded before this list existed.
    tunnel_added = state.setdefault(
        "tunnel_added", [done["tunnel"]] if done.get("tunnel") else [])
    steps = {
        "tailscale": (subnet, lambda: sync_tailscale(subnet, done.get("tailscale"))),
        "tunnel": (subnet, lambda: sync_tunnel(subnet, tunnel_added)),
        "dns": (address, lambda: sync_dns(address, env_text)),
        "firewall": (f"{boot}:{subnet}", sync_firewall),
    }
    for name, (key, step) in steps.items():
        if done.get(name) == key:
            continue
        if step():
            done[name] = key
            log(f"{name}: in step with {key}")
        else:
            log(f"{name}: not done for {key}; trying again next minute")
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
