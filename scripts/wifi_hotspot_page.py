"""The page the mini serves on its own hotspot, at http://10.42.0.1:8099.

Two things on one page:
  - every service except APIs and the dashboard's button helpers, as a link by name (https://jellyfin.home.almofleh.dev, which
    reaches Caddy and its real certificate, and wakes a sleeping app) and, when
    the port is open to every address, by address (http://10.42.0.1:8096);
  - a form to join a Wi-Fi: it writes /etc/netplan/70-joined-<id>.yaml and hands
    over to `wifi-hotspot join`, which turns the hotspot off, tries the network,
    and brings the hotspot back (and the settings from before) if it cannot join.

It also answers the hotspot's DNS (wifi-hotspot redirects port 53 from hotspot
phones to DNS_PORT): every name is 10.42.0.1. With no internet nothing else can
be reached anyway, so the home names reach Caddy without depending on AdGuard,
and any other name, a plain-http one included, lands here: wifi-hotspot also
redirects port 80 to this page, which sends a request for any other host to
itself. Phones check for a sign-in page that way (connectivitycheck.gstatic.com
on Android), so joining the hotspot opens this page by itself.

Standard library only, so it runs on the host's own Python with nothing to
install. Installed to /usr/local/lib/wifi-hotspot/page.py and run by
wifi-hotspot-page.service; started and stopped with the hotspot.

It listens on the hotspot's address alone, and the firewall lets the hotspot's
phones in only while it runs. Containers and LXD guests on the mini can also
load the page (the firewall leaves the mini's own bridges alone), but only a
phone on the hotspot can post the join or retry forms (may_join).

A network joined here counts as home only when its "home network" box is
ticked: its name goes on HOME_LIST once the join works, and only home
networks get their devices let in to the mini's apps and Samba, and a tunnel
route (host-firewall.sh, home_net_sync.py, `wifi-hotspot is-home`).
"""

import codecs
import hashlib
import html
import ipaddress
import json
import os
import re
import socket
import struct
import shutil
import subprocess
import tempfile
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

IFACE = os.environ.get("IF", "wlp132s0f0")
ADDR = os.environ.get("HOTSPOT_ADDR", "10.42.0.1")
# 8080 is SFTPGo's.
PORT = int(os.environ.get("HOTSPOT_PAGE_PORT", "8099"))
# AdGuard holds *:53, so this listens beside it and wifi-hotspot redirects
# hotspot phones' port 53 here.
DNS_PORT = int(os.environ.get("HOTSPOT_DNS_PORT", "5300"))
# Short, so a phone that leaves the hotspot forgets these answers quickly.
DNS_TTL = 10
HOME_DOMAIN = os.environ.get("HOME_DOMAIN", "")
CADDYFILE = os.environ.get(
    "CADDYFILE", "/home/aborii/media-stack/stacks/home-domain/Caddyfile"
)
RUN_DIR = os.environ.get("RUN_DIR", "/run/wifi-hotspot")
NETPLAN_DIR = os.environ.get("NETPLAN_DIR", "/etc/netplan")
HOTSPOT = os.environ.get("HOTSPOT", "/usr/local/sbin/wifi-hotspot")
HOME_LIST = os.environ.get("HOME_LIST", "/etc/wifi-hotspot/home-networks")
HOTSPOT_NET = ipaddress.ip_network(f"{ADDR}/24", strict=False)
NETPLAN_CHECK_WAIT = 30
JOIN_UNIT = "wifi-hotspot-join"
MAX_BODY = 4096

APP_LINE = re.compile(r"^\s*import\s+app(?:_upstream_host)?\s+(\S+)\s+(\d+)\s*$")
HOST_LINE = re.compile(r"^\s*@([a-z0-9-]+)\s+host\s+([a-z0-9-]+)\.\{\$HOME_DOMAIN\}\s*$")
# A section heading in the Caddyfile: a short comment of its own ("# Libraries"),
# not a sentence of explanation.
GROUP_LINE = re.compile(r"^\s*#\s*([A-Za-z][A-Za-z &]{1,30})\s*$")


# Names a person never opens: an app's API (coming-api, aldafter-api) and the
# helpers the dashboard's buttons call. They stay in the Caddyfile, off the page.
HIDDEN_GROUPS = {"Dashboard buttons"}


def hidden_service(group, name):
    return name.endswith("-api") or group in HIDDEN_GROUPS


def load_services(caddyfile_text):
    """(group, name, port) for every service the home domain proxies, in file
    order, grouped under the Caddyfile's own section headings.

    The Caddyfile is the one list of services, so the page never drifts from
    it. The bare domain is Glance, the dashboard, on port 80.
    """
    services = [("Dashboard", "glance", 80)]
    group = "Other"
    for line in caddyfile_text.splitlines():
        g = GROUP_LINE.match(line)
        if g:
            group = g.group(1).strip()
            continue
        m = APP_LINE.match(line)
        if m and not hidden_service(group, m.group(1)):
            services.append((group, m.group(1), int(m.group(2))))
            continue
        # A site written out by hand (Coming Manager's, with its /_api path):
        # by name only, as there is no single port to link by address.
        h = HOST_LINE.match(line)
        if h and h.group(1) == h.group(2) and not hidden_service(group, h.group(1)):
            services.append((group, h.group(1), 0))
    return services


def dns_answer(query):
    """The reply to one DNS query: every name is ADDR. An A question gets that
    address; any other type (AAAA, HTTPS) gets an empty success, so a phone does
    not wait on an IPv6 address that will never come. None for anything that is
    not a plain one-question query."""
    if len(query) < 12:
        return None
    ident, flags, qdcount = struct.unpack("!HHH", query[:6])
    if flags & 0x8000 or qdcount != 1:
        return None
    pos = 12
    while True:
        if pos >= len(query):
            return None
        length = query[pos]
        if length & 0xC0:
            return None
        pos += 1 + length
        if length == 0:
            break
    if pos + 4 > len(query):
        return None
    question = query[12:pos + 4]
    qtype, qclass = struct.unpack("!HH", query[pos:pos + 4])
    answer = b""
    if qtype in (1, 255) and qclass == 1:
        answer = struct.pack("!HHHIH", 0xC00C, 1, 1, DNS_TTL, 4) + socket.inet_aton(ADDR)
    rd = flags & 0x0100
    header = struct.pack("!HHHHHH", ident, 0x8080 | rd, 1, 1 if answer else 0, 0, 0)
    return header + question + answer


def serve_dns(sock):
    while True:
        try:
            query, peer = sock.recvfrom(512)
        except OSError:
            continue
        reply = dns_answer(query)
        if reply:
            try:
                sock.sendto(reply, peer)
            except OSError:
                pass


def own_host(host_header):
    """Whether a request was meant for this page, at its one address, not for
    a site whose name the hotspot's DNS pointed here. The bare address (port
    80, redirected here) is sent on too: the join form only accepts posts from
    http://ADDR:PORT, so the page must never be shown under another origin."""
    host = (host_header or "").strip().lower()
    return host == f"{ADDR}:{PORT}"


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


def decode_ssid(text):
    """The real name behind wpa_cli's escaping: it writes non-printable bytes
    as \\xNN, a quote as \\" and a backslash as \\\\, so "café" arrives as
    caf\\xc3\\xa9. Shown and joined as is, that would be a network that does
    not exist. None for a name that is empty, all zero bytes (a hidden
    network), or not text."""
    try:
        raw = codecs.escape_decode(text.encode("ascii", "backslashreplace"))[0]
        name = raw.decode("utf-8")
    except (ValueError, UnicodeDecodeError):
        return None
    if not name.strip("\x00").strip():
        return None
    return name


def read_scan(text):
    """The networks seen before the radio became an access point, strongest
    first: (ssid, signal dBm or None, open). One entry per name, at its best
    signal. Lines are "signal<TAB>flags<TAB>ssid" (wifi-hotspot); a line with
    no tab is a bare name."""
    best = {}
    for line in text.splitlines():
        parts = line.split("\t")
        if len(parts) >= 3:
            signal, flags, ssid = parts[0], parts[1], "\t".join(parts[2:])
            try:
                level = int(signal)
            except ValueError:
                level = None
            is_open = not any(k in flags for k in ("WPA", "WEP", "SAE", "RSN"))
        else:
            ssid, level, is_open = line, None, False
        ssid = decode_ssid(ssid)
        if ssid is None:
            continue
        old = best.get(ssid)
        if old is None or (level is not None and (old[1] is None or level > old[1])):
            best[ssid] = (ssid, level, is_open)
    return sorted(best.values(), key=lambda n: (n[1] is None, -(n[1] or 0), n[0].lower()))


def signal_bars(level):
    """0 to 4 bars for a signal in dBm."""
    if level is None:
        return 0
    for bars, floor in ((4, -55), (3, -67), (2, -75), (1, -85)):
        if level >= floor:
            return bars
    return 0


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


def netplan_yaml(iface, ssid, password, hidden=False):
    """The netplan file for one network. Strings are written as JSON, which is
    valid YAML, so quotes and backslashes in a name or password stay data;
    ASCII-only, so no character YAML refuses raw (U+0080 to U+009F, U+2028)
    reaches the file: one would make netplan reject every file at boot, and
    the mini would come up with no network at all. A hidden network has to be
    asked for by name (wpa_supplicant's scan_ssid)."""
    name = json.dumps(ssid)
    lines = [
        "network:",
        "  version: 2",
        "  wifis:",
        f"    {iface}:",
        "      dhcp4: true",
        "      access-points:",
    ]
    settings = []
    if hidden:
        settings.append("          hidden: true")
    if password:
        settings.append(f"          password: {json.dumps(password)}")
    if settings:
        lines += [f"        {name}:"] + settings
    else:
        lines += [f"        {name}: {{}}"]
    return "\n".join(lines) + "\n"


def netplan_accepts(path, text):
    """Whether netplan takes every saved file with `text` in place of `path`,
    checked on copies in a scratch folder before anything is written to
    /etc/netplan: a file it refuses there makes it refuse them all, at the
    next join and at boot, and a join cut off before it could remove one
    (a power cut) would leave the mini with no network."""
    with tempfile.TemporaryDirectory(dir=RUN_DIR) as root:
        etc = os.path.join(root, "etc", "netplan")
        os.makedirs(etc)
        for entry in os.listdir(NETPLAN_DIR):
            src = os.path.join(NETPLAN_DIR, entry)
            if entry.endswith(".yaml") and src != path and os.path.isfile(src):
                shutil.copy2(src, os.path.join(etc, entry))
        fd = os.open(os.path.join(etc, os.path.basename(path)), os.O_WRONLY | os.O_CREAT, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        try:
            r = subprocess.run(["netplan", "generate", "--root-dir", root], check=False,
                               capture_output=True, text=True, timeout=NETPLAN_CHECK_WAIT)
        except (OSError, subprocess.TimeoutExpired) as e:
            print(f"netplan check could not run: {e}", flush=True)
            return False
        if r.returncode != 0:
            print(f"netplan refused the new network: {r.stderr.strip()}", flush=True)
        return r.returncode == 0


def read_home():
    """The names on HOME_LIST, as bytes (as `wifi-hotspot is-home` compares
    them; the installer writes the network's name as the radio has it). An
    unreadable list shows no box ticked; it never stops the page."""
    try:
        with open(HOME_LIST, "rb") as f:
            return {line.rstrip(b"\n") for line in f if line.rstrip(b"\n")}
    except FileNotFoundError:
        return set()
    except OSError as e:
        print(f"cannot read {HOME_LIST}: {e}", flush=True)
        return set()


def home_change_path():
    """The join's pending change to HOME_LIST: `wifi-hotspot join` applies it
    once the network answers, and drops it if not."""
    return os.path.join(RUN_DIR, "home-change")


def home_change(ssid, home, was_home):
    """What a join should do to HOME_LIST once it works, as the line
    `wifi-hotspot join` applies (b"+name", b"-name", b"=" to only create the
    list), or None for nothing. Written to HOME_CHANGE, never to the list
    itself: a join that fails must change nothing.

    The box only ever adds. It takes a network off only when it was shown
    ticked (a listed network tapped) and then unticked: a home network typed
    by name, with the box left as it starts, must never lose its place.
    With no list yet, the first join creates one, so the box means what it
    says from then on (with no list, every network counts as home)."""
    name = ssid.encode("utf-8")
    if home:
        return b"+" + name
    if was_home:
        return b"-" + name
    if not os.path.exists(HOME_LIST):
        return b"="
    return None


def joined_path(ssid):
    """One file per network name, so joining the same network again replaces
    its file instead of adding a second."""
    digest = hashlib.sha256(ssid.encode("utf-8")).hexdigest()[:12]
    return os.path.join(NETPLAN_DIR, f"70-joined-{digest}.yaml")


def write_private(path, data):
    """Write text or bytes through a temp file and rename, mode 600: netplan
    refuses files others can read, and a half-written file must never be
    picked up."""
    tmp = os.path.join(os.path.dirname(path), "." + os.path.basename(path) + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    if isinstance(data, bytes):
        with os.fdopen(fd, "wb") as f:
            f.write(data)
    else:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(data)
    os.replace(tmp, path)


def join_running():
    r = subprocess.run(
        ["systemctl", "is-active", "--quiet", JOIN_UNIT], check=False
    )
    return r.returncode == 0


def start_join(path):
    """Hand over to `wifi-hotspot join` in its own unit, so it outlives this
    page, which stops with the hotspot."""
    return run_hotspot("join", path)


def run_hotspot(*args):
    """`wifi-hotspot <args>` in the one join unit: it outlives this page, and
    a second join or retry cannot start while one runs."""
    r = subprocess.run(
        ["systemd-run", f"--unit={JOIN_UNIT}", "--collect", "--quiet", HOTSPOT, *args],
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


DARK_VARS = "--bg:#111316;--card:#1b1e23;--text:#e8eaed;--muted:#9aa1ab;--line:#2c3037;--accent:#6ea0ff;--bad:#ffb4a9;--badbg:#3a1d1a;--warn:#ffd58a;--warnbg:#3a2e12"

# Light by default; dark when the phone is dark (auto) or when chosen on the
# page (data-theme, kept in localStorage by THEME_JS).
STYLE = """
:root{--bg:#f5f6f8;--card:#fff;--text:#1b1d21;--muted:#646a73;--line:#e3e6ea;--accent:#2563eb;--bad:#b42318;--badbg:#fef3f2;--warn:#7a4b00;--warnbg:#fff4d6}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){""" + DARK_VARS + """}}
:root[data-theme=dark]{""" + DARK_VARS + """}
*{box-sizing:border-box}
header{display:flex;justify-content:space-between;align-items:flex-start;gap:1rem}
#theme{margin:0;padding:.45rem .8rem;font-size:.85rem;background:var(--card);color:var(--text);border:1px solid var(--line);white-space:nowrap}
.offline{background:var(--warnbg);color:var(--warn);border-radius:.7rem;padding:.8rem 1rem;margin:1rem 0}
.offline strong{display:block;font-size:1.05rem}
.retry{margin:.7rem 0 0}.retry button{margin:0}
.nets{display:grid;gap:.4rem;margin:.6rem 0}
.net{display:flex;align-items:center;justify-content:space-between;gap:.6rem;margin:0;padding:.6rem .8rem;text-align:left;font-weight:500;background:var(--bg);color:var(--text);border:1px solid var(--line)}
.net.picked{border-color:var(--accent);outline:2px solid var(--accent)}
.net .ssid{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.net .meta{display:flex;align-items:center;gap:.5rem;font-size:.78rem;color:var(--muted)}
.bars{display:inline-flex;align-items:flex-end;gap:2px;height:14px}
.bars i{display:block;width:4px;background:var(--line);border-radius:1px}
.bars i:nth-child(1){height:4px}.bars i:nth-child(2){height:7px}.bars i:nth-child(3){height:10px}.bars i:nth-child(4){height:14px}
.bars i.on{background:var(--accent)}
[hidden]{display:none!important}
body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--text);line-height:1.45}
main{max-width:64rem;margin:0 auto;padding:1.25rem 1rem 3rem}
header h1{font-size:1.5rem;margin:.2rem 0}
header p{margin:0;color:var(--muted)}
.note{background:var(--badbg);color:var(--bad);border-radius:.6rem;padding:.75rem 1rem;margin:1rem 0}
details.card{background:var(--card);border:1px solid var(--line);border-radius:.8rem;padding:.9rem 1rem;margin:1rem 0}
details.card summary{cursor:pointer;font-weight:600}
details.card p{color:var(--muted);margin:.6rem 0}
label{display:block;margin-top:.7rem;font-size:.9rem;color:var(--muted)}
label.check{color:var(--text)}
label.check input{width:auto;margin:0 .45rem 0 0;vertical-align:middle}
label.check span{display:block;margin:.15rem 0 0 1.6rem;font-size:.8rem;color:var(--muted)}
input{width:100%;padding:.65rem .75rem;font-size:1rem;border:1px solid var(--line);border-radius:.5rem;background:var(--bg);color:var(--text)}
button{margin-top:1rem;padding:.65rem 1.4rem;font-size:1rem;border:0;border-radius:.5rem;background:var(--accent);color:#fff;font-weight:600}
#find{margin:1rem 0 .25rem}
h2{font-size:.85rem;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:1.6rem 0 .6rem}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(10.5rem,1fr));gap:.6rem}
.svc{position:relative;display:block;background:var(--card);border:1px solid var(--line);border-radius:.7rem;padding:.75rem .85rem;color:var(--text);text-decoration:none}
.svc:hover,.svc:focus-within{border-color:var(--accent)}
.svc .name{font-weight:600;text-transform:capitalize;display:block}
.svc .main::after{content:"";position:absolute;inset:0}
.svc .main{color:inherit;text-decoration:none}
.svc .host{display:block;font-size:.78rem;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.svc .addr{position:relative;z-index:1;font-size:.78rem;color:var(--accent)}
.empty{color:var(--muted)}
.msg{max-width:32rem}
.msg a{color:var(--accent)}
"""

# In <head>, before the page paints, so a chosen theme never flashes.
THEME_HEAD_JS = """
try{var t=localStorage.getItem('theme');if(t==='dark'||t==='light')document.documentElement.dataset.theme=t;}catch(e){}
"""

PAGE_JS = """
document.getElementById('find').addEventListener('input',function(e){
  var q=e.target.value.trim().toLowerCase();
  document.querySelectorAll('section.group').forEach(function(s){
    var shown=0;
    s.querySelectorAll('.svc').forEach(function(c){
      var hit=!q||c.dataset.name.indexOf(q)>=0;c.hidden=!hit;if(hit)shown++;
    });
    s.hidden=shown===0;
  });
});
(function(){
  var b=document.getElementById('theme'),root=document.documentElement;
  var names={auto:'Theme: auto',dark:'Theme: dark',light:'Theme: light'};
  function now(){return root.dataset.theme||'auto';}
  function show(){b.textContent=names[now()];}
  b.addEventListener('click',function(){
    var next={auto:'dark',dark:'light',light:'auto'}[now()];
    if(next==='auto'){delete root.dataset.theme;}else{root.dataset.theme=next;}
    try{if(next==='auto')localStorage.removeItem('theme');else localStorage.setItem('theme',next);}catch(e){}
    show();
  });
  show();
})();
document.querySelectorAll('.net').forEach(function(n){
  n.addEventListener('click',function(){
    document.querySelectorAll('.net').forEach(function(o){o.classList.remove('picked');});
    n.classList.add('picked');
    var ssid=document.getElementById('ssid'),pw=document.getElementById('password');
    ssid.value=n.dataset.ssid;
    document.getElementById('home').checked=n.dataset.home==='1';
    document.getElementById('was_home').value=n.dataset.home;
    document.getElementById('hidden').checked=false;
    pw.placeholder=n.dataset.open==='1'?'Open network: leave empty':'';
    (n.dataset.open==='1'?ssid:pw).focus();
  });
});
"""


def render_networks(networks, home=frozenset()):
    esc = html.escape
    if not networks:
        return ('<p class="empty">No networks were seen before the hotspot started. '
                'Type the name below.</p>')
    items = []
    for ssid, level, is_open in networks:
        bars = signal_bars(level)
        lit = "".join(f'<i class="{"on" if i < bars else ""}"></i>' for i in range(4))
        tag = "open" if is_open else ""
        is_home = 1 if ssid.encode("utf-8") in home else 0
        items.append(
            f'<button type="button" class="net" data-ssid="{esc(ssid)}" data-open="{1 if is_open else 0}" data-home="{is_home}">'
            f'<span class="ssid">{esc(ssid)}</span>'
            f'<span class="meta">{tag}<span class="bars" aria-label="signal {bars} of 4">{lit}</span></span>'
            f'</button>'
        )
    return f'<div class="nets">{"".join(items)}</div>'


def render_page(services, ports, domain, networks, error, home=frozenset()):
    esc = html.escape
    # Port 80 on the hotspot is sent to this page (the sign-in redirect), so
    # the dashboard is reached by name only; port 0 marks a site with no single
    # port (by name only too).
    ports = set(ports) - {80, 0}
    groups = {}
    for group, name, port in services:
        host = domain if name == "glance" else f"{name}.{domain}"
        addr_url = f"http://{ADDR}/" if port == 80 else f"http://{ADDR}:{port}/"
        if domain:
            main_url, shown_host = f"https://{host}/", host
        elif port in ports:
            main_url, shown_host = addr_url, addr_url
        else:
            continue
        by_addr = ""
        if domain and port in ports:
            by_addr = f'<a class="addr" href="{esc(addr_url)}">by address</a>'
        groups.setdefault(group, []).append(
            f'<div class="svc" data-name="{esc(name.lower())}">'
            f'<a class="main" href="{esc(main_url)}"><span class="name">{esc(name)}</span></a>'
            f'<span class="host">{esc(shown_host)}</span>{by_addr}</div>'
        )
    sections = "".join(
        f'<section class="group"><h2>{esc(g)}</h2><div class="grid">{"".join(cards)}</div></section>'
        for g, cards in groups.items()
    ) or '<p class="empty">No services found.</p>'
    note = f'<p class="note">{esc(error)}</p>' if error else ""
    open_join = " open" if error else ""
    return f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>aboriis-mini</title><script>{THEME_HEAD_JS}</script><style>{STYLE}</style></head><body><main>
<header><h1>aboriis-mini</h1><button type="button" id="theme">Theme: auto</button></header>
<div class="offline"><strong>You're offline</strong>
This is the mini's own Wi-Fi. There is no internet here: only the mini's apps
below work. To get back online, join a Wi-Fi.
<form method="post" action="/retry" class="retry"><button type="submit">Try my saved Wi-Fi again</button></form></div>
{note}
<details class="card"{open_join}><summary>Join a Wi-Fi</summary>
<p>Tap a network the mini saw before the hotspot started, or type its name.
The hotspot turns off while the mini tries it. If it cannot join within about
two minutes, the hotspot comes back and this page says why.</p>
{render_networks(networks, home)}
<form method="post" action="/join">
<label>Network name<input id="ssid" name="ssid" required maxlength="32" autocomplete="off"></label>
<label>Password (empty for an open network)<input id="password" name="password" type="password" maxlength="64" autocomplete="off"></label>
<label class="check"><input id="home" name="home" type="checkbox" value="1"> This is my home network
<span>Everyone on it can reach the mini's apps and shared folders. Leave it off at a café or a friend's: there only ssh and Tailscale get in.</span></label>
<input id="was_home" name="was_home" type="hidden" value="">
<label class="check"><input id="hidden" name="hidden" type="checkbox" value="1"> Hidden network
<span>Only for a network that does not show its name.</span></label>
<button type="submit">Join</button>
</form></details>
<input id="find" type="search" placeholder="Find a service" autocomplete="off" aria-label="Find a service">
{sections}
</main><script>{PAGE_JS}</script></body></html>"""


def render_message(text):
    return f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>aboriis-mini</title><script>{THEME_HEAD_JS}</script><style>{STYLE}</style></head><body><main class="msg">
<header><h1>aboriis-mini</h1></header>
<p>{html.escape(text)}</p><p><a href="/">Back to the hotspot page</a></p></main></body></html>"""


class Handler(BaseHTTPRequestHandler):
    server_version = "wifi-hotspot"
    # A connection that stalls is closed rather than kept as a thread for ever.
    timeout = 10

    def send_html(self, status, body, head=False):
        data = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if not head:
            self.wfile.write(data)

    def send_to_page(self):
        """Any other site's request (its name pointed here by the hotspot's
        DNS, or port 80 redirected here) goes to this page. A phone's sign-in
        check sees the redirect and offers to open it."""
        self.send_response(302)
        self.send_header("Location", f"http://{ADDR}:{PORT}/")
        self.send_header("Content-Length", "0")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

    def do_HEAD(self):
        self.do_GET(head=True)

    def do_GET(self, head=False):
        if not own_host(self.headers.get("Host")):
            self.send_to_page()
            return
        if self.path != "/":
            self.send_html(404, render_message("Nothing here."), head)
            return
        page = render_page(
            load_services(read_text(CADDYFILE)),
            public_ports(ss_listening()),
            HOME_DOMAIN,
            read_scan(read_text(os.path.join(RUN_DIR, "scan"))),
            read_text(os.path.join(RUN_DIR, "join-error")).strip(),
            read_home(),
        )
        self.send_html(200, page, head)

    def do_POST(self):
        if not own_host(self.headers.get("Host")):
            self.send_to_page()
            return
        if self.path not in ("/join", "/retry"):
            self.send_html(404, render_message("Nothing here."))
            return
        if not may_join(self.client_address[0], self.headers.get("Origin"), self.headers.get("Referer")):
            self.send_html(403, render_message("Only a phone on the hotspot can change the Wi-Fi."))
            return
        if self.path == "/retry":
            status, message = handle_retry()
            self.send_html(status, render_message(message))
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
        status, message = handle_join(
            ssid, password, hidden="hidden" in form, home="home" in form,
            was_home=form.get("was_home", [""])[0] == "1")
        self.send_html(status, render_message(message))

    def log_message(self, fmt, *args):
        # The journal already stamps the time; the form body is never logged.
        print(f"{self.address_string()} {fmt % args}", flush=True)


def may_join(client, origin, referer):
    """Only a phone on the hotspot, from this page. Containers, LXD guests and
    devices on the cable's network can route to 10.42.0.1 too, but their source address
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


JOIN_LOCK = threading.Lock()


def handle_retry():
    """(HTTP status, message) for "try my Wi-Fi again"."""
    with JOIN_LOCK:
        if join_running():
            return 409, "The mini is already trying a network. Wait for it to finish."
        if not run_hotspot("retry"):
            return 500, "Could not start. Nothing changed."
    return 202, (
        "Trying your saved Wi-Fi. The hotspot turns off now. If a saved network "
        "answers, the mini stays on it: reach it by its usual names there. If "
        "not, the hotspot comes back in about two minutes."
    )


def handle_join(ssid, password, hidden=False, home=False, was_home=False):
    """(HTTP status, message) for one join request. One at a time: the check
    for a running join and the file writes must not interleave between two
    requests."""
    with JOIN_LOCK:
        return _handle_join(ssid, password, hidden, home, was_home)


def _handle_join(ssid, password, hidden, home, was_home):
    error = validate(ssid, password)
    if error:
        return 400, error
    # Checked before the file is written: a second network saved during a
    # running join would be applied by it without ever being tried.
    if join_running():
        return 409, "The mini is already trying a network. Wait for it to finish."
    # Hidden only when ticked: a saved hidden network means the watchdog can
    # never be sure none is in range, so it is not set behind anyone's back.
    path = joined_path(ssid)
    text = netplan_yaml(IFACE, ssid, password, hidden)
    if not netplan_accepts(path, text):
        return 400, ("The mini could not save that network: its Wi-Fi settings refused it. "
                     "Nothing changed; check the name and try again.")
    # A network joined before is kept aside, so a failed retry (a typo, out of
    # range) puts it back instead of losing it. `wifi-hotspot join` restores
    # or drops this; netplan ignores the name, as it does not end in .yaml.
    # A .bak already there is older and was last known good (a join cut off by
    # a power cut leaves the untried file beside it): keep it, never replace it
    # with the untried one.
    # The home box's change waits beside the join, applied only once the
    # network answers; written first, so one that cannot be saved leaves
    # nothing half-done.
    change = home_change(ssid, home, was_home)
    try:
        if change is None:
            if os.path.exists(home_change_path()):
                os.remove(home_change_path())
        else:
            write_private(home_change_path(), change + b"\n")
    except OSError as e:
        print(f"cannot write {home_change_path()}: {e}", flush=True)
        return 500, "Could not save whether this is a home network. Nothing changed."
    backup = path + ".bak"
    if os.path.exists(path) and not os.path.exists(backup):
        os.replace(path, backup)
    write_private(path, text)
    if not start_join(path):
        if os.path.exists(backup):
            os.replace(backup, path)
        else:
            os.remove(path)
        if os.path.exists(home_change_path()):
            os.remove(home_change_path())
        return 500, "Could not start joining. Nothing changed."
    return 202, (
        f"Joining {ssid}. The hotspot turns off now. If the mini joins, reach it "
        "by its usual names on that network. If not, the hotspot comes back in "
        "about two minutes."
    )


def start_dns():
    """The DNS answerer, or a log line: the page and its join form matter
    more, and must come up even if the port is taken."""
    try:
        dns = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        dns.bind((ADDR, DNS_PORT))
    except OSError as e:
        print(f"DNS answerer not started on {ADDR}:{DNS_PORT}: {e}", flush=True)
        return False
    threading.Thread(target=serve_dns, args=(dns,), daemon=True).start()
    return True


def main():
    start_dns()
    # One thread per connection: every app's plain http on the hotspot now
    # lands here, and one idle connection must not stall the page.
    ThreadingHTTPServer((ADDR, PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
