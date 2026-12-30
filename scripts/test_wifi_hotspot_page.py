"""Tests for the hotspot page. Standard library only:

    python3 -I scripts/test_wifi_hotspot_page.py
"""

import json
import os
import shutil
import socket
import struct
import sys
import threading
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import wifi_hotspot_page as page  # noqa: E402

import yaml  # noqa: E402  (only the tests need it: the page never parses YAML)

CADDY = """
*.{$HOME_DOMAIN} {
	# Sleeping apps' names, written by the idler page. First, so they win over
	import /idler/names*.caddy

	# Libraries
	import app jellyfin 8096
	# Automation and downloads
	import app_upstream_host qbittorrent 8200
	# import app old 1234 is a comment, not a service

	# The dashboard's buttons call these from the browser (live.js).
	import app backup 9101
	reverse_proxy 127.0.0.1:80
}
"""

SS = """LISTEN 0 4096 0.0.0.0:8096 0.0.0.0:*
LISTEN 0 4096 127.0.0.1:8200 0.0.0.0:*
LISTEN 0 4096 [::]:80 [::]:*
LISTEN 0 4096 *:443 *:*
"""


class Services(unittest.TestCase):
    def test_reads_every_app_line_and_glance_under_their_headings(self):
        # A sentence of explanation is not a heading: backup stays under the
        # heading before it.
        self.assertEqual(
            page.load_services(CADDY),
            [
                ("Dashboard", "glance", 80),
                ("Libraries", "jellyfin", 8096),
                ("Automation and downloads", "qbittorrent", 8200),
                ("Automation and downloads", "backup", 9101),
            ],
        )

    def test_real_caddyfile_every_service_has_a_heading(self):
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "stacks", "home-domain", "Caddyfile")
        with open(path, encoding="utf-8") as f:
            services = page.load_services(f.read())
        names = [n for _, n, _ in services]
        self.assertIn("jellyfin", names)
        self.assertEqual(len(names), len(set(names)))
        self.assertNotIn("Other", {g for g, _, _ in services})
        group_of = {n: g for g, n, _ in services}
        self.assertEqual(group_of["code"], "Projects")
        self.assertEqual(group_of["vault"], "Passwords and files")

    def test_real_caddyfile_apis_and_dashboard_helpers_are_off_the_page(self):
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "stacks", "home-domain", "Caddyfile")
        with open(path, encoding="utf-8") as f:
            names = {n for _, n, _ in page.load_services(f.read())}
        for gone in ("coming-api", "aldafter-api", "backup", "pcswitch", "vpnctl"):
            self.assertNotIn(gone, names)
        for kept in ("aldafter", "jellyfin", "glance", "coming"):
            self.assertIn(kept, names)

    def test_hand_written_site_listed_by_name_only(self):
        text = "\t# Projects\n\t@coming host coming.{$HOME_DOMAIN}\n\thandle @coming {\n"
        self.assertEqual(page.load_services(text)[1:], [("Projects", "coming", 0)])
        out = page.render_page([("Projects", "coming", 0)], {0, 80}, "home.example", [], "")
        self.assertIn('href="https://coming.home.example/"', out)
        self.assertNotIn("10.42.0.1:0", out)

    def test_public_ports_skip_localhost_only(self):
        self.assertEqual(page.public_ports(SS), {8096, 80, 443})


class Validate(unittest.TestCase):
    def test_accepts_normal(self):
        self.assertIsNone(page.validate("SAWAMEDIA", "longenough"))

    def test_open_network(self):
        self.assertIsNone(page.validate("Cafe", ""))

    def test_hex_key(self):
        self.assertIsNone(page.validate("Cafe", "a" * 64))

    def test_rejects_short_password(self):
        self.assertIsNotNone(page.validate("Cafe", "1234567"))

    def test_rejects_64_non_hex(self):
        self.assertIsNotNone(page.validate("Cafe", "z" * 64))

    def test_rejects_empty_and_long_names(self):
        self.assertIsNotNone(page.validate("", "longenough"))
        self.assertIsNotNone(page.validate("x" * 33, "longenough"))

    def test_name_limit_is_bytes(self):
        self.assertIsNotNone(page.validate("é" * 17, "longenough"))
        self.assertIsNone(page.validate("é" * 16, "longenough"))

    def test_rejects_control_characters(self):
        self.assertIsNotNone(page.validate("Cafe\nnetwork:", "longenough"))
        self.assertIsNotNone(page.validate("Cafe", "longenough\n"))


class NetplanFile(unittest.TestCase):
    def parse(self, ssid, password):
        return yaml.safe_load(page.netplan_yaml("wlan", ssid, password))

    def test_hostile_name_and_password_stay_data(self):
        ssid = 'x": {}\n        evil'.replace("\n", "")  # quotes and braces, no newline
        password = 'p"a\\s: s{}#w'
        doc = self.parse(ssid, password)
        aps = doc["network"]["wifis"]["wlan"]["access-points"]
        self.assertEqual(list(aps), [ssid])
        self.assertEqual(aps[ssid], {"password": password})

    def test_unicode_name_kept_exactly(self):
        doc = self.parse("مقهى ☕", "longenough")
        self.assertIn("مقهى ☕", doc["network"]["wifis"]["wlan"]["access-points"])

    def test_open_network(self):
        doc = self.parse("Cafe", "")
        self.assertEqual(doc["network"]["wifis"]["wlan"]["access-points"], {"Cafe": {}})

    def test_dhcp(self):
        self.assertTrue(self.parse("Cafe", "longenough")["network"]["wifis"]["wlan"]["dhcp4"])

    def test_join_script_can_read_the_name_back(self):
        # wifi-hotspot join takes the name from the access-point line for its
        # error message; keep the two formats in step.
        text = page.netplan_yaml("wlan", 'Cafe "5G"', "longenough")
        self.assertIn('        "Cafe \\"5G\\"":\n', text)
        text = page.netplan_yaml("wlan", "Open", "")
        self.assertIn('        "Open": {}\n', text)


class OddNames(unittest.TestCase):
    """Characters YAML refuses raw: one in a saved file made netplan refuse
    every file, so a join cut off before it removed it left no network."""

    NAMES = ("caf\u0080e", "caf\u0085e", "a\u2028b", "a\u2029b", "\u009fx")

    def test_validate_still_lets_them_through_and_the_file_stays_ascii(self):
        for name in self.NAMES:
            self.assertIsNone(page.validate(name, "password1"))
            text = page.netplan_yaml("wlan", name, "password1")
            self.assertTrue(text.isascii(), name)
            doc = yaml.safe_load(text)
            self.assertIn(name, doc["network"]["wifis"]["wlan"]["access-points"])


@unittest.skipUnless(shutil.which("netplan"), "netplan is not installed")
class NetplanCheck(unittest.TestCase):
    """netplan_accepts with the real netplan, on copies in a scratch folder."""

    def setUp(self):
        self.etc = tempfile.TemporaryDirectory()
        self.run = tempfile.TemporaryDirectory()
        for name, value in (("NETPLAN_DIR", self.etc.name), ("RUN_DIR", self.run.name)):
            patcher = mock.patch.object(page, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.addCleanup(self.etc.cleanup)
        self.addCleanup(self.run.cleanup)
        page.write_private(os.path.join(self.etc.name, "00-home.yaml"),
                           page.netplan_yaml("wlp132s0f0", "Home", "password1"))

    def test_a_safe_file_passes(self):
        path = page.joined_path("caf\u0085e")
        self.assertTrue(page.netplan_accepts(path, page.netplan_yaml("wlp132s0f0", "caf\u0085e", "password1")))

    def test_the_old_raw_form_is_refused(self):
        path = page.joined_path("caf\u0080e")
        raw = page.netplan_yaml("wlp132s0f0", "x", "password1").replace('"x"', '"caf\u0080e"')
        self.assertFalse(page.netplan_accepts(path, raw))

    def test_nothing_is_written_to_the_real_folder_and_no_scratch_left(self):
        path = page.joined_path("Cafe")
        page.netplan_accepts(path, page.netplan_yaml("wlp132s0f0", "Cafe", "password1"))
        self.assertEqual(os.listdir(self.etc.name), ["00-home.yaml"])
        self.assertEqual(os.listdir(self.run.name), [])

    def test_a_broken_file_already_there_is_caught_too(self):
        with open(os.path.join(self.etc.name, "70-joined-bad.yaml"), "w") as f:
            f.write("network: [\n")
        self.assertFalse(page.netplan_accepts(page.joined_path("Cafe"),
                                              page.netplan_yaml("wlp132s0f0", "Cafe", "password1")))


class Files(unittest.TestCase):
    def test_same_name_same_file(self):
        self.assertEqual(page.joined_path("A"), page.joined_path("A"))
        self.assertNotEqual(page.joined_path("A"), page.joined_path("B"))
        self.assertRegex(os.path.basename(page.joined_path("A")), r"^70-joined-[0-9a-f]{12}\.yaml$")

    def test_write_private_mode_600_no_temp_left(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "70-joined-x.yaml")
            page.write_private(p, "a")
            page.write_private(p, "b")
            self.assertEqual(oct(os.stat(p).st_mode & 0o777), "0o600")
            with open(p) as f:
                self.assertEqual(f.read(), "b")
            self.assertEqual(os.listdir(d), ["70-joined-x.yaml"])


class Render(unittest.TestCase):
    def test_scanned_names_are_escaped(self):
        nets = [('<script>alert(1)</script>"', -50, False)]
        out = page.render_page([], set(), "home.example", nets, "")
        self.assertNotIn("<script>alert", out)
        self.assertIn("&lt;script&gt;", out)
        self.assertIn('data-ssid="&lt;script&gt;alert(1)&lt;/script&gt;&quot;"', out)

    def test_networks_listed_as_buttons_to_tap(self):
        nets = [("Home", -48, False), ("Cafe", -80, True)]
        out = page.render_page([], set(), "d", nets, "")
        self.assertIn('class="net" data-ssid="Home" data-open="0"', out)
        self.assertIn('class="net" data-ssid="Cafe" data-open="1"', out)
        self.assertLess(out.index('data-ssid="Home"'), out.index('data-ssid="Cafe"'))
        self.assertIn('aria-label="signal 4 of 4"', out)
        self.assertIn('aria-label="signal 1 of 4"', out)

    def test_no_networks_says_type_the_name(self):
        self.assertIn("Type the name below", page.render_page([], set(), "d", [], ""))

    def test_home_and_hidden_boxes_start_unticked(self):
        out = page.render_page([], set(), "d", [], "")
        self.assertIn('<input id="home" name="home" type="checkbox" value="1">', out)
        self.assertIn('<input id="hidden" name="hidden" type="checkbox" value="1">', out)
        self.assertIn("This is my home network", out)

    def test_a_network_already_home_is_marked_so_tapping_ticks_the_box(self):
        nets = [("Home", -48, False), ("Cafe", -80, True)]
        out = page.render_page([], set(), "d", nets, "", {b"Home"})
        self.assertIn('data-ssid="Home" data-open="0" data-home="1"', out)
        self.assertIn('data-ssid="Cafe" data-open="1" data-home="0"', out)
        self.assertIn("getElementById('home').checked=n.dataset.home==='1'", out)
        # Tapping records whether it was shown as home, so only an untick of a
        # ticked box takes a network off.
        self.assertIn("getElementById('was_home').value=n.dataset.home", out)
        self.assertIn('<input id="was_home" name="was_home" type="hidden" value="">', out)

    def test_offline_note_and_theme_switch(self):
        out = page.render_page([], set(), "d", [], "")
        self.assertIn("You're offline", out)
        self.assertIn('id="theme"', out)
        self.assertIn(":root[data-theme=dark]", out)
        self.assertIn("localStorage.getItem('theme')", out.split("</head>")[0])

    def test_error_is_escaped(self):
        out = page.render_page([], set(), "d", [], "Could not join <b>x</b>")
        self.assertIn("Could not join &lt;b&gt;x&lt;/b&gt;", out)

    SERVICES = [("Dashboard", "glance", 80), ("Libraries", "jellyfin", 8096),
                ("Automation", "qbittorrent", 8200)]

    def test_links_by_name_first_and_address_when_open(self):
        out = page.render_page(self.SERVICES, {80, 8096}, "home.example", [], "")
        self.assertIn('href="https://home.example/"', out)
        self.assertIn('href="https://jellyfin.home.example/"', out)
        self.assertIn('href="https://qbittorrent.home.example/"', out)
        self.assertIn('href="http://10.42.0.1:8096/"', out)
        self.assertNotIn("10.42.0.1:8200", out)

    def test_dashboard_never_by_address(self):
        # Port 80 on the hotspot goes to the sign-in redirect, not to Glance.
        out = page.render_page(self.SERVICES, {80, 8096}, "home.example", [], "")
        self.assertNotIn('href="http://10.42.0.1/"', out)

    def test_grouped_under_headings(self):
        out = page.render_page(self.SERVICES, set(), "home.example", [], "")
        self.assertLess(out.index(">Dashboard<"), out.index(">Libraries<"))
        self.assertLess(out.index(">Libraries<"), out.index("jellyfin.home.example"))

    def test_no_domain_address_links_only_for_open_ports(self):
        out = page.render_page(self.SERVICES, {8096}, "", [], "")
        self.assertIn('href="http://10.42.0.1:8096/"', out)
        self.assertNotIn("qbittorrent", out)

    def test_join_form_opens_when_there_is_an_error(self):
        self.assertIn("<details class=\"card\" open>", page.render_page([], set(), "d", [], "Could not join X."))
        self.assertIn("<details class=\"card\">", page.render_page([], set(), "d", [], ""))

    def test_read_scan_strongest_first_one_per_name(self):
        text = ("-70\t[WPA2-PSK-CCMP][ESS]\tHome\n"
                "-45\t[WPA2-PSK-CCMP][ESS]\tHome\n"
                "-60\t[ESS]\tCafe\n"
                "-80\t[WPA2-PSK-CCMP][ESS]\t\n"
                "\n")
        self.assertEqual(page.read_scan(text), [("Home", -45, False), ("Cafe", -60, True)])

    def test_read_scan_old_bare_names(self):
        self.assertEqual(page.read_scan("B\n\nA\nB\n  \n"), [("A", None, False), ("B", None, False)])

    def test_read_scan_decodes_wpa_cli_escapes(self):
        # wpa_cli writes non-printable bytes as \xNN, a quote as \" and a
        # backslash as \\: the page shows and joins the real name.
        text = ("-50\t[WPA2-PSK-CCMP][ESS]\tcaf\\xc3\\xa9\n"
                "-60\t[WPA2-PSK-CCMP][ESS]\t\\xd9\\x85\\xd9\\x82\\xd9\\x87\\xd9\\x89\n"
                "-70\t[ESS]\tq\\\"x\\\\y\n")
        names = [n for n, _, _ in page.read_scan(text)]
        self.assertEqual(names, ["café", "مقهى", 'q"x\\y'])

    def test_read_scan_drops_hidden_and_broken_names(self):
        text = ("-50\t[ESS]\t\\x00\\x00\\x00\n"
                "-50\t[ESS]\t\\xff\\xfe\n"
                "-50\t[ESS]\tbad\\x\n"
                "-50\t[ESS]\tok\n")
        self.assertEqual(page.read_scan(text), [("ok", -50, True)])

    def test_decoded_name_joins_as_the_real_network(self):
        (name, _, _), = page.read_scan("-50\t[WPA2-PSK-CCMP][ESS]\tcaf\\xc3\\xa9\n")
        self.assertIsNone(page.validate(name, "longenough"))
        doc = yaml.safe_load(page.netplan_yaml("wlan", name, "longenough"))
        self.assertIn("café", doc["network"]["wifis"]["wlan"]["access-points"])

    def test_signal_bars(self):
        self.assertEqual([page.signal_bars(x) for x in (-40, -60, -70, -80, -95, None)], [4, 3, 2, 1, 0, 0])


def dns_query(name, qtype=1, ident=0x1234, flags=0x0100):
    q = struct.pack("!HHHHHH", ident, flags, 1, 0, 0, 0)
    for label in name.split("."):
        q += bytes([len(label)]) + label.encode()
    return q + b"\x00" + struct.pack("!HH", qtype, 1)


class Dns(unittest.TestCase):
    def test_any_name_is_the_hotspot(self):
        for name in ("jellyfin.home.almofleh.dev", "google.com", "connectivitycheck.gstatic.com"):
            reply = page.dns_answer(dns_query(name))
            ident, flags, qd, an = struct.unpack("!HHHH", reply[:8])
            self.assertEqual((ident, qd, an), (0x1234, 1, 1), name)
            self.assertTrue(flags & 0x8000)
            self.assertEqual(flags & 0x000F, 0)
            self.assertEqual(reply[-4:], socket.inet_aton("10.42.0.1"))

    def test_question_echoed(self):
        q = dns_query("google.com")
        self.assertEqual(page.dns_answer(q)[12:len(q)], q[12:])

    def test_ipv6_and_others_get_an_empty_success(self):
        for qtype in (28, 65):
            reply = page.dns_answer(dns_query("google.com", qtype))
            _, flags, _, an = struct.unpack("!HHHH", reply[:8])
            self.assertEqual((an, flags & 0x000F), (0, 0))

    def test_garbage_is_ignored(self):
        self.assertIsNone(page.dns_answer(b""))
        self.assertIsNone(page.dns_answer(b"\x00" * 11))
        self.assertIsNone(page.dns_answer(dns_query("a.b", flags=0x8000)))  # a reply, not a query
        self.assertIsNone(page.dns_answer(dns_query("a.b")[:-3]))  # cut short
        bad = struct.pack("!HHHHHH", 1, 0, 1, 0, 0, 0) + b"\xc0\x0c" + struct.pack("!HH", 1, 1)
        self.assertIsNone(page.dns_answer(bad))  # a pointer in a question
        endless = struct.pack("!HHHHHH", 1, 0, 1, 0, 0, 0) + b"\x3f" + b"a" * 20
        self.assertIsNone(page.dns_answer(endless))


class Redirect(unittest.TestCase):
    def test_own_host(self):
        self.assertTrue(page.own_host("10.42.0.1:8099"))
        for other in ("connectivitycheck.gstatic.com", "google.com", "home.almofleh.dev", "", None):
            self.assertFalse(page.own_host(other), other)

    def test_bare_address_is_sent_to_the_one_origin_the_join_form_accepts(self):
        # http://10.42.0.1/ reaches the page through the port-80 redirect; shown
        # there, its join form would post with Origin http://10.42.0.1 and be
        # refused.
        self.assertFalse(page.own_host("10.42.0.1"))
        self.assertFalse(page.may_join("10.42.0.57", "http://10.42.0.1", None))


class LiveServer(unittest.TestCase):
    """The real handler on 127.0.0.1, an unused port."""

    def setUp(self):
        addr = mock.patch.object(page, "ADDR", "127.0.0.1")
        addr.start()
        self.addCleanup(addr.stop)
        self.server = page.ThreadingHTTPServer(("127.0.0.1", 0), page.Handler)
        self.addCleanup(self.server.server_close)
        self.port = self.server.server_address[1]
        port = mock.patch.object(page, "PORT", self.port)
        port.start()
        self.addCleanup(port.stop)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.shutdown)

    def request(self, method, host):
        import http.client
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        c.request(method, "/", headers={"Host": host})
        r = c.getresponse()
        body = r.read()
        c.close()
        return r.status, r.getheader("Location"), body

    def test_bare_address_redirects_to_the_page(self):
        status, location, _ = self.request("GET", "127.0.0.1")
        self.assertEqual((status, location), (302, f"http://127.0.0.1:{self.port}/"))

    def test_other_site_redirects_to_the_page(self):
        status, location, _ = self.request("GET", "connectivitycheck.gstatic.com")
        self.assertEqual((status, location), (302, f"http://127.0.0.1:{self.port}/"))

    def test_head_on_its_own_address_does_not_loop(self):
        with mock.patch.object(page, "ss_listening", return_value=""):
            status, location, body = self.request("HEAD", f"127.0.0.1:{self.port}")
        self.assertEqual((status, location, body), (200, None, b""))

    def test_an_idle_connection_does_not_stall_the_page(self):
        idle = socket.create_connection(("127.0.0.1", self.port))
        try:
            with mock.patch.object(page, "ss_listening", return_value=""):
                status, _, _ = self.request("GET", f"127.0.0.1:{self.port}")
            self.assertEqual(status, 200)
        finally:
            idle.close()


class DnsStart(unittest.TestCase):
    def test_port_taken_keeps_the_page_going(self):
        taken = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        taken.bind(("127.0.0.1", 0))
        try:
            with mock.patch.object(page, "ADDR", "127.0.0.1"), \
                 mock.patch.object(page, "DNS_PORT", taken.getsockname()[1]):
                self.assertFalse(page.start_dns())
        finally:
            taken.close()


class MayJoin(unittest.TestCase):
    OWN = "http://10.42.0.1:8099"

    def test_phone_on_the_hotspot(self):
        self.assertTrue(page.may_join("10.42.0.57", self.OWN, self.OWN + "/"))
        self.assertTrue(page.may_join("10.42.0.57", None, None))

    def test_not_from_a_container_lxd_or_the_cable(self):
        for addr in ("172.28.10.5", "10.217.4.20", "10.10.10.1", "127.0.0.1", "100.70.1.2"):
            self.assertFalse(page.may_join(addr, None, None), addr)

    def test_not_from_the_mini_itself(self):
        self.assertFalse(page.may_join("10.42.0.1", None, None))

    def test_not_from_another_site(self):
        self.assertFalse(page.may_join("10.42.0.57", "https://evil.example", None))
        self.assertFalse(page.may_join("10.42.0.57", None, "https://evil.example/x"))
        self.assertFalse(page.may_join("10.42.0.57", "null", None))

    def test_garbage_address(self):
        self.assertFalse(page.may_join("not-an-ip", None, None))


class Retry(unittest.TestCase):
    def test_button_on_the_page(self):
        out = page.render_page([], set(), "d", [], "")
        self.assertIn('<form method="post" action="/retry"', out)
        self.assertIn("Try my saved Wi-Fi again", out)

    def test_retry_starts_in_the_join_unit(self):
        with mock.patch.object(page, "join_running", return_value=False), \
             mock.patch.object(page.subprocess, "run") as run:
            run.return_value.returncode = 0
            status, _ = page.handle_retry()
        self.assertEqual(status, 202)
        args = run.call_args[0][0]
        self.assertEqual(args[:2], ["systemd-run", f"--unit={page.JOIN_UNIT}"])
        self.assertEqual(args[-2:], [page.HOTSPOT, "retry"])

    def test_retry_refused_while_a_join_runs(self):
        with mock.patch.object(page, "join_running", return_value=True), \
             mock.patch.object(page, "run_hotspot") as run:
            status, _ = page.handle_retry()
        self.assertEqual(status, 409)
        run.assert_not_called()

    def test_retry_that_cannot_start(self):
        with mock.patch.object(page, "join_running", return_value=False), \
             mock.patch.object(page, "run_hotspot", return_value=False):
            self.assertEqual(page.handle_retry()[0], 500)


class RetryLive(unittest.TestCase):
    """The /retry form through the real handler: only from a hotspot phone."""

    def setUp(self):
        addr = mock.patch.object(page, "ADDR", "127.0.0.1")
        addr.start()
        self.addCleanup(addr.stop)
        self.server = page.ThreadingHTTPServer(("127.0.0.1", 0), page.Handler)
        self.addCleanup(self.server.server_close)
        self.port = self.server.server_address[1]
        port = mock.patch.object(page, "PORT", self.port)
        port.start()
        self.addCleanup(port.stop)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.shutdown)

    def post(self):
        import http.client
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        c.request("POST", "/retry", body="", headers={"Host": f"127.0.0.1:{self.port}", "Content-Length": "0"})
        r = c.getresponse()
        r.read()
        c.close()
        return r.status

    def test_not_from_the_hotspot_is_refused(self):
        # 127.0.0.1 is not a hotspot lease (the hotspot net is ADDR/24 with ADDR
        # itself refused), so this is the container or cable case.
        with mock.patch.object(page, "run_hotspot") as run:
            self.assertEqual(self.post(), 403)
        run.assert_not_called()


class Join(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.run_dir = tempfile.TemporaryDirectory()
        self.home_list = os.path.join(self.run_dir.name, "home-networks")
        for name, value in (("NETPLAN_DIR", self.dir.name), ("RUN_DIR", self.run_dir.name),
                            ("HOME_LIST", self.home_list)):
            patcher = mock.patch.object(page, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        # netplan's own check is tested on its own (NetplanCheck).
        patcher = mock.patch.object(page, "netplan_accepts", return_value=True)
        self.accepts = patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self.dir.cleanup)
        self.addCleanup(self.run_dir.cleanup)

    def files(self):
        return os.listdir(self.dir.name)

    def home(self):
        try:
            with open(self.home_list, "rb") as f:
                return f.read()
        except FileNotFoundError:
            return None

    def join(self, ssid, password="longenough", started=True, **kw):
        with mock.patch.object(page, "join_running", return_value=False), \
             mock.patch.object(page, "start_join", return_value=started):
            return page.handle_join(ssid, password, **kw)

    def test_a_refused_network_writes_nothing(self):
        self.accepts.return_value = False
        status, message = self.join("Cafe")
        self.assertEqual(status, 400)
        self.assertIn("could not save", message)
        self.assertEqual(self.files(), [])

    def change(self):
        try:
            with open(os.path.join(self.run_dir.name, "home-change"), "rb") as f:
                return f.read()
        except FileNotFoundError:
            return None

    def listed(self, *names):
        with open(self.home_list, "wb") as f:
            f.write(b"".join(n + b"\n" for n in names))

    def test_the_list_itself_is_never_written_by_the_page(self):
        # Only once the join works (wifi-hotspot join applies the change): a
        # failed try must change nothing.
        self.listed(b"Home")
        self.join("Flat 2", home=True)
        self.assertEqual(self.home(), b"Home\n")
        self.assertEqual(self.change(), b"+Flat 2\n")

    def test_a_typed_home_name_with_the_box_as_it_starts_keeps_its_place(self):
        # The router was down, so home was not in the scan, and was typed.
        self.listed(b"Home")
        self.join("Home")
        self.assertIsNone(self.change())
        self.assertEqual(self.home(), b"Home\n")

    def test_a_home_network_tapped_then_unticked_is_taken_off(self):
        self.listed(b"Cafe", b"Home")
        self.join("Cafe", was_home=True)
        self.assertEqual(self.change(), b"-Cafe\n")

    def test_with_no_list_the_first_join_makes_one(self):
        # So the box means what it says from then on.
        self.join("Cafe")
        self.assertEqual(self.change(), b"=\n")

    def test_a_stale_change_from_before_goes(self):
        self.listed(b"Home")
        with open(os.path.join(self.run_dir.name, "home-change"), "wb") as f:
            f.write(b"+Old\n")
        self.join("Cafe")
        self.assertIsNone(self.change())

    def test_the_change_goes_when_the_join_cannot_start(self):
        status, _ = self.join("Cafe", home=True, started=False)
        self.assertEqual(status, 500)
        self.assertIsNone(self.change())

    def test_a_change_that_cannot_be_written_changes_nothing(self):
        os.mkdir(os.path.join(self.run_dir.name, "home-change"))  # a folder where the file goes
        status, _ = self.join("Cafe", home=True)
        self.assertEqual(status, 500)
        self.assertEqual(self.files(), [])

    def saved(self, ssid):
        with open(page.joined_path(ssid)) as f:
            return yaml.safe_load(f)["network"]["wifis"]["wlp132s0f0"]["access-points"][ssid]

    def test_hidden_box_saves_it_as_hidden(self):
        self.join("Secret", hidden=True)
        self.assertEqual(self.saved("Secret"), {"hidden": True, "password": "longenough"})

    def test_hidden_only_when_ticked(self):
        # A saved hidden network keeps the watchdog from being sure none is in
        # range, so a typed name the radio did not see is not made hidden.
        with open(os.path.join(self.run_dir.name, "scan"), "w") as f:
            f.write("-50\t[WPA2]\tSeen\n")
        self.join("Unseen")
        self.join("Typed")
        self.assertNotIn("hidden", self.saved("Unseen"))
        self.assertNotIn("hidden", self.saved("Typed"))

    def test_invalid_writes_nothing(self):
        with mock.patch.object(page, "start_join") as start:
            status, _ = page.handle_join("Cafe", "short")
        self.assertEqual(status, 400)
        self.assertEqual(self.files(), [])
        start.assert_not_called()

    def test_second_join_while_one_runs_writes_nothing(self):
        with mock.patch.object(page, "join_running", return_value=True), \
             mock.patch.object(page, "start_join") as start:
            status, _ = page.handle_join("Other", "longenough")
        self.assertEqual(status, 409)
        self.assertEqual(self.files(), [])
        start.assert_not_called()

    def test_join_writes_file_and_starts(self):
        with mock.patch.object(page, "join_running", return_value=False), \
             mock.patch.object(page, "start_join", return_value=True) as start:
            status, _ = page.handle_join("Cafe", "longenough")
        self.assertEqual(status, 202)
        path = page.joined_path("Cafe")
        start.assert_called_once_with(path)
        self.assertEqual(self.files(), [os.path.basename(path)])

    def test_rejoin_keeps_the_old_file_aside(self):
        path = page.joined_path("Cafe")
        with open(path, "w") as f:
            f.write("old")
        with mock.patch.object(page, "join_running", return_value=False), \
             mock.patch.object(page, "start_join", return_value=True):
            page.handle_join("Cafe", "longenough")
        with open(path + ".bak") as f:
            self.assertEqual(f.read(), "old")
        with open(path) as f:
            self.assertIn("longenough", f.read())

    def test_rejoin_after_a_cut_off_join_keeps_the_older_backup(self):
        # A power cut mid-join leaves the untried file beside the last good one.
        path = page.joined_path("Cafe")
        with open(path, "w") as f:
            f.write("untried")
        with open(path + ".bak", "w") as f:
            f.write("last good")
        with mock.patch.object(page, "join_running", return_value=False), \
             mock.patch.object(page, "start_join", return_value=True):
            page.handle_join("Cafe", "longenough")
        with open(path + ".bak") as f:
            self.assertEqual(f.read(), "last good")

    def test_rejoin_that_cannot_start_puts_the_old_file_back(self):
        path = page.joined_path("Cafe")
        with open(path, "w") as f:
            f.write("old")
        with mock.patch.object(page, "join_running", return_value=False), \
             mock.patch.object(page, "start_join", return_value=False):
            page.handle_join("Cafe", "longenough")
        with open(path) as f:
            self.assertEqual(f.read(), "old")
        self.assertEqual(self.files(), [os.path.basename(path)])

    def test_join_that_cannot_start_leaves_nothing(self):
        with mock.patch.object(page, "join_running", return_value=False), \
             mock.patch.object(page, "start_join", return_value=False):
            status, _ = page.handle_join("Cafe", "longenough")
        self.assertEqual(status, 500)
        self.assertEqual(self.files(), [])


if __name__ == "__main__":
    unittest.main()
