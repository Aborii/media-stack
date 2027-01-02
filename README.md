# MediaStack

Self-hosted media stack on a Raspberry Pi 5: acquisition, libraries, and the
apps that serve them. 26 containers across seven Compose stacks.

**Rebuilding on a new Pi? Read [REBUILD.md](REBUILD.md) first.** A lot of what
makes this work lives inside application databases rather than in any file
here, and it is invisible until something quietly does not work.

## Quick start

```bash
cp docker-compose.env.example docker-compose.env   # then fill it in

# the shared network, created once outside every stack
docker network create mediastack --driver bridge   --subnet 172.28.10.0/24 --gateway 172.28.10.1

for s in vpn arr media immich monitoring management postgres paperless tools household karakeep syncthing vaultwarden adguard opencloud home-domain; do
  (cd stacks/$s && docker compose up -d)
done
```

Or manage them from **Portainer** at `:9000`. Dockge was used for a while and
removed; the per-stack directory layout it required was kept because it is
useful on its own.

Per stack:

```bash
cd stacks/arr
docker compose up -d          # start
docker compose pull           # update images
docker compose logs -f sonarr
```

Everything is included from `docker-compose.yml`, so ordinary Compose commands
operate on the whole stack:

```bash
docker compose up -d              # start everything
docker compose up -d sonarr       # just one service
docker compose logs -f jellyfin
docker compose pull               # update images
docker compose down
```

## Services

| | Service | Port | Notes |
|---|---|---|---|
| **VPN** | gluetun | 8320 | ProtonVPN over WireGuard |
| | qbittorrent | 8200 | inside the tunnel |
| | prowlarr | 9696 | inside the tunnel |
| | flaresolverr | 8191 | inside the tunnel |
| | byparr | - | inside the tunnel, not published; gets Prowlarr past Cloudflare where FlareSolverr can't |
| **Automation** | sonarr | 8989 | TV |
| | radarr | 7878 | films |
| | bazarr | 6767 | subtitles |
| | subfill | 8097 | Arabic subtitles from a local model where Bazarr finds none, saved as `<video>.ar.machine.srt`; two nodes, the mini's CPU and the PC's GPU when it is awake; sign-in required, HTTPS mirror on 18097 |
| **Libraries** | jellyfin | 8096 | video |
| | kavita | 5000 | books, comics, manga |
| | audiobookshelf | 13378 | audiobooks, filed beside the ebooks in `books/` |
| | immich | 2283 | photos and video |
| **YouTube** | pinchflat | 8945 | downloads channels and playlists into `library/youtube` for Sonarr to import; on the `dev` tag, see `REBUILD.md` |
| | metube | 8082 | one-off downloads of any link into `youtube/` |
| **Management** | glance | 80 | the dashboard, sign-in required |
| | portainer | 9000 | container management |
| | idler | 3013 | picks the containers that sleep when idle and wake on the next visit; sign-in required |
| | tdarr | 8265 | transcode queue; the encoding runs on the node on the Windows desktop. How to use it: [TDARR.md](TDARR.md) |
| **Monitoring** | uptime-kuma | 3001 | service checks, defined by [`scripts/uptime-kuma-monitors.py`](scripts/uptime-kuma-monitors.py) |
| | scrutiny | 8081 | drive SMART health |
| | dozzle | 8888 | live container logs |
| | glances | - | host metrics, bound to the docker gateway |
| | beszel | 8091 | hardware history: per-core temperatures, CPU, iGPU load and power, disks, network |
| | grafana | 3010 | hardware dashboard with a chart per device, and what each container reads and writes on the media disk; fed by prometheus, node-exporter, intel-gpu-exporter and cadvisor, none of them published |
| | wud | 3002 | image update watcher, Telegram notices, never pulls |
| **Home** | prayer | 3003 | Dubai prayer times from IACAD, cached a year ahead; feeds the prayer tiles |
| | dawarich | 3004 | location history from the phone; keeps its own PostGIS and Redis |
| | actual | 5006 | budget; open it on `https://actual.home.almofleh.dev`, it needs a secure page |
| | homebox | 7745 | home inventory, receipts and warranties |
| | wallos | 8282 | subscriptions and renewal dates |
| | donetick | 2021 | chores and recurring tasks |
| | vikunja | 3456 | to-do lists and projects, like Todoist; phone apps sync to it |
| | karakeep | 3007 | saved links with a full copy of each page, searchable |
| | syncthing | 8384 | folder sync with the phone and PC; host network, files in `data/sync` |
| | vaultwarden | 8222 | passwords for the Bitwarden apps; use `https://vault.home.almofleh.dev` |
| **Network** | adguard | 3053 | ad and tracker blocking DNS on port 53; HTTPS mirror on 13053 |
| **Documents** | paperless | 8000 | scanned and digital documents, OCR in English and Arabic; inbox at `data/paperless-inbox`; day-to-day use in `stacks/paperless/README.md` |
| | paperless-gpt | 8001 (this host only) | reads each new document with a vision model on the PC's GPU, then names and tags it; runs only while the PC is on and not paused; see `pc/ollama/README.md` |
| | opencloud | 19200 | files in the browser, with its own sign-in; HTTPS only, at `https://cloud.home.almofleh.dev`; files in `data/opencloud` |
| | euro-office | 18095 | edits Word, Excel and PowerPoint files inside OpenCloud; opened from there |
| **Tools** | stirling-pdf | 8090 | PDF tools: merge, split, compress, OCR, sign |
| | convertx | 3006 | file format converter; files deleted after a day |
| | searxng | 8092 | private web search |
| | changedetection | 5010 | watches pages for changes, with a Chrome for JavaScript sites |
| | omnitools | 8094 | image, video, PDF and text tools that run in the browser; built with every engine inside, so nothing is fetched from outside; has a sign-in page |
| | firefox | 3011 | a full Firefox running on the mini, used from a web page; keeps its sign-ins; HTTPS only, use `https://firefox.home.almofleh.dev` |
| **Database** | postgres17 | 5432 | shared cluster, TLS required |

Every web page above also has a name with a real certificate,
`https://<name>.home.almofleh.dev` (Glance is the bare `home.almofleh.dev`).
The names are listed in [`stacks/home-domain/Caddyfile`](stacks/home-domain/Caddyfile).

## Network

Only the acquisition services are tunnelled:

```
          ┌── ProtonVPN ──┐
          │                │
     [ gluetun ] ← qbittorrent, prowlarr, flaresolverr, byparr
          │
  ════════╪════════ mediastack bridge ════════
          │
  sonarr radarr bazarr jellyfin kavita audiobookshelf
```

qBittorrent is tunnelled because BitTorrent announces your IP to every peer in
the swarm. Prowlarr, FlareSolverr and Byparr because some indexers are
geo-blocked. Nothing else benefits, and routing a media server through another
country only makes streaming slower.

Those four share gluetun's network namespace, so **they have no hostnames of
their own**. Two addresses that are easy to get wrong:

| From | To | Use |
|---|---|---|
| Sonarr, Radarr | qBittorrent | `gluetun:8200` — not `qbittorrent:8200` |
| Sonarr, Radarr | Prowlarr | `gluetun:9696` |
| Prowlarr | FlareSolverr | `http://localhost:8191` — same namespace |
| Prowlarr | Byparr | `http://localhost:8291` — same namespace |

If the tunnel drops, those four lose all connectivity rather than falling back
to the real connection. That is the kill switch working.

## Storage

```
/srv/storage/
├── appdata/                 container configs
└── data/                    Samba share
    └── media/               FOLDER_FOR_MEDIA
        ├── library/         tv, anime, arabic-shows, movies, comics, youtube (Pinchflat downloads)
        ├── torrents/        watch, incomplete, categories
        ├── books/           Kavita (ebooks), Audiobookshelf (audio beside them)
        ├── tdarr-cache/     Tdarr scratch space, safe to empty
        ├── youtube/         MeTube one-off downloads
        └── gallery/         Immich - app-managed, do not reorganise
```

**`library/` and `torrents/` must stay siblings under one parent.** That is what
lets the *arr apps hardlink an import instead of copying it — the file exists in
both places while using the disk space once. Mount the parent as a single volume
(`/data`), never the subfolders separately: two mounts look like two filesystems
inside the container and hardlinking silently degrades to copying.

Verify it works:

```bash
touch data/media/torrents/.t && ln data/media/torrents/.t data/media/library/.t
stat -c %h data/media/torrents/.t     # 2 means hardlinks work
```

Deleting the downloads copy of a hardlinked file frees no space until every link
is gone. That is correct, not a bug.

## Raspberry Pi notes

**No hardware video encoder.** The Pi 5 decodes H.265 but cannot encode at all,
so Jellyfin transcoding runs on CPU and is slow. Prefer direct play. This is also
why the Tdarr server here never encodes (`internalNode=false`): its node runs on
the Windows desktop, which has an NVENC-capable GPU.

**Immich machine learning runs on CPU.** Its accelerated images target Mali,
NVIDIA, Intel and Rockchip; the Pi 5's VideoCore VII matches none of them.

**`IMMICH_VERSION` is pinned.** Immich's database migrations are one-way — an
accidental major upgrade cannot be rolled back without restoring a dump. Read
the release notes before changing it.

## Configuration

`docker-compose.env` holds everything, and is gitignored because it contains
WireGuard keys and the Immich database password. `docker-compose.env.example`
lists what must be set.

Notable gluetun settings, and why:

- **No `VPN_ENDPOINT_IP`.** Pinning one server by IP leaves nothing to fail over
  to when the provider retires or overloads it, and it silently overrides
  `SERVER_COUNTRIES`. Name countries instead.
- **`VPN_PORT_FORWARDING=on`.** Without an inbound port no peer can initiate a
  connection, and transfers crawl. The UP command pushes each newly assigned
  port into qBittorrent, since a new one is issued on every reconnect.
- **`FIREWALL_OUTBOUND_SUBNETS` / `EXTRA_SUBNETS`.** Without these the firewall
  drops LAN traffic and every WebUI behind the tunnel becomes unreachable.

## Scripts

| | |
|---|---|
| `backup.sh` | Nightly, as root. Dumps every database, snapshots appdata, then packs a dated archive and hands it to the flush below. Posts the result to the Telegram backups topic, and a warning when the archive passes 6.5 GB (the PC refuses over 8 GB). Root is not optional - see below. |
| `flush-offsite.sh` | Sends any archive the PC has not accepted yet, newest first. Also runs on its own timer every 30 minutes, because the PC is rarely awake at 03:30. Posts late deliveries, refusals, and archives still undelivered after two days. |
| `notify-telegram.sh` | Sourced by the two above. Posts into `TELEGRAM_TOPIC_BACKUPS` with the shared bot, and never fails a backup because Telegram was unreachable. |
| `install-offsite-flush.sh` | One-off. Installs and starts that timer. |
| `backup-opencloud.sh` | Nightly at 03:10, as aborii. Stops OpenCloud, snapshots its files, metadata and config onto the NVMe, checks the copy, starts it again. See below. |
| `restore-test-opencloud.sh` | Restores a snapshot into a scratch folder and a throwaway OpenCloud on localhost, and can fetch a file back through it. Never touches the live one. |
| `install-opencloud-backup.sh` | One-off. Creates `/srv/backups/opencloud` and enables the timer. |
| `backup-immich.sh` | Nightly at 02:30, as aborii. Copies Immich's photos while it runs, then stops it for seconds, dumps the database and copies what changed. See below. |
| `restore-test-immich.sh` | Boots a throwaway Immich on a snapshot (photos mounted under a scratch overlay, never copied or written) and can fetch a photo back through it. |
| `install-immich-backup.sh` | One-off. Creates `/srv/backups/immich` and enables the timer. |
| `tailscale-https.sh` | Puts every web UI behind a real certificate on the tailnet. |
| `vpn-health.sh` | Tells a genuine VPN drop apart from a reboot. |
| `qbit-port-sync.sh` | Pushes Proton's forwarded port into qBittorrent, which changes on every reconnect. |
| `post-boot-check.sh` | What to run after a reboot, since services take ~8 minutes to fully answer. |
| `uptime-kuma-*.py` | Recreate the monitors, notifications and status page. |
| `jellyfin-nfo-titles.py` | Fixes movies that show a release name like "Ella Enchanted (2004) [BluRay] [720p]" in Jellyfin. The title comes from the download's `.nfo`, which Jellyfin trusts over TMDB. Strips the `[...]` tags, bare tags at the end like `1080p`, and the year from those titles, then uses the official `<originaltitle>` when the two only differ in punctuation ("Dont Look Up" becomes "Don't Look Up"). Dry run by default, `--apply` backs up then rewrites. Refresh the Movies library afterwards ("Search for missing metadata"). |
| `reorganise-media.sh` | One-off, reshapes a migrated media tree into the layout above. `--dry-run`, and refuses to run during a transfer. |

**`backup.sh` must run as root.** `appdata/immich/postgres` and
`appdata/postgres17/data` are mode 700 owned by the container's user. A copy
running as you hits permission denied, **skips them, and reports success** -
which is how Immich once arrived here with 61 GB of photos and an empty
database.

## Backups

Nightly at 03:30. Databases are dumped rather than copied, because a live
PostgreSQL directory copied file-by-file can capture a state that will not
replay. Regenerable data - transcodes, thumbnails, posters, ML models, 35 of
appdata's 36 GB - is excluded; what is kept is the ~1 GB of configuration.

All of that lands on the same disk it is backing up, which covers a bad delete
but not the disk dying. So the last step packs one dated archive and **uploads
it to the PC**, where a small receiver (`receiver/`) verifies the checksum, the
gzip magic and the tar header before keeping it.

The Pi pushes; the PC never reaches in. That way nothing on the PC holds
standing credentials to the Pi. See `receiver/README.md`.

**The upload is a queue, not a single attempt.** An archive with no `.sent`
marker beside it in `backups/offsite/` has not been accepted, and
`media-stack-offsite-flush.timer` retries every 30 minutes until it has. This
matters because the retry used to be "tomorrow's backup run" - so a PC that is
off at 03:30 but awake all day received nothing at all, ever. Staging retention
also used to keep "the 3 newest" without checking whether they had been sent,
which quietly deleted un-uploaded archives to make room for newer un-uploaded
ones.

Now delivered archives are pruned to 3 and undelivered ones are never dropped to
make room - only if the queue passes 14, which means a fortnight offline and
prints accordingly. An archive the receiver *refuses* (bad checksum, not a tar)
gets a `.bad` marker and stops being retried, so one corrupt file cannot spend
every half hour re-uploading itself.

### OpenCloud

OpenCloud's files live on the USB disk, so its copy goes to the NVMe instead:
`/srv/backups/opencloud/<stamp>/`, 14 nightly snapshots hard-linked to each
other, so only changed files take new space. Each one holds `data/` (the files,
`.oc-nodes`, `idm`, `nats`, `search`), `config/` (the secrets they were written
with) and `image` (the version that wrote them).

OpenCloud is **stopped for the copy** - its docs say a consistent backup needs
that, and there is no read-only mode. At today's size that is seconds; the
Telegram message and the dashboard report how long. Extended attributes are
kept (`rsync -X`): OpenCloud stores ids on its folders that way.

A copy that does not match the source exactly (counted while OpenCloud is
stopped), or that is under half the last snapshot and over 1 GB smaller, is not
kept and nothing is rotated. `ALLOW_SHRINK=1` once after a real mass delete. The
run refuses before stopping anything when the NVMe would be left with under
50 GB free, and if a run dies with OpenCloud stopped, the next one starts it
and says so.

Restoring, to try it:

    RESTORE_USER=<you> RESTORE_PASSWORD=<yours> RESTORE_FILE=<path in your files> \
      scripts/restore-test-opencloud.sh

To restore for real: stop OpenCloud, move `/srv/storage/data/opencloud` and
`/srv/appdata/opencloud/config` aside, `rsync -aHAX` the snapshot's `data/` and
`config/` back to those paths, check the image in `image` matches the compose
file, and start it.

### Immich

The same shape as OpenCloud, in `/srv/backups/immich/<stamp>/`: `library/`
(the photos, from the USB disk), `upload/`, `profile/`, `db/immich-db.sql.gz`,
and the two images that wrote them. 14 nights, hard-linked, so a night with no
new photos costs about the size of the database dump (~50 MB).

Immich is stopped only for the second of two copies. The first runs while it
is up and moves nearly everything; then the server stops, the database is
dumped, the few files that changed are copied, everything is counted, and it
starts again. The database container stays up throughout.

Thumbnails and transcoded videos (24 GB) are left out: Immich rebuilds them.
After a restore, run Administration > Jobs > Generate Thumbnails and Transcode
Videos.

Trying a restore (the API key must exist in the snapshot's database - make one
under Account Settings > API Keys):

    RESTORE_API_KEY=<key> scripts/restore-test-immich.sh

To restore for real, follow Immich's own command-line restore with the
snapshot's dump: fresh database, `gunzip | psql --single-transaction`, then
`rsync -aH` `library/`, `upload/` and `profile/` back to their paths. Before the
first start, create `thumbs/`, `encoded-video/` and `backups/` in
`/srv/appdata/immich/server`, each holding a `.immich` file: the restored
database remembers checking them, and Immich will not start without them.

## Remote access

Tailscale runs on the host, not in a container, so the whole Pi joins the
tailnet and every service is reachable on its normal port. Nothing is exposed to
the internet - only devices signed into the tailnet can reach it that way.

The LAN is **also** allowed through the firewall, deliberately: a Pi reachable
only over Tailscale becomes unreachable from the same room whenever the internet
drops, which is a poor failure mode for local storage.

**Use `http://aboriis-mini` everywhere**, not the long tailnet name and not
`.local`. It is the only form that resolves in all three cases - the router
answers for the DHCP hostname at home, mDNS covers it as a fallback, and
MagicDNS covers it remotely. It also keeps the dashboard's sign-in cookie on one
host, so a session follows you between home and the tailnet.

| Reachable at | |
|---|---|
| Dashboard | `http://aboriis-mini` |
| Portainer | `:9000` |
| Immich | `:2283` |
| Jellyfin | `:8096` |
| Uptime Kuma | `:3001` |
| Dawarich | `:3004` |

`scripts/tailscale-https.sh` can put the same services behind real certificates
on the tailnet, on the normal port plus 10000. It is **switched off** - it worked,
but it gave every service a second URL that only applied from some places, and
the dashboard had no way to tell which. `REBUILD.md` has the reasoning.

`.local` is mDNS - a local broadcast that cannot cross Tailscale - so links
built on it work at home and die remotely.

**Subnet routing is advertised but needs approving** in the Tailscale admin
console under Machines → aboriis-mini → Edit route settings. Until then the Pi
itself is reachable but other devices on the home LAN are not. It also needs
IP forwarding enabled on the host to work properly.

**Consider disabling key expiry** for this machine. Tailscale expires device
keys every 180 days by default, and a headless server then silently drops off
the tailnet until someone re-authenticates it.
