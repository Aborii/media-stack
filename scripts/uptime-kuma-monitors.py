#!/usr/bin/env python3
"""Create the media-stack monitors in Uptime Kuma.

Monitors only. Putting them on the status page is uptime-kuma-status-page.py,
run straight after this one: it carries the patches the library needs against
Uptime Kuma v2. This script used to save the page itself through the
library's unpatched get_status_page, which reads r2["incident"] - a key v2
omits when there is no incident - so every run crashed after the monitors
were added.

Every URL was verified with curl FROM INSIDE the uptime-kuma container before
being added, so none of them 404. Container names are used rather than
aboriis-mini because Uptime Kuma sits on the same bridge - checking via the host
would bounce off the firewall and test the wrong path.
"""
import sys, time
from uptime_kuma_api import UptimeKumaApi, MonitorType

# uptime-kuma-api 1.2.1 targets Uptime Kuma v1. v2.5.3 added monitor.conditions
# as NOT NULL, which the library never sends, so every insert fails with a
# SQLITE_CONSTRAINT error. Supply the field it does not know about.
_orig = UptimeKumaApi._build_monitor_data
def _patched(self, **kwargs):
    d = _orig(self, **kwargs)
    d.setdefault("conditions", [])
    return d
UptimeKumaApi._build_monitor_data = _patched

OK2XX = ["200-299"]
# Ranges must be individual buckets - "200-399" is rejected as one value.
OK3XX = ["200-299", "300-399"]   # services that redirect to a login page
OK4XX = ["200-299", "300-399", "400-499"]   # Bazarr API needs a key

HTTP = [
    ("Jellyfin",       "http://jellyfin:8096/health",               OK2XX),
    ("Immich",         "http://immich_server:2283/api/server/ping", OK2XX),
    ("Sonarr",         "http://sonarr:8989/ping",                   OK2XX),
    ("Radarr",         "http://radarr:7878/ping",                   OK2XX),
    ("Prowlarr",       "http://gluetun:9696/ping",                  OK2XX),
    # Both sleep when idle (stacks/idler); the idler page answers for them,
    # 200 awake or asleep on purpose, 503 when crashed.
    ("Kavita",         "http://idler:8081/status/kavita",           OK2XX),
    ("Audiobookshelf", "http://idler:8081/status/audiobookshelf",   OK2XX),
    ("Pinchflat",      "http://pinchflat:8945/healthcheck",         OK2XX),
    ("MeTube",         "http://metube:8081/",                       OK2XX),
    # The dashboard. Not "/", which 303s to the login page once auth is on -
    # /api/healthz answers 200 and needs no session.
    ("Glance",         "http://glance:8080/api/healthz",            OK2XX),
    ("Portainer",      "http://portainer:9000/api/system/status",   OK2XX),
    ("Tdarr",          "http://tdarr:8265/",                        OK2XX),
    ("Dozzle",         "http://dozzle:8080/healthcheck",            OK2XX),
    ("qBittorrent",    "http://gluetun:8200/",                      OK2XX),
    ("Scrutiny",       "http://scrutiny:8080/",                     OK3XX),
    ("Bazarr",         "http://bazarr:6767/",                       OK4XX),
    # /healthz needs no session; everything else redirects to the sign-in.
    ("subfill",        "http://subfill:8080/healthz",               OK2XX),
    # Hardware monitoring. Beszel's health endpoint answers 200 with no session.
    ("Beszel",         "http://beszel:8090/api/health",             OK2XX),
    # Grafana sleeps when idle (stacks/idler), and asleep it does not resolve
    # at all. The idler page answers for it: 200 awake or asleep on purpose,
    # 503 when it crashed.
    ("Grafana",        "http://idler:8081/status/grafana",          OK2XX),
    # Whether sleeping apps can wake (stacks/idler). The idler page asks
    # Sablier, which publishes on 127.0.0.1 only; 503 when it does not answer.
    ("Sablier",        "http://idler:8081/status/sablier",          OK2XX),
]

api = UptimeKumaApi("http://127.0.0.1:3001", wait_events=0.5)
api.login(sys.argv[1], sys.argv[2])
try:
    existing = {m["name"]: m["id"] for m in api.get_monitors()}

    # Remove the throwaway monitor left by the compatibility test.
    if "ZZ-test" in existing:
        api.delete_monitor(existing.pop("ZZ-test"))
        print("  removed ZZ-test")

    ids = []
    for name, url, codes in HTTP:
        if name in existing:
            print("  skip   %s (exists)" % name); ids.append(existing[name]); continue
        r = api.add_monitor(type=MonitorType.HTTP, name=name, url=url,
                            interval=60, retryInterval=60, maxretries=2,
                            accepted_statuscodes=codes)
        ids.append(r["monitorID"]); time.sleep(0.3)
        print("  added  %-16s %s" % (name, url))

    print("")
    print("  %d monitors" % len(ids))
    print("  next: uptime-kuma-status-page.py puts them on the status page")
finally:
    api.disconnect()
