"""Tests for home_net_sync. Standard library only, no network:

    python3 -I scripts/test_home_net_sync.py
"""

import json
import os
import sys
import tempfile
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
                 docker=True):
        self.calls = []
        self.firewall_off = firewall_off
        self.ts_routes = ts_routes or ["192.168.70.0/24"]
        self.tunnel = tunnel_routes if tunnel_routes is not None else ["192.168.70.0/24"]
        self.dns = {"home.example.dev": dns_content, "*.home.example.dev": dns_content}
        # disk: "ok", "dead" (pulled out while mounted) or "missing".
        self.disk = disk or ("ok" if mounted else "missing")
        self.device = device if device is not None else self.disk == "ok"
        self.docker = docker
        self.fail = set(fail)
        self.patches = []

    def run(self, cmd, timeout=None):
        self.calls.append(cmd)
        line = " ".join(cmd)
        for f in self.fail:
            if f in line:
                return 1, ""
        if cmd[:4] == ["ip", "-4", "-o", "addr"]:
            return 0, ADDR
        if cmd[:4] == ["ip", "-4", "route", "show"]:
            return 0, ROUTE
        if cmd[:3] == ["tailscale", "debug", "prefs"]:
            return 0, json.dumps({"AdvertiseRoutes": self.ts_routes})
        if cmd[:2] == ["tailscale", "set"]:
            self.ts_routes = cmd[2].split("=", 1)[1].split(",")
            return 0, ""
        if "is-enabled" in cmd:
            return (1 if self.firewall_off else 0), ""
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
            return 0, os.path.join(self.dir.name, "sdb1") + " rw,noatime"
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

    def test_the_hotspot_is_not_a_home_network(self):
        hot = "7: wlp132s0f0    inet 10.42.0.1/24 brd 10.42.0.255 scope global wlp132s0f0"
        self.assertIsNone(hns.home_network(hot, "default via 10.42.0.1"))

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
                                         "dns": "192.168.71.182", "firewall": "boot-1:192.168.71.0/24"})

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
            self.assertEqual(hns.load_state().get("disk_alerted"), "boot-1")

    def test_firewall_again_after_a_reboot_on_the_same_network(self):
        state = self.last()
        state["done"].update({"tailscale": "192.168.71.0/24", "tunnel": "192.168.71.0/24",
                              "dns": "192.168.71.182", "firewall": "boot-0:192.168.71.0/24"})
        with Fake(ts_routes=["192.168.71.0/24"], tunnel_routes=["192.168.71.0/24"],
                  dns_content="192.168.71.182") as f:
            state = hns.sync(state, ENV)
        self.assertTrue(f.ran("env", "WAN_IF=wlp132s0f0"))
        self.assertEqual(state["done"]["firewall"], "boot-1:192.168.71.0/24")

    def test_second_run_does_nothing(self):
        with Fake() as f:
            state = hns.sync({}, ENV)
            f.calls.clear()
            hns.sync(state, ENV)
        self.assertFalse(f.ran("tailscale"))
        self.assertFalse(f.ran("tunnel", "route"))
        self.assertFalse(f.ran("dns_records"))
        self.assertFalse(f.ran("env", "WAN_IF"))

    def test_a_failed_step_is_retried_and_the_rest_still_run(self):
        with Fake(fail=("cloudflared",)) as f:
            state = hns.sync(self.last(), ENV)
        self.assertEqual(state["done"]["tunnel"], "192.168.70.0/24")
        self.assertEqual(f.ts_routes, ["192.168.71.0/24"])
        self.assertEqual(set(f.dns.values()), {"192.168.71.182"})
        with Fake() as f:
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


class Storage(unittest.TestCase):
    def test_missing_disk_alerts_once_per_boot(self):
        with Fake(mounted=False):
            state = hns.sync({}, ENV)
            self.assertEqual(hns.telegram.call_count, 1)
            self.assertIn("storage disk", hns.telegram.call_args[0][1])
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
        with Fake(disk="dead", device=False):
            self.assertEqual(hns.storage_state(), "dead")
            state = hns.sync({}, ENV)
            self.assertEqual(hns.telegram.call_count, 1)
            self.assertIn("missing", hns.telegram.call_args[0][1])
        self.assertTrue(state["disk_recovering"])

    def test_disk_plugged_back_under_a_dead_mount_is_recovered(self):
        with Fake(disk="dead", device=True, docker=False) as f:
            state = hns.sync({}, ENV)
            self.assertTrue(f.ran("umount", "-l"))
            self.assertTrue(f.ran("systemctl", "start", "srv-storage.mount"))
            self.assertTrue(f.ran("systemctl", "start", "--no-block", "docker.service"))
            self.assertEqual(f.disk, "ok")
            hns.telegram.assert_not_called()
        self.assertTrue(state["disk_recovering"])

    def test_disk_back_without_a_dead_mount_is_mounted_without_umount(self):
        with Fake(disk="missing", device=True, docker=False) as f:
            hns.sync({}, ENV)
            self.assertFalse(f.ran("umount"))
            self.assertTrue(f.ran("systemctl", "start", "srv-storage.mount"))
            self.assertTrue(f.ran("--no-block", "docker.service"))

    def test_docker_up_after_recovery_sends_one_note_and_clears_the_flag(self):
        with Fake(disk="ok", docker=True) as f:
            state = hns.sync({"disk_recovering": True, "disk_alerted": "boot-1"}, ENV)
            self.assertFalse(f.ran("--no-block"))
            self.assertEqual(hns.telegram.call_count, 1)
            self.assertIn("back", hns.telegram.call_args[0][1])
            hns.sync(state, ENV)
            self.assertEqual(hns.telegram.call_count, 1)
        self.assertNotIn("disk_recovering", state)
        self.assertNotIn("disk_alerted", state)

    def test_docker_stopped_by_hand_is_left_alone(self):
        with Fake(disk="ok", docker=False) as f:
            state = hns.sync({}, ENV)
            self.assertFalse(f.ran("start", "docker.service"))
            hns.telegram.assert_not_called()
        self.assertNotIn("disk_recovering", state)

    def test_mount_that_fails_alerts_and_keeps_trying(self):
        with Fake(disk="missing", device=True, docker=False, fail=("srv-storage.mount",)) as f:
            state = hns.sync({}, ENV)
            self.assertEqual(hns.telegram.call_count, 1)
            self.assertFalse(f.ran("--no-block"))
            f.fail = set()
            state = hns.sync(state, ENV)
            self.assertEqual(f.disk, "ok")
            self.assertTrue(f.ran("--no-block", "docker.service"))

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
