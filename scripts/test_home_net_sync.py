"""Tests for home_net_sync. Standard library only, no network:

    python3 -I scripts/test_home_net_sync.py
"""

import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import home_net_sync as hns  # noqa: E402

ADDR = "7: wlp132s0f0    inet 192.168.71.182/24 metric 600 brd 192.168.71.255 scope global dynamic wlp132s0f0\\       valid_lft 3600sec"
ROUTE = "default via 192.168.71.1 proto dhcp src 192.168.71.182 metric 600"
ENV = 'X=1\nCLOUDFLARE_API_TOKEN="tok"\nHOME_DOMAIN=home.example.dev\nTELEGRAM_BOT_TOKEN=bot\nTELEGRAM_CHAT_ID=-100\n'


class Fake:
    """Stands in for every command and HTTP call; records what ran."""

    def __init__(self, ts_routes=None, tunnel_routes=None, dns_content="192.168.70.240",
                 mounted=True, fail=(), firewall_off=False, disk=None, device=None,
                 docker=True, home=0, addr=None, route=None, ssid=b"Flat 2",
                 wired_addr="", wired_route=""):
        self.calls = []
        self.ssid = ssid
        # The cable to the router: unplugged (no address, no route) unless set.
        self.wired_addr = wired_addr
        self.wired_route = wired_route
        # wifi-hotspot is-home's exit: 0 home, 1 another network, 2 cannot tell.
        self.home = home
        self.addr = ADDR if addr is None else addr
        self.route = ROUTE if route is None else route
        self.firewall_off = firewall_off
        self.ts_routes = ts_routes or ["192.168.70.0/24"]
        self.tunnel = tunnel_routes if tunnel_routes is not None else ["192.168.70.0/24"]
        self.dns = {"home.example.dev": dns_content, "*.home.example.dev": dns_content}
        # disk: "ok", "dead" (pulled out while mounted) or "missing".
        self.disk = disk or ("ok" if mounted else "missing")
        self.device = device if device is not None else self.disk == "ok"
        self.docker = docker
        self.docker_comes_up = True
        self.stacked = False
        self.jobs = ""
        self.units = {"docker.service": "enabled", "media-stack-backup-trigger.path": "enabled",
                      "nmbd.service": "enabled", "smbd.service": "enabled",
                      "media-stack-immich-backup.service": "static"}
        self.fail = set(fail)
        self.patches = []

    def run(self, cmd, timeout=None):
        self.calls.append(cmd)
        line = " ".join(cmd)
        for f in self.fail:
            if f in line:
                return 1, ""
        if cmd[:4] == ["ip", "-4", "-o", "addr"]:
            return 0, self.wired_addr if cmd[-1] == "enp131s0" else self.addr
        if cmd[:4] == ["ip", "-4", "route", "show"]:
            return 0, self.wired_route if cmd[-1] == "enp131s0" else self.route
        if cmd[-1:] == ["current-ssid"]:
            return 0, "Flat 2"
        if cmd[:3] == ["tailscale", "debug", "prefs"]:
            return 0, json.dumps({"AdvertiseRoutes": self.ts_routes})
        if cmd[:2] == ["tailscale", "set"]:
            self.ts_routes = cmd[2].split("=", 1)[1].split(",")
            return 0, ""
        if cmd[:2] == ["systemctl", "is-enabled"]:
            if cmd[2] == "media-stack-firewall.service":
                return (1 if self.firewall_off else 0), ("disabled" if self.firewall_off else "enabled")
            state = self.units.get(cmd[2], "disabled")
            return (0 if state == "enabled" else 1), state
        if cmd[:3] == ["systemctl", "show", "-p"]:
            return 0, " ".join(self.units)
        if cmd[:2] == ["systemctl", "list-jobs"]:
            return 0, self.jobs
        if cmd[:3] == ["systemctl", "is-active", "srv-storage.mount"]:
            return 0, "active" if self.disk == "ok" else "inactive"
        if "show" in cmd and "route" in cmd:
            return 0, json.dumps([{"network": n, "tunnel_name": "home-mini"} for n in self.tunnel])
        if "add" in cmd and "route" in cmd:
            self.tunnel.append(cmd[-2])
            return 0, ""
        if "delete" in cmd and "route" in cmd:
            self.tunnel.remove(cmd[-1])
            return 0, ""
        if cmd[0] == "findmnt":
            if self.disk == "missing":
                return 1, ""
            if self.disk == "dead":
                return 0, os.path.join(self.dir.name, "sda1") + " rw,noatime,shutdown"
            top = os.path.join(self.dir.name, "sdb1") + " rw,noatime"
            if self.stacked:
                return 0, os.path.join(self.dir.name, "sda1") + " rw,noatime,shutdown\n" + top
            return 0, top
        if cmd[0] == "umount":
            if self.disk == "dead":
                self.disk = "missing"
            return 0, ""
        if cmd[:3] == ["systemctl", "start", "srv-storage.mount"]:
            if self.disk == "missing" and self.device:
                self.disk = "ok"
                return 0, ""
            return 1, ""
        if cmd[:3] == ["systemctl", "is-active", "--quiet"]:
            return (0 if self.docker else 3), ""
        if cmd[:3] == ["systemctl", "start", "--no-block"]:
            if "docker.service" in cmd and self.docker_comes_up:
                self.docker = True
            return 0, ""
        if cmd[0] == "env":
            return 0, ""
        return 0, ""

    def http(self, method, url, token, body=None):
        self.calls.append([method, url])
        if "dns_records" in " ".join(self.fail) and "dns_records" in url:
            return 500, None
        if "/zones?name=" in url:
            return 200, {"result": [{"id": "z1"}]}
        if method == "GET" and "dns_records" in url:
            name = url.split("name=")[1].replace("%2A", "*")
            return 200, {"result": [{"id": name, "content": self.dns[name]}]}
        if method == "PATCH":
            name = url.rsplit("/", 1)[1].replace("%2A", "*")
            self.dns[name] = body["content"]
            return 200, {"success": True}
        return 404, None

    def __enter__(self):
        self.dir = tempfile.TemporaryDirectory()
        fw = os.path.join(self.dir.name, "firewall")
        with open(fw, "w") as f:
            f.write("#!/bin/sh\n")
        os.chmod(fw, 0o755)
        storage = os.path.join(self.dir.name, "storage")
        by_uuid = os.path.join(self.dir.name, "by-uuid")
        os.makedirs(storage)
        os.makedirs(by_uuid)
        open(os.path.join(self.dir.name, "sdb1"), "w").close()
        if self.device:
            open(os.path.join(by_uuid, "11e8"), "w").close()
        fstab = os.path.join(self.dir.name, "fstab")
        with open(fstab, "w") as f:
            f.write("# comment\nUUID=aaaa / ext4 defaults 0 1\n"
                    f"UUID=11e8  {storage}  ext4  defaults,nofail  0  2\n")
        for name, value in (("run", self.run), ("http", self.http),
                            ("is_home", lambda: self.home != 1),
                            ("current_ssid_bytes", lambda: self.ssid),
                            ("STORAGE", storage), ("FSTAB", fstab), ("BY_UUID", by_uuid),
                            ("telegram", mock.Mock(return_value=True)),
                            ("HOTSPOT_ACTIVE", os.path.join(self.dir.name, "active")),
                            ("BOOT_ID_FILE", os.path.join(self.dir.name, "boot")),
                            ("FIREWALL", fw)):
            p = mock.patch.object(hns, name, value)
            p.start()
            self.patches.append(p)
        with open(os.path.join(self.dir.name, "boot"), "w") as f:
            f.write("boot-1\n")
        return self

    def __exit__(self, *exc):
        for p in self.patches:
            p.stop()
        self.dir.cleanup()

    def ran(self, *words):
        return any(all(w in " ".join(c) for w in words) for c in self.calls)


class HomeNetwork(unittest.TestCase):
    def test_reads_address_and_subnet(self):
        self.assertEqual(hns.home_network(ADDR, ROUTE), ("192.168.71.182", "192.168.71.0/24"))

    def test_no_default_route_is_no_network(self):
        self.assertIsNone(hns.home_network(ADDR, ""))

    def test_a_real_router_on_the_hotspot_range_is_followed(self):
        # The hotspot is told by its marker (test_nothing_while_the_hotspot_runs),
        # not by its range: a router on 10.42.0.0/24 was never followed.
        addr = "7: wlp132s0f0    inet 10.42.0.57/24 brd 10.42.0.255 scope global dynamic wlp132s0f0"
        route = "default via 10.42.0.1 proto dhcp src 10.42.0.57 metric 600"
        self.assertEqual(hns.home_network(addr, route), ("10.42.0.57", "10.42.0.0/24"))

    def test_the_address_the_default_route_uses_wins(self):
        # A hotspot address left on the radio, listed first, is not the network.
        addr = ("7: wlp132s0f0    inet 10.42.0.1/24 brd 10.42.0.255 scope global wlp132s0f0\n"
                + ADDR)
        self.assertEqual(hns.home_network(addr, ROUTE), ("192.168.71.182", "192.168.71.0/24"))

    def test_no_address(self):
        self.assertIsNone(hns.home_network("", ROUTE))


class EnvValue(unittest.TestCase):
    def test_last_wins_and_quotes_go(self):
        self.assertEqual(hns.env_value("A=1\nA='two'\n", "A"), "two")
        self.assertEqual(hns.env_value(ENV, "CLOUDFLARE_API_TOKEN"), "tok")
        self.assertEqual(hns.env_value(ENV, "MISSING"), "")

    def test_a_longer_key_is_not_a_match(self):
        self.assertEqual(hns.env_value("HOME_DOMAIN_OLD=a\nHOME_DOMAIN=b\n", "HOME_DOMAIN"), "b")
        self.assertEqual(hns.env_value("XHOME_DOMAIN=a\n", "HOME_DOMAIN"), "")


class Move(unittest.TestCase):
    """The mini lands on 192.168.71.0/24; everything still points at .70."""

    # The last move, as this job recorded it.
    LAST = {"done": {"tailscale": "192.168.70.0/24", "tunnel": "192.168.70.0/24",
                     "dns": "192.168.70.240", "firewall": "boot-1:192.168.70.0/24"}}

    def last(self):
        return json.loads(json.dumps(self.LAST))

    def test_everything_follows_the_new_network(self):
        with Fake() as f:
            state = hns.sync(self.last(), ENV)
        self.assertEqual(f.ts_routes, ["192.168.71.0/24"])
        self.assertEqual(f.tunnel, ["192.168.71.0/24"])
        self.assertEqual(set(f.dns.values()), {"192.168.71.182"})
        self.assertTrue(f.ran("env", "WAN_IF=wlp132s0f0"))
        self.assertEqual(state["done"], {"tailscale": "192.168.71.0/24", "tunnel": "192.168.71.0/24",
                                         "dns": "192.168.71.182",
                                         "firewall": "boot-1:wlp132s0f0:192.168.71.0/24:home"})

    def test_first_run_keeps_routes_it_did_not_add(self):
        # No record yet: the routes already there may be set by hand.
        with Fake() as f:
            hns.sync({}, ENV)
        self.assertEqual(sorted(f.ts_routes), ["192.168.70.0/24", "192.168.71.0/24"])
        self.assertEqual(sorted(f.tunnel), ["192.168.70.0/24", "192.168.71.0/24"])

    def test_routes_set_by_hand_survive_a_move(self):
        with Fake(ts_routes=["192.168.70.0/24", "172.28.0.0/16"],
                  tunnel_routes=["192.168.70.0/24", "172.28.0.0/16"]) as f:
            hns.sync(self.last(), ENV)
        self.assertEqual(sorted(f.ts_routes), ["172.28.0.0/16", "192.168.71.0/24"])
        self.assertEqual(sorted(f.tunnel), ["172.28.0.0/16", "192.168.71.0/24"])

    def test_tunnel_step_runs_as_the_user_not_root(self):
        with Fake() as f:
            hns.sync(self.last(), ENV)
        tunnel_calls = [c for c in f.calls if "tunnel" in c and "route" in c]
        self.assertTrue(tunnel_calls)
        self.assertTrue(all(c[:4] == ["runuser", "-u", "aborii", "--"] for c in tunnel_calls))

    def test_firewall_refreshed_even_with_its_unit_disabled(self):
        # Disabling the unit leaves its rules loaded, with the old subnet.
        with Fake(firewall_off=True) as f:
            hns.sync(self.last(), ENV)
        self.assertTrue(f.ran("env", "WAN_IF=wlp132s0f0"))

    def test_two_moves_before_a_failed_delete_leave_no_route_behind(self):
        state = self.last()
        # A -> B: B added, deleting A fails.
        with Fake(tunnel_routes=["192.168.70.0/24"], fail=("route ip delete",)) as f:
            state = hns.sync(state, ENV)
            routes = list(f.tunnel)
        self.assertEqual(sorted(routes), ["192.168.70.0/24", "192.168.71.0/24"])
        # B -> C, everything works: both A and B go.
        global ADDR, ROUTE
        old = (ADDR, ROUTE)
        ADDR = ADDR.replace("192.168.71.182", "192.168.72.5").replace("192.168.71.255", "192.168.72.255")
        ROUTE = "default via 192.168.72.1 proto dhcp"
        try:
            with Fake(tunnel_routes=routes) as f:
                state = hns.sync(state, ENV)
        finally:
            ADDR, ROUTE = old
        self.assertEqual(f.tunnel, ["192.168.72.0/24"])
        self.assertEqual(state["tunnel_added"], ["192.168.72.0/24"])

    def test_a_run_stopped_by_its_time_limit_still_saves(self):
        import signal as sig
        with tempfile.TemporaryDirectory() as d, Fake(mounted=False), \
                mock.patch.object(hns, "STATE_FILE", os.path.join(d, "s.json")), \
                mock.patch.object(hns, "ENV_FILE", os.path.join(d, "env")), \
                mock.patch.object(hns, "sync_dns",
                                  side_effect=lambda *a: os.kill(os.getpid(), sig.SIGTERM)):
            with open(hns.ENV_FILE, "w") as e:
                e.write(ENV)
            old = sig.getsignal(sig.SIGTERM)
            try:
                with self.assertRaises(SystemExit):
                    hns.main()
            finally:
                sig.signal(sig.SIGTERM, old)
            self.assertEqual(hns.load_state()["done"]["tailscale"], "192.168.71.0/24")

    def test_firewall_again_after_a_reboot_on_the_same_network(self):
        state = self.last()
        state["done"].update({"tailscale": "192.168.71.0/24", "tunnel": "192.168.71.0/24",
                              "dns": "192.168.71.182", "firewall": "boot-0:192.168.71.0/24"})
        with Fake(ts_routes=["192.168.71.0/24"], tunnel_routes=["192.168.71.0/24"],
                  dns_content="192.168.71.182") as f:
            state = hns.sync(state, ENV)
        self.assertTrue(f.ran("env", "WAN_IF=wlp132s0f0"))
        self.assertEqual(state["done"]["firewall"], "boot-1:wlp132s0f0:192.168.71.0/24:home")

    def test_second_run_changes_nothing(self):
        # Tailscale's settings are read every run (cheap, and a reset of them
        # is put right), but nothing is set again.
        with Fake() as f:
            state = hns.sync({}, ENV)
            f.calls.clear()
            hns.sync(state, ENV)
        self.assertTrue(f.ran("tailscale", "debug", "prefs"))
        self.assertFalse(f.ran("tailscale", "set"))
        self.assertFalse(f.ran("tunnel", "route"))
        self.assertFalse(f.ran("dns_records"))
        self.assertFalse(f.ran("env", "WAN_IF"))

    def test_a_failed_step_is_retried_and_the_rest_still_run(self):
        with Fake(fail=("cloudflared",)) as f:
            state = hns.sync(self.last(), ENV)
        self.assertEqual(state["done"]["tunnel"], "192.168.70.0/24")
        self.assertEqual(f.ts_routes, ["192.168.71.0/24"])
        self.assertEqual(set(f.dns.values()), {"192.168.71.182"})
        with Fake(ts_routes=["192.168.71.0/24"]) as f:
            state = hns.sync(state, ENV)
        self.assertEqual(state["done"]["tunnel"], "192.168.71.0/24")
        self.assertFalse(f.ran("tailscale", "set"))

    def test_dns_failure_is_not_done(self):
        with Fake(fail=("dns_records",)) as f:
            state = hns.sync({}, ENV)
        self.assertNotIn("dns", state["done"])

    def test_a_crash_after_the_alert_still_saves_it(self):
        with tempfile.TemporaryDirectory() as d, Fake(mounted=False) as f, \
                mock.patch.object(hns, "STATE_FILE", os.path.join(d, "s.json")), \
                mock.patch.object(hns, "ENV_FILE", os.path.join(d, "env")), \
                mock.patch.object(hns, "sync_dns", side_effect=RuntimeError("boom")):
            with open(hns.ENV_FILE, "w") as e:
                e.write(ENV)
            with self.assertRaises(RuntimeError):
                hns.main()
            self.assertEqual(hns.load_state().get("disk_alerted"), "boot-1")
            self.assertEqual(hns.load_state()["done"]["tailscale"], "192.168.71.0/24")

    def test_http_protocol_errors_are_failures_not_crashes(self):
        import http.client
        with mock.patch.object(hns.urllib.request, "urlopen",
                               side_effect=http.client.IncompleteRead(b"")):
            self.assertEqual(hns.http("GET", "https://x", "t"), (0, None))
            self.assertFalse(hns.telegram("TELEGRAM_BOT_TOKEN=a\nTELEGRAM_CHAT_ID=b\n", "hi"))

    def test_already_right_changes_nothing(self):
        with Fake(ts_routes=["192.168.71.0/24"], tunnel_routes=["192.168.71.0/24"],
                  dns_content="192.168.71.182") as f:
            hns.sync({}, ENV)
        self.assertFalse(f.ran("tailscale", "set"))
        self.assertFalse(f.ran("route", "add"))
        self.assertFalse(f.ran("PATCH"))

    def test_nothing_while_the_hotspot_runs(self):
        with Fake() as f:
            open(hns.HOTSPOT_ACTIVE, "w").close()
            state = hns.sync({}, ENV)
        self.assertEqual(state.get("done", {}), {})
        self.assertFalse(f.ran("tailscale"))

    def test_missing_dns_settings_is_not_done(self):
        with Fake():
            state = hns.sync({}, "X=1\n")
        self.assertNotIn("dns", state["done"])


class Hardening(unittest.TestCase):
    """The network audit of 2026-12-31."""

    def test_the_firewall_runs_first(self):
        # A hang in the outside calls cannot hold back the lockout fix.
        with Fake() as f:
            hns.sync({}, ENV)
        names = [" ".join(c) for c in f.calls]
        first = next(i for i, c in enumerate(names) if c.startswith("env WAN_IF"))
        others = [i for i, c in enumerate(names) if c.startswith(("tailscale", "runuser"))]
        self.assertLess(first, min(others))

    def test_a_missing_firewall_script_is_not_done(self):
        with Fake() as f:
            os.remove(hns.FIREWALL)
            state = hns.sync({}, ENV)
        self.assertNotIn("firewall", state["done"])

    def test_away_from_home_no_tunnel_route(self):
        with Fake(home=1) as f:
            state = hns.sync({}, ENV)
        self.assertFalse(f.ran("tunnel", "route", "ip", "add"))
        self.assertEqual(f.tunnel, ["192.168.70.0/24"])
        self.assertEqual(state["done"]["firewall"], "boot-1:wlp132s0f0:192.168.71.0/24:away")
        # Tailscale's route needs the owner's approval, and lets their own
        # devices reach the mini there; the DNS follows too.
        self.assertIn("192.168.71.0/24", f.ts_routes)
        self.assertEqual(set(f.dns.values()), {"192.168.71.182"})

    def test_cannot_tell_counts_as_home(self):
        with Fake(home=2) as f:
            hns.sync({}, ENV)
        self.assertTrue(f.ran("tunnel", "route", "ip", "add"))

    def test_is_home_asks_wifi_hotspot_and_only_exit_1_is_away(self):
        with tempfile.TemporaryDirectory() as d:
            check = os.path.join(d, "wifi-hotspot")
            for code, home in ((0, True), (1, False), (2, True)):
                with open(check, "w") as f:
                    f.write(f"#!/bin/sh\nexit {code}\n")
                os.chmod(check, 0o755)
                with mock.patch.object(hns, "HOTSPOT", check):
                    self.assertEqual(hns.is_home(), home, code)
            with mock.patch.object(hns, "HOTSPOT", os.path.join(d, "missing")):
                self.assertTrue(hns.is_home())
            with open(check, "w") as f:
                f.write("#!/bin/sh\nexec sleep 30\n")
            with mock.patch.object(hns, "HOTSPOT", check):
                self.assertTrue(hns.is_home())

    def test_away_is_noted_once_with_the_command_to_fix_it(self):
        with Fake(home=1):
            state = hns.sync({}, ENV)
            state = hns.sync(state, ENV)
            self.assertEqual(len(texts()), 1)
            self.assertIn("Flat 2", texts()[0])
            self.assertIn("sudo tee -a /etc/wifi-hotspot/home-networks", texts()[0])
        with Fake(home=0):
            state = hns.sync(state, ENV)
        self.assertNotIn("away_noted", state)

    def note_order(self, f):
        """The index of the firewall run and of the first Telegram send."""
        hns.telegram.side_effect = lambda *a: f.calls.append(["telegram"]) or True
        hns.sync({}, ENV)
        names = [" ".join(c) for c in f.calls]
        return (next(i for i, c in enumerate(names) if c.startswith("env WAN_IF")),
                names.index("telegram"))

    def test_the_away_note_comes_after_the_firewall(self):
        with Fake(home=1) as f:
            fw, note = self.note_order(f)
        self.assertLess(fw, note)

    def test_no_away_note_while_a_join_change_is_pending(self):
        # A ticked join is applied only once the network answers: a run in
        # between must not say "not home".
        with Fake(home=1):
            open(os.path.join(os.path.dirname(hns.HOTSPOT_ACTIVE), "home-change"), "w").close()
            state = hns.sync({}, ENV)
            self.assertEqual(texts(), [])
        self.assertNotIn("away_noted", state)

    def test_no_away_note_when_the_join_finishes_during_the_steps(self):
        # The change is pending when the run starts; the join applies it (the
        # name on the list, the change gone) while the firewall and routes run.
        with Fake(home=1) as f:
            change = os.path.join(os.path.dirname(hns.HOTSPOT_ACTIVE), "home-change")
            open(change, "w").close()
            real = f.run

            def run(cmd, timeout=None):
                if cmd[:1] == ["env"] and os.path.exists(change):
                    os.remove(change)
                    f.home = 0
                return real(cmd, timeout)
            with mock.patch.object(hns, "run", run):
                state = hns.sync({}, ENV)
            self.assertEqual(texts(), [])
        self.assertNotIn("away_noted", state)

    def test_a_leftover_change_from_a_cut_off_join_holds_nothing_back(self):
        with Fake(home=1):
            change = os.path.join(os.path.dirname(hns.HOTSPOT_ACTIVE), "home-change")
            open(change, "w").close()
            old = time.time() - 700
            os.utime(change, (old, old))
            hns.sync({}, ENV)
            self.assertEqual(len(texts()), 1)

    def test_a_name_that_cannot_be_read_is_logged_once(self):
        with Fake(home=1, ssid=None), mock.patch.object(hns, "log") as log:
            state = hns.sync({}, ENV)
            state = hns.sync(state, ENV)
            self.assertEqual(texts(), [])
        said = [c[0][0] for c in log.call_args_list if "name cannot be read" in c[0][0]]
        self.assertEqual(len(said), 1)

    def test_no_away_note_without_a_name_and_one_once_it_reads(self):
        with Fake(home=1, ssid=None) as f:
            state = hns.sync({}, ENV)
            self.assertEqual(texts(), [])
            self.assertNotIn("away_noted", state)
            f.ssid = b"Flat 2"
            hns.sync(state, ENV)
            self.assertEqual(len(texts()), 1)

    def test_an_odd_name_is_in_the_command_byte_for_byte(self):
        with Fake(home=1, ssid=b"caf\xe9 \\x"):
            hns.sync({}, ENV)
            text = texts()[0]
        word = text.split("printf '%b\\n' ", 1)[1].split(" | ", 1)[0]
        out = subprocess.run(["sh", "-c", f"printf '%b\\n' {word}"], capture_output=True).stdout
        self.assertEqual(out, b"caf\xe9 \\x\n")

    def test_current_ssid_bytes_reads_wifi_hotspot(self):
        with tempfile.TemporaryDirectory() as d:
            check = os.path.join(d, "wifi-hotspot")
            with open(check, "w") as f:
                f.write("#!/bin/sh\nprintf 'caf\\351'\n")
            os.chmod(check, 0o755)
            with mock.patch.object(hns, "HOTSPOT", check):
                self.assertEqual(hns.current_ssid_bytes(), b"caf\xe9")
            with open(check, "w") as f:
                f.write("#!/bin/sh\nexit 2\n")
            with mock.patch.object(hns, "HOTSPOT", check):
                self.assertIsNone(hns.current_ssid_bytes())
            with mock.patch.object(hns, "HOTSPOT", os.path.join(d, "missing")):
                self.assertIsNone(hns.current_ssid_bytes())

    def test_at_home_no_away_note(self):
        with Fake(home=0):
            hns.sync({}, ENV)
            self.assertEqual(texts(), [])

    def test_ticked_as_home_later_runs_the_firewall_again(self):
        with Fake(home=1) as f:
            state = hns.sync({}, ENV)
        with Fake(home=0, tunnel_routes=[], ts_routes=["192.168.71.0/24"],
                  dns_content="192.168.71.182") as f:
            state = hns.sync(state, ENV)
        self.assertTrue(f.ran("env", "WAN_IF"))
        self.assertTrue(f.ran("tunnel", "route", "ip", "add"))

    def test_a_32_lease_gets_no_subnet_route(self):
        addr = "7: wlp132s0f0    inet 100.64.3.9/32 scope global dynamic wlp132s0f0"
        route = "default via 100.64.0.1 proto dhcp src 100.64.3.9 metric 600"
        with Fake(addr=addr, route=route) as f:
            state = hns.sync({}, ENV)
        self.assertFalse(f.ran("tailscale", "set"))
        self.assertFalse(f.ran("tunnel", "route", "ip", "add"))
        self.assertIn("firewall", state["done"])
        self.assertEqual(state["done"]["dns"], "100.64.3.9")

    def test_a_public_subnet_gets_no_route(self):
        addr = "7: wlp132s0f0    inet 81.2.3.4/24 scope global dynamic wlp132s0f0"
        route = "default via 81.2.3.1 proto dhcp src 81.2.3.4 metric 600"
        with Fake(addr=addr, route=route) as f:
            hns.sync({}, ENV)
        self.assertFalse(f.ran("tailscale", "set"))
        self.assertFalse(f.ran("tunnel", "route", "ip", "add"))

    def test_a_tailscale_reset_is_put_right_next_run(self):
        with Fake() as f:
            state = hns.sync({}, ENV)
            f.ts_routes = []
            hns.sync(state, ENV)
        self.assertEqual(f.ts_routes, ["192.168.71.0/24"])

    def test_a_tunnel_route_deleted_by_hand_comes_back_within_half_an_hour(self):
        clock = [1_000_000.0]
        with Fake() as f, mock.patch.object(hns.time, "time", lambda: clock[0]):
            state = hns.sync({}, ENV)
            f.tunnel.remove("192.168.71.0/24")
            clock[0] += 600
            state = hns.sync(state, ENV)
            self.assertNotIn("192.168.71.0/24", f.tunnel)
            clock[0] += 1300
            hns.sync(state, ENV)
        self.assertIn("192.168.71.0/24", f.tunnel)

    def test_a_dns_record_changed_by_hand_is_put_back(self):
        clock = [1_000_000.0]
        with Fake() as f, mock.patch.object(hns.time, "time", lambda: clock[0]):
            state = hns.sync({}, ENV)
            f.dns["home.example.dev"] = "1.2.3.4"
            clock[0] += 1801
            hns.sync(state, ENV)
        self.assertEqual(f.dns["home.example.dev"], "192.168.71.182")

    def test_odd_json_from_the_tools_is_a_failure_not_a_crash(self):
        for bad in ("[]", "null", '"x"', '{"AdvertiseRoutes": "x"}'):
            with Fake() as f:
                real = f.run

                def run(cmd, timeout=None, bad=bad):
                    if cmd[:3] == ["tailscale", "debug", "prefs"]:
                        return 0, bad
                    if "show" in cmd and "route" in cmd and "ip" in cmd and "tunnel" in cmd:
                        return 0, '{"not": "a list"}'
                    return real(cmd, timeout)
                with mock.patch.object(hns, "run", run):
                    state = hns.sync({}, ENV)
            self.assertNotIn("tailscale", state["done"])
            self.assertNotIn("tunnel", state["done"])
            self.assertIn("firewall", state["done"])

    def test_odd_json_from_cloudflare_is_a_failure_not_a_crash(self):
        for body in ([], {"result": "x"}, {"result": [1]}, {"result": [{"no": "id"}]}):
            with Fake() as f, mock.patch.object(hns, "http", return_value=(200, body)):
                state = hns.sync({}, ENV)
            self.assertNotIn("dns", state["done"])

    def test_the_old_pc_cable_range_gets_no_note_any_more(self):
        addr = "7: wlp132s0f0    inet 10.10.10.50/24 scope global dynamic wlp132s0f0"
        route = "default via 10.10.10.1 proto dhcp src 10.10.10.50 metric 600"
        with Fake(addr=addr, route=route):
            hns.sync({}, ENV)
            self.assertEqual(texts(), [])


WIRED_ADDR = "2: enp131s0    inet 192.168.71.50/24 metric 100 brd 192.168.71.255 scope global dynamic enp131s0"
WIRED_ROUTE = "default via 192.168.71.1 proto dhcp src 192.168.71.50 metric 100"


class Cable(unittest.TestCase):
    """The cable to the router, beside the Wi-Fi."""

    def test_the_cable_is_followed_while_it_has_a_route(self):
        # The Wi-Fi off (the watchdog turns it off while the cable works).
        with Fake(addr="", route="", wired_addr=WIRED_ADDR, wired_route=WIRED_ROUTE) as f:
            state = hns.sync({}, ENV)
        self.assertEqual(set(f.dns.values()), {"192.168.71.50"})
        self.assertEqual(state["done"]["firewall"], "boot-1:enp131s0:192.168.71.0/24:home")
        self.assertIn("192.168.71.0/24", f.ts_routes)

    def test_with_both_up_the_cable_wins_on_its_lower_metric(self):
        with Fake(wired_addr=WIRED_ADDR, wired_route=WIRED_ROUTE) as f:
            hns.sync({}, ENV)
        self.assertEqual(set(f.dns.values()), {"192.168.71.50"})

    def test_a_lower_wifi_metric_wins_as_the_kernel_would(self):
        route = "default via 192.168.71.1 proto dhcp src 192.168.71.182 metric 50"
        with Fake(route=route, wired_addr=WIRED_ADDR, wired_route=WIRED_ROUTE) as f:
            hns.sync({}, ENV)
        self.assertEqual(set(f.dns.values()), {"192.168.71.182"})

    def test_the_cable_always_counts_as_home(self):
        with Fake(home=1, addr="", route="", wired_addr=WIRED_ADDR, wired_route=WIRED_ROUTE) as f:
            state = hns.sync({}, ENV)
            self.assertEqual(texts(), [])
        self.assertTrue(f.ran("tunnel", "route", "ip", "add"))
        self.assertTrue(state["done"]["firewall"].endswith(":home"))

    def test_unplugged_the_wifi_takes_over_and_the_firewall_runs_again(self):
        with Fake(addr="", route="", wired_addr=WIRED_ADDR, wired_route=WIRED_ROUTE) as f:
            state = hns.sync({}, ENV)
        with Fake(dns_content="192.168.71.50", ts_routes=["192.168.71.0/24"],
                  tunnel_routes=["192.168.71.0/24"]) as f:
            state = hns.sync(state, ENV)
        # Same router, same subnet: but the Wi-Fi needs its own rule, and the
        # names move to the Wi-Fi's address.
        self.assertTrue(f.ran("env", "WAN_IF"))
        self.assertEqual(state["done"]["firewall"], "boot-1:wlp132s0f0:192.168.71.0/24:home")
        self.assertEqual(set(f.dns.values()), {"192.168.71.182"})
        self.assertFalse(f.ran("tailscale", "set"))

    def test_the_cable_is_followed_while_the_hotspot_runs(self):
        # A phone kept the hotspot up after the cable came back: the cable is
        # still the way in.
        with Fake(wired_addr=WIRED_ADDR, wired_route=WIRED_ROUTE) as f:
            open(hns.HOTSPOT_ACTIVE, "w").close()
            hns.sync({}, ENV)
        self.assertEqual(set(f.dns.values()), {"192.168.71.50"})

    def test_nothing_with_neither_route(self):
        with Fake(addr="", route="") as f:
            state = hns.sync({}, ENV)
        self.assertEqual(state.get("done", {}), {})
        self.assertFalse(f.ran("env", "WAN_IF"))


def texts():
    return [c[0][1] for c in hns.telegram.call_args_list]


class Storage(unittest.TestCase):
    def test_missing_disk_alerts_once_per_boot(self):
        with Fake(mounted=False):
            state = hns.sync({}, ENV)
            self.assertEqual(hns.telegram.call_count, 1)
            self.assertIn("missing", texts()[0])
            hns.sync(state, ENV)
            self.assertEqual(hns.telegram.call_count, 1)

    def test_disk_back_clears_the_alert(self):
        with Fake(mounted=True):
            state = hns.sync({"disk_alerted": "boot-1"}, ENV)
        self.assertNotIn("disk_alerted", state)

    def test_alert_not_sent_is_tried_again(self):
        with Fake(mounted=False):
            hns.telegram.return_value = False
            state = hns.sync({}, ENV)
        self.assertNotIn("disk_alerted", state)

    def test_a_dead_mount_is_not_ok(self):
        # The 2026-12-30 case: still mounted, device gone, marked shutdown.
        with Fake(disk="dead", device=False) as f:
            self.assertEqual(hns.storage_state(), "dead")
            state = hns.sync({}, ENV)
            self.assertEqual(texts(), [mock.ANY])
            self.assertIn("missing", texts()[0])
            self.assertFalse(f.ran("umount"))
        self.assertTrue(state["disk_recovering"])

    def test_disk_plugged_back_under_a_dead_mount_is_recovered(self):
        with Fake(disk="dead", device=True, docker=False) as f:
            state = hns.sync({}, ENV)
            self.assertTrue(f.ran("umount", "-l"))
            self.assertTrue(f.ran("systemctl", "start", "srv-storage.mount"))
            self.assertEqual(f.disk, "ok")
            start = [c for c in f.calls if c[:3] == ["systemctl", "start", "--no-block"]]
            self.assertEqual(len(start), 1)
            for unit in ("docker.service", "smbd.service", "nmbd.service"):
                self.assertIn(unit, start[0])
            # A timer starts the backups themselves.
            self.assertNotIn("media-stack-immich-backup.service", start[0])
            # Restarted, not started: it may still watch the old mount.
            self.assertTrue(f.ran("systemctl", "restart", "--no-block",
                                  "media-stack-backup-trigger.path"))
            hns.telegram.assert_not_called()

    def test_samba_is_started_even_when_docker_already_runs(self):
        with Fake(disk="ok", docker=True) as f:
            hns.sync({"disk_recovering": True, "disk_boot": "boot-1"}, ENV)
            self.assertTrue(f.ran("--no-block", "smbd.service"))

    def test_disk_back_without_a_dead_mount_is_mounted_without_umount(self):
        with Fake(disk="missing", device=True, docker=False) as f:
            hns.sync({}, ENV)
            self.assertFalse(f.ran("umount"))
            self.assertTrue(f.ran("systemctl", "start", "srv-storage.mount"))
            self.assertTrue(f.ran("--no-block", "docker.service"))

    def test_back_note_only_after_an_alert(self):
        with Fake(disk="missing", device=False, docker=False) as f:
            state = hns.sync({}, ENV)
            self.assertEqual(hns.telegram.call_count, 1)
            f.device = True
            open(hns.storage_device(), "w").close()
            state = hns.sync(state, ENV)       # mounted, units started
            self.assertEqual(f.disk, "ok")
            self.assertEqual(hns.telegram.call_count, 1)
            state = hns.sync(state, ENV)       # Docker runs: told once
            self.assertEqual(hns.telegram.call_count, 2)
            self.assertIn("back", texts()[1])
            state = hns.sync(state, ENV)
            self.assertEqual(hns.telegram.call_count, 2)
        self.assertNotIn("disk_recovering", state)
        self.assertNotIn("disk_alerted", state)

    def test_slow_boot_mount_sends_no_back_note(self):
        # The first pass catches the disk still mounting at boot: no alert, so
        # no "back" note either.
        with Fake(disk="missing", device=True, docker=False) as f:
            f.jobs = "12 srv-storage.mount start waiting"
            state = hns.sync({}, ENV)
            f.jobs, f.disk, f.docker = "", "ok", True
            hns.sync(state, ENV)
            hns.telegram.assert_not_called()

    def test_docker_stopped_by_hand_is_left_alone(self):
        with Fake(disk="ok", docker=False) as f:
            state = hns.sync({}, ENV)
            self.assertFalse(f.ran("--no-block"))
            hns.telegram.assert_not_called()
        self.assertNotIn("disk_recovering", state)

    def test_mount_that_fails_says_so_and_keeps_trying(self):
        with Fake(disk="missing", device=True, docker=False, fail=("srv-storage.mount",)) as f:
            state = hns.sync({}, ENV)
            self.assertEqual(hns.telegram.call_count, 1)
            self.assertIn("won't mount", texts()[0])
            self.assertNotIn("unplug", texts()[0])
            self.assertFalse(f.ran("--no-block"))
            f.fail = set()
            state = hns.sync(state, ENV)
            self.assertEqual(f.disk, "ok")
            self.assertTrue(f.ran("--no-block", "docker.service"))

    def test_a_mount_still_running_is_waited_for(self):
        # fsck of the disk can take hours: no new start, and no "unplug it".
        with Fake(disk="missing", device=True, docker=False) as f:
            f.jobs = "12 srv-storage.mount start waiting"
            hns.sync({}, ENV)
            self.assertFalse(f.ran("systemctl", "start"))
            hns.telegram.assert_not_called()

    def test_a_mount_that_times_out_into_fsck_sends_no_alert(self):
        with Fake(disk="missing", device=True, docker=False) as f:
            real = f.run

            def run(cmd, timeout=None):
                if cmd[:3] == ["systemctl", "start", "srv-storage.mount"]:
                    f.jobs = "12 srv-storage.mount start running"
                    f.calls.append(cmd)
                    return 124, ""
                return real(cmd, timeout)
            with mock.patch.object(hns, "run", run):
                hns.sync({}, ENV)
            hns.telegram.assert_not_called()

    def test_a_disk_unmounted_by_hand_is_left_alone(self):
        with Fake(disk="ok", docker=True) as f:
            state = hns.sync({}, ENV)
            f.disk, f.docker = "missing", False
            state = hns.sync(state, ENV)
            state = hns.sync(state, ENV)
            self.assertFalse(f.ran("systemctl", "start"))
            self.assertEqual(hns.telegram.call_count, 1)
            self.assertIn("leaves it alone", texts()[0])
            # Mounted again by hand: watched as usual from then on.
            f.disk = "ok"
            state = hns.sync(state, ENV)
            self.assertNotIn("disk_held", state)

    def test_a_disk_that_keeps_dropping_is_left_unmounted(self):
        with Fake(disk="dead", device=True, docker=False) as f:
            state = hns.sync({}, ENV)          # remount 1
            self.assertEqual(f.disk, "ok")
            f.disk = "dead"
            state = hns.sync(state, ENV)       # dropped: told, remount 2
            self.assertEqual(f.disk, "ok")
            self.assertIn("dropped out again", texts()[0])
            f.disk = "dead"
            state = hns.sync(state, ENV)       # dropped again: stop
            self.assertEqual(f.disk, "dead")
            self.assertIn("no longer remounted", texts()[-1])
            mounts = sum(c[:3] == ["systemctl", "start", "srv-storage.mount"] for c in f.calls)
            state = hns.sync(state, ENV)
            self.assertEqual(sum(c[:3] == ["systemctl", "start", "srv-storage.mount"]
                                 for c in f.calls), mounts)
            self.assertEqual(mounts, 2)
            self.assertEqual(len(texts()), 3)
            self.assertIn("back", texts()[1])

    def test_docker_that_will_not_start_is_given_up_with_a_message(self):
        with Fake(disk="dead", device=True, docker=False) as f:
            f.docker_comes_up = False
            state = hns.sync({}, ENV)
            for _ in range(5):
                state = hns.sync(state, ENV)
            starts = sum(c[:3] == ["systemctl", "start", "--no-block"] for c in f.calls)
            self.assertEqual(starts, hns.MAX_STARTS)
            self.assertIn("Docker won't start", texts()[-1])
        self.assertNotIn("disk_recovering", state)

    def test_docker_disabled_is_not_started(self):
        with Fake(disk="dead", device=True, docker=False) as f:
            f.units["docker.service"] = "disabled"
            state = hns.sync({}, ENV)
            start = [c for c in f.calls if c[:3] == ["systemctl", "start", "--no-block"]]
            self.assertEqual(len(start), 1)
            self.assertNotIn("docker.service", start[0])
            self.assertIn("smbd.service", start[0])
        self.assertNotIn("disk_recovering", state)

    def test_stacked_mounts_judge_the_top_one(self):
        with Fake(disk="ok") as f:
            f.stacked = True
            self.assertEqual(hns.storage_state(), "ok")
            hns.sync({}, ENV)
            self.assertFalse(f.ran("umount"))

    def test_a_new_boot_starts_afresh(self):
        with Fake(disk="ok", docker=False) as f:
            state = hns.sync({"disk_boot": "old", "disk_recovering": True, "disk_remounts": 2,
                              "disk_told": True}, ENV)
            self.assertFalse(f.ran("--no-block"))
            hns.telegram.assert_not_called()
        self.assertNotIn("disk_remounts", state)
        self.assertNotIn("disk_recovering", state)

    def test_the_network_steps_run_before_the_disk(self):
        with Fake(disk="dead", device=True, docker=False) as f:
            hns.sync({}, ENV)
            names = [" ".join(c) for c in f.calls]
            first_tailscale = next(i for i, c in enumerate(names) if c.startswith("tailscale"))
            first_mount = next(i for i, c in enumerate(names) if "srv-storage.mount" in c)
            self.assertLess(first_tailscale, first_mount)

    def test_a_queued_mount_over_a_dead_mount_does_not_block_recovery(self):
        # 2026-12-30: something on Docker's socket keeps a start of the mount
        # queued, waiting for the old device. Only the umount clears it.
        with Fake(disk="dead", device=True, docker=False) as f:
            f.jobs = "12 srv-storage.mount start waiting"
            hns.sync({}, ENV)
            self.assertTrue(f.ran("umount", "-l"))
            self.assertTrue(f.ran("systemctl", "start", "srv-storage.mount"))
            self.assertEqual(f.disk, "ok")

    def test_a_long_mount_gets_one_note_after_ten_minutes(self):
        clock = [1000.0]
        with Fake(disk="missing", device=True, docker=False) as f, \
                mock.patch.object(hns.time, "monotonic", lambda: clock[0]):
            f.jobs = "12 srv-storage.mount start running"
            state = hns.sync({}, ENV)
            clock[0] += 9 * 60
            state = hns.sync(state, ENV)
            hns.telegram.assert_not_called()
            clock[0] += 2 * 60
            state = hns.sync(state, ENV)
            state = hns.sync(state, ENV)
            self.assertEqual(hns.telegram.call_count, 1)
            self.assertIn("don't unplug", texts()[0])
            f.jobs, f.disk = "", "ok"
            state = hns.sync(state, ENV)
            state = hns.sync(state, ENV)
            self.assertIn("back", texts()[-1])

    def test_failed_mounts_do_not_count_as_remounts(self):
        with Fake(disk="missing", device=True, docker=False, fail=("srv-storage.mount",)) as f:
            state = hns.sync({}, ENV)
            state = hns.sync(state, ENV)
            state = hns.sync(state, ENV)
            f.fail = set()
            state = hns.sync(state, ENV)
            self.assertEqual(f.disk, "ok")
            self.assertEqual(len(texts()), 1)
            self.assertIn("won't mount", texts()[0])
        self.assertEqual(state["disk_remounts"], 1)

    def test_an_hour_mounted_wipes_the_drop_count(self):
        clock = [1000.0]
        with Fake(disk="dead", device=True, docker=False) as f, \
                mock.patch.object(hns.time, "monotonic", lambda: clock[0]):
            state = hns.sync({}, ENV)
            state = hns.sync(state, ENV)
            self.assertEqual(state["disk_remounts"], 1)
            clock[0] += 3601
            state = hns.sync(state, ENV)
            self.assertNotIn("disk_remounts", state)

    def test_held_after_drops_then_unplugged_says_reboot(self):
        with Fake(disk="missing", device=False) as f:
            hns.sync({"disk_boot": "boot-1", "disk_remounts": 2}, ENV)
            self.assertIn("reboot", texts()[0])
            self.assertNotIn("by itself within a minute", texts()[0])

    def test_held_after_drops_then_mounted_by_hand_tells_but_does_not_remount(self):
        with Fake(disk="ok", docker=True) as f:
            state = hns.sync({"disk_boot": "boot-1", "disk_remounts": 2, "disk_flaky": True,
                              "disk_flaky_told": "boot-1", "disk_drop1_told": "boot-1"}, ENV)
            self.assertEqual(state["disk_remounts"], 2)
            self.assertNotIn("disk_flaky_told", state)
            f.disk = "dead"
            state = hns.sync(state, ENV)
            self.assertEqual(f.disk, "dead")
            self.assertFalse(f.ran("umount"))
            self.assertIn("no longer remounted", texts()[-1])

    def test_ok_passes_between_drops_still_stop_at_two_remounts(self):
        with Fake(disk="dead", device=True, docker=True) as f:
            state = {}
            for _ in range(5):
                state = hns.sync(state, ENV)   # dropped: remounted, or held
                state = hns.sync(state, ENV)   # a normal minute
                if f.disk == "ok":
                    f.disk = "dead"
            mounts = sum(c[:3] == ["systemctl", "start", "srv-storage.mount"] for c in f.calls)
            self.assertEqual(mounts, 2)
            self.assertEqual(f.disk, "dead")
            self.assertIn("no longer remounted", texts()[-1])

    def test_slow_remounts_count_too(self):
        with Fake(disk="dead", device=True, docker=True) as f:
            real = f.run

            def run(cmd, timeout=None):
                if cmd[:3] == ["systemctl", "start", "srv-storage.mount"]:
                    f.calls.append(cmd)
                    f.jobs = "12 srv-storage.mount start running"
                    f.disk = "missing"
                    return 124, ""
                return real(cmd, timeout)
            state = {}
            with mock.patch.object(hns, "run", run):
                for _ in range(5):
                    state = hns.sync(state, ENV)   # timed out into a disk check
                    f.jobs, f.disk = "", "ok"      # the check finished
                    state = hns.sync(state, ENV)
                    f.disk = "dead"                # and it dropped again
                state = hns.sync(state, ENV)
            mounts = sum(c[:3] == ["systemctl", "start", "srv-storage.mount"] for c in f.calls)
            self.assertEqual(mounts, 2)
            self.assertIn("no longer remounted", texts()[-1])

    def test_systemd_not_answering_keeps_the_recovery_open(self):
        with Fake(disk="ok", docker=False, fail=("RequiredBy",)) as f:
            state = hns.sync({"disk_boot": "boot-1", "disk_recovering": True,
                              "disk_told": True}, ENV)
            self.assertFalse(f.ran("--no-block"))
            hns.telegram.assert_not_called()
            self.assertTrue(state["disk_recovering"])
            f.fail = set()
            state = hns.sync(state, ENV)
            self.assertTrue(f.ran("--no-block", "docker.service"))

    def test_an_empty_is_enabled_answer_counts_as_no_answer(self):
        with Fake() as f:
            real = f.run
            with mock.patch.object(hns, "run", lambda c, timeout=None:
                                   (1, "") if c[:2] == ["systemctl", "is-enabled"] else real(c, timeout)):
                self.assertIsNone(hns.disk_units())

    def test_enabled_runtime_counts(self):
        with Fake() as f:
            f.units["smbd.service"] = "enabled-runtime"
            self.assertIn("smbd.service", hns.disk_units())

    def test_the_held_message_is_retried(self):
        with Fake(disk="ok", docker=True) as f:
            state = hns.sync({}, ENV)
            f.disk = "missing"
            hns.telegram.return_value = False
            state = hns.sync(state, ENV)
            hns.telegram.return_value = True
            state = hns.sync(state, ENV)
            state = hns.sync(state, ENV)
            self.assertEqual(hns.telegram.call_count, 2)
            self.assertEqual(state["disk_held_told"], "boot-1")

    def test_the_docker_failed_message_is_retried(self):
        with Fake(disk="dead", device=True, docker=False) as f:
            f.docker_comes_up = False
            state = hns.sync({}, ENV)
            hns.telegram.return_value = False
            for _ in range(4):
                state = hns.sync(state, ENV)
            self.assertTrue(state["disk_recovering"])
            hns.telegram.return_value = True
            state = hns.sync(state, ENV)
            self.assertIn("Docker won't start", texts()[-1])
            self.assertNotIn("disk_recovering", state)
            starts = sum(c[:3] == ["systemctl", "start", "--no-block"] for c in f.calls)
            self.assertEqual(starts, hns.MAX_STARTS)

    def test_a_slow_remount_that_drops_before_a_pass_sees_it_still_counts(self):
        with Fake(disk="dead", device=True, docker=True) as f:
            real = f.run

            def run(cmd, timeout=None):
                if cmd[:3] == ["systemctl", "start", "srv-storage.mount"]:
                    f.calls.append(cmd)
                    f.jobs = "12 srv-storage.mount start running"
                    f.disk = "missing"
                    return 124, ""
                return real(cmd, timeout)
            state = {"disk_boot": "boot-1", "disk_remounts": 1}
            with mock.patch.object(hns, "run", run):
                state = hns.sync(state, ENV)   # slow start: pending, waiting
                f.jobs, f.disk = "", "dead"    # mounted, then dropped in the minute
                state = hns.sync(state, ENV)
                state = hns.sync(state, ENV)
            mounts = sum(c[:3] == ["systemctl", "start", "srv-storage.mount"] for c in f.calls)
            self.assertEqual(mounts, 1)
            self.assertEqual(state["disk_remounts"], 2)
            self.assertIn("no longer remounted", texts()[-1])

    def test_a_new_boot_drops_a_pending_remount(self):
        with Fake(disk="ok", docker=True):
            state = hns.sync({"disk_boot": "old", "disk_remount_pending": True,
                              "disk_remounts": 1}, ENV)
        self.assertNotIn("disk_remounts", state)
        self.assertNotIn("disk_remount_pending", state)

    def test_an_hour_mounted_by_hand_releases_the_hold(self):
        clock = [1000.0]
        with Fake(disk="ok", docker=True) as f, \
                mock.patch.object(hns.time, "monotonic", lambda: clock[0]):
            state = hns.sync({"disk_boot": "boot-1", "disk_remounts": 2, "disk_flaky": True}, ENV)
            clock[0] += 3601
            state = hns.sync(state, ENV)
            f.disk = "dead"
            state = hns.sync(state, ENV)
            self.assertTrue(f.ran("umount", "-l"))
            self.assertEqual(f.disk, "ok")

    def test_a_dead_mount_that_will_not_clear_counts_nothing(self):
        with Fake(disk="dead", device=True, docker=False, fail=("umount",)) as f:
            state = {}
            for _ in range(4):
                state = hns.sync(state, ENV)
            self.assertNotIn("disk_remounts", state)
            self.assertNotIn("disk_flaky", state)
            self.assertNotIn("disk_remount_pending", state)
            self.assertFalse(f.ran("systemctl", "start", "srv-storage.mount"))
            self.assertEqual(len(texts()), 1)
            self.assertIn("won't clear", texts()[0])
            f.fail = set()
            state = hns.sync(state, ENV)
            self.assertEqual(f.disk, "ok")
            state = hns.sync(state, ENV)
            self.assertEqual(state["disk_remounts"], 1)
            self.assertIn("back", texts()[-1])

    def test_a_second_stuck_mount_in_one_boot_is_told_again(self):
        with Fake(disk="ok", device=True, docker=True) as f:
            state = hns.sync({}, ENV)
            for episode in (1, 2):
                f.disk, f.fail = "dead", {"umount"}     # dropped, back, won't clear
                state = hns.sync(state, ENV)
                state = hns.sync(state, ENV)
                self.assertEqual(sum("won't clear" in t for t in texts()), episode)
                f.fail = set()                           # clears: remounted
                state = hns.sync(state, ENV)
                state = hns.sync(state, ENV)
                self.assertEqual(f.disk, "ok")

    def test_a_dead_mount_over_a_good_one_is_peeled_without_a_remount(self):
        with Fake(disk="dead", device=True, docker=True) as f:
            real = f.run

            def run(cmd, timeout=None):
                if cmd[0] == "umount":
                    f.calls.append(cmd)
                    f.disk = "ok"
                    return 0, ""
                return real(cmd, timeout)
            with mock.patch.object(hns, "run", run):
                state = hns.sync({}, ENV)
            self.assertFalse(f.ran("systemctl", "start", "srv-storage.mount"))
            self.assertNotIn("disk_remounts", state)
            self.assertNotIn("disk_remount_pending", state)

    def test_device_read_from_fstab(self):
        with Fake():
            self.assertEqual(hns.storage_device(), os.path.join(hns.BY_UUID, "11e8"))


class StateFile(unittest.TestCase):
    def test_round_trip_and_bad_file(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "sub", "state.json")
            with mock.patch.object(hns, "STATE_FILE", path):
                self.assertEqual(hns.load_state(), {})
                hns.save_state({"done": {"dns": "1.2.3.4"}})
                self.assertEqual(hns.load_state(), {"done": {"dns": "1.2.3.4"}})
                with open(path, "w") as f:
                    f.write("{broken")
                self.assertEqual(hns.load_state(), {})


if __name__ == "__main__":
    unittest.main()
