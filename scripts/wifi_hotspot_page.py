"""The page the mini serves on its own hotspot, at http://10.42.0.1:8099.

Two things on one page:
  - every service, as a link by name (https://jellyfin.home.almofleh.dev, which
    AdGuard points at the hotspot) and by address (http://10.42.0.1:8096) for a
    phone that does not use the hotspot's DNS;
  - a form to join a Wi-Fi: it writes /etc/netplan/70-joined-<id>.yaml and hands
    over to `wifi-hotspot join`, which turns the hotspot off, tries the network,
    and brings the hotspot back (and the settings from before) if it cannot join.

Standard library only, so it runs on the host's own Python with nothing to
install. Installed to /usr/local/lib/wifi-hotspot/page.py and run by
wifi-hotspot-page.service; started and stopped with the hotspot.

Only phones that know the hotspot's password reach it: it listens on the
hotspot's address alone, and the firewall only lets that address in while the
hotspot runs.
"""

import hashlib
import html
import ipaddress
import json
import os
import re
import subprocess
import urllib.parse
from http.server import BaseHTTPRequestHandler, HTTPServer

IFACE = os.environ.get("IF", "wlp132s0f0")
ADDR = os.environ.get("HOTSPOT_ADDR", "10.42.0.1")
# 8080 is SFTPGo's.
PORT = int(os.environ.get("HOTSPOT_PAGE_PORT", "8099"))
HOME_DOMAIN = os.environ.get("HOME_DOMAIN", "")
CADDYFILE = os.environ.get(
    "CADDYFILE", "/home/aborii/media-stack/stacks/home-domain/Caddyfile"
)
RUN_DIR = os.environ.get("RUN_DIR", "/run/wifi-hotspot")
NETPLAN_DIR = os.environ.get("NETPLAN_DIR", "/etc/netplan")
HOTSPOT = os.environ.get("HOTSPOT", "/usr/local/sbin/wifi-hotspot")
HOTSPOT_NET = ipaddress.ip_network(f"{ADDR}/24", strict=False)
JOIN_UNIT = "wifi-hotspot-join"
MAX_BODY = 4096

APP_LINE = re.compile(r"^\s*import\s+app(?:_upstream_host)?\s+(\S+)\s+(\d+)\s*$")


def load_services(caddyfile_text):
    """(name, port) for every service the home domain proxies, in file order.

    The Caddyfile is the one list of services, so the page never drifts from
    it. The bare domain is Glance on port 80.
    """
    services = [("glance", 80)]
    for line in caddyfile_text.splitlines():
        m = APP_LINE.match(line)
        if m:
            services.append((m.group(1), int(m.group(2))))
    return services


def public_ports(ss_output):
    """Ports something listens on for every address, so reachable from the
    hotspot. Services published on 127.0.0.1 only are reachable by name alone,
    through the proxy."""
    ports = set()
    for line in ss_output.splitlines():
        fields = line.split()
        if len(fields) < 4:
            continue
        host, _, port = fields[3].rpartition(":")
        if host in ("0.0.0.0", "*", "[::]", ADDR) and port.isdigit():
            ports.add(int(port))
    return ports


def read_scan(text):
    """The networks seen before the radio became an access point: unique,
    non-empty, sorted."""
    return sorted({line for line in text.splitlines() if line.strip()})


def validate(ssid, password):
    """An error message, or None when the pair can be saved."""
    raw = ssid.encode("utf-8")
    if not 1 <= len(raw) <= 32:
        return "The network name must be 1 to 32 bytes."
    if any(ord(c) < 32 or ord(c) == 127 for c in ssid):
        return "The network name has a control character in it."
    if password == "":
        return None
    if re.fullmatch(r"[0-9a-fA-F]{64}", password):
        return None
    if not 8 <= len(password) <= 63:
        return "A Wi-Fi password is 8 to 63 characters (or leave it empty for an open network)."
    if not all(32 <= ord(c) <= 126 for c in password):
        return "The password can only hold plain keyboard characters."
    return None


def netplan_yaml(iface, ssid, password):
    """The netplan file for one network. Strings are written as JSON, which is
    valid YAML, so quotes and backslashes in a name or password stay data."""
    name = json.dumps(ssid, ensure_ascii=False)
    lines = [
        "network:",
        "  version: 2",
        "  wifis:",
        f"    {iface}:",
        "      dhcp4: true",
        "      access-points:",
    ]
    if password:
        lines += [f"        {name}:", f"          password: {json.dumps(password)}"]
    else:
        lines += [f"        {name}: {{}}"]
    return "\n".join(lines) + "\n"


def joined_path(ssid):
    """One file per network name, so joining the same network again replaces
    its file instead of adding a second."""
    digest = hashlib.sha256(ssid.encode("utf-8")).hexdigest()[:12]
    return os.path.join(NETPLAN_DIR, f"70-joined-{digest}.yaml")


def write_private(path, text):
    """Write through a temp file and rename, mode 600: netplan refuses files
    others can read, and a half-written file must never be picked up."""
    tmp = os.path.join(os.path.dirname(path), "." + os.path.basename(path) + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)


def join_running():
    r = subprocess.run(
        ["systemctl", "is-active", "--quiet", JOIN_UNIT], check=False
    )
    return r.returncode == 0


def start_join(path):
    """Hand over to `wifi-hotspot join` in its own unit, so it outlives this
    page, which stops with the hotspot."""
    r = subprocess.run(
        ["systemd-run", f"--unit={JOIN_UNIT}", "--collect", "--quiet", HOTSPOT, "join", path],
        check=False,
        capture_output=True,
        text=True,
    )
    return r.returncode == 0


def read_text(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read()
    except FileNotFoundError:
        return ""


def ss_listening():
    r = subprocess.run(["ss", "-ltnH"], check=False, capture_output=True, text=True)
    return r.stdout


STYLE = """
body{font-family:system-ui,sans-serif;max-width:40rem;margin:0 auto;padding:1rem;line-height:1.4}
h1{font-size:1.4rem}h2{font-size:1.1rem;margin-top:2rem}
ul{padding:0;list-style:none}li{padding:.4rem 0;border-bottom:1px solid #ddd}
a{word-break:break-all}.addr{color:#555;font-size:.9rem;margin-left:.5rem}
.error{background:#fde8e8;padding:.6rem;border-radius:.3rem}
label{display:block;margin-top:.8rem}input{width:100%;padding:.5rem;font-size:1rem;box-sizing:border-box}
button{margin-top:1rem;padding:.6rem 1.2rem;font-size:1rem}
"""


def render_page(services, ports, domain, networks, error):
    esc = html.escape
    items = []
    for name, port in services:
        host = domain if name == "glance" else f"{name}.{domain}"
        by_name = f'<a href="https://{esc(host)}/">{esc(name)}</a>' if domain else esc(name)
        if port in ports:
            url = f"http://{ADDR}/" if port == 80 else f"http://{ADDR}:{port}/"
            by_addr = f'<a class="addr" href="{esc(url)}">{esc(url)}</a>'
        else:
            by_addr = '<span class="addr">by name only</span>'
        items.append(f"<li>{by_name}{by_addr}</li>")
    options = "".join(f'<option value="{esc(n)}">' for n in networks)
    err = f'<p class="error">{esc(error)}</p>' if error else ""
    return f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>aboriis-mini hotspot</title><style>{STYLE}</style></head><body>
<h1>You are on the mini's own Wi-Fi</h1>
{err}
<h2>Join a Wi-Fi</h2>
<p>The hotspot turns off while the mini tries the network. If it cannot join
within about two minutes, the hotspot comes back and this page says why.</p>
<form method="post" action="/join">
<label>Network name<input name="ssid" list="networks" required maxlength="32" autocomplete="off"></label>
<datalist id="networks">{options}</datalist>
<label>Password (empty for an open network)<input name="password" type="password" maxlength="64" autocomplete="off"></label>
<button type="submit">Join</button>
</form>
<h2>Services</h2>
<ul>{"".join(items)}</ul>
</body></html>"""


def render_message(text):
    return f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>aboriis-mini hotspot</title><style>{STYLE}</style></head><body>
<p>{html.escape(text)}</p><p><a href="/">Back</a></p></body></html>"""


class Handler(BaseHTTPRequestHandler):
    server_version = "wifi-hotspot"
    # One request at a time, so a phone that stalls mid-request must not hold
    # the page for everyone else.
    timeout = 10

    def send_html(self, status, body):
        data = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path != "/":
            self.send_html(404, render_message("Nothing here."))
            return
        page = render_page(
            load_services(read_text(CADDYFILE)),
            public_ports(ss_listening()),
            HOME_DOMAIN,
            read_scan(read_text(os.path.join(RUN_DIR, "scan"))),
            read_text(os.path.join(RUN_DIR, "join-error")).strip(),
        )
        self.send_html(200, page)

    def do_POST(self):
        if self.path != "/join":
            self.send_html(404, render_message("Nothing here."))
            return
        if not may_join(self.client_address[0], self.headers.get("Origin"), self.headers.get("Referer")):
            self.send_html(403, render_message("Only a phone on the hotspot can change the Wi-Fi."))
            return
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            self.send_html(411, render_message("The form came without a length."))
            return
        if not 0 < length <= MAX_BODY:
            self.send_html(413, render_message("The form is too large."))
            return
        form = urllib.parse.parse_qs(
            self.rfile.read(length).decode("utf-8", errors="replace"),
            keep_blank_values=True,
        )
        ssid = form.get("ssid", [""])[0]
        password = form.get("password", [""])[0]
        status, message = handle_join(ssid, password)
        self.send_html(status, render_message(message))

    def log_message(self, fmt, *args):
        # The journal already stamps the time; the form body is never logged.
        print(f"{self.address_string()} {fmt % args}", flush=True)


def may_join(client, origin, referer):
    """Only a phone on the hotspot, from this page. Containers, LXD guests and
    the cable to the PC can route to 10.42.0.1 too, but their source address
    is not a hotspot lease; the mini's own address is refused so nothing on
    host networking passes. A form posted from another site carries that
    site's Origin."""
    try:
        addr = ipaddress.ip_address(client)
    except ValueError:
        return False
    if addr not in HOTSPOT_NET or str(addr) == ADDR:
        return False
    own = f"http://{ADDR}:{PORT}"
    if origin is not None and origin != own:
        return False
    if origin is None and referer is not None and not referer.startswith(own + "/"):
        return False
    return True


def handle_join(ssid, password):
    """(HTTP status, message) for one join request."""
    error = validate(ssid, password)
    if error:
        return 400, error
    # Checked before the file is written: a second network saved during a
    # running join would be applied by it without ever being tried.
    if join_running():
        return 409, "The mini is already trying a network. Wait for it to finish."
    path = joined_path(ssid)
    # A network joined before is kept aside, so a failed retry (a typo, out of
    # range) puts it back instead of losing it. `wifi-hotspot join` restores
    # or drops this; netplan ignores the name, as it does not end in .yaml.
    # A .bak already there is older and was last known good (a join cut off by
    # a power cut leaves the untried file beside it): keep it, never replace it
    # with the untried one.
    backup = path + ".bak"
    if os.path.exists(path) and not os.path.exists(backup):
        os.replace(path, backup)
    write_private(path, netplan_yaml(IFACE, ssid, password))
    if not start_join(path):
        if os.path.exists(backup):
            os.replace(backup, path)
        else:
            os.remove(path)
        return 500, "Could not start joining. Nothing changed."
    return 202, (
        f"Joining {ssid}. The hotspot turns off now. If the mini joins, reach it "
        "by its usual names on that network. If not, the hotspot comes back in "
        "about two minutes."
    )


def main():
    HTTPServer((ADDR, PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
