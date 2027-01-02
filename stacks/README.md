# Stacks

One directory per stack, each with its own `compose.yaml`, managed either by
Dockge at `:5001` or by `docker compose` from inside the directory.

| Stack | Contains |
|---|---|
| `vpn` | gluetun, qbittorrent, prowlarr, flaresolverr, byparr |
| `arr` | sonarr, radarr, bazarr |
| `subfill` | subfill and its sign-in page: translates subtitles to Arabic when Bazarr finds none, on the `ollama` stack's CPU model and on the PC's GPU when it is awake; also lists Arabic subtitles that are out of sync, each with a Fix button - see its compose header |
| `ollama` | the local model server, CPU only: embeddings, and subfill's translation model |
| `media` | jellyfin, kavita, audiobookshelf |
| `immich` | server, machine-learning, postgres, valkey |
| `monitoring` | uptime-kuma, scrutiny, dozzle, glances, wud |
| `paperless` | paperless-ngx, valkey, tika, gotenberg (database in `postgres`), paperless-gpt (models in `ollama`) |
| `prayer` | Dubai prayer times from IACAD, cached a year ahead, for the dashboard tiles |
| `glance` | the dashboard, on port 80, configured in `examples/glance/glance.yml` |
| `youtube` | pinchflat (channels and playlists, imported by Sonarr), metube (one-off downloads) |
| `dawarich` | location history, with its own PostGIS and Redis - see the compose header for why it is not on the shared cluster |
| `tools` | stirling-pdf, convertx, searxng, changedetection with its Chrome |
| `household` | actual, homebox, wallos, donetick, vikunja - each on SQLite in its own appdata folder |
| `karakeep` | karakeep, its Meilisearch and its Chrome |
| `syncthing` | syncthing, on the host network so peers can connect directly |
| `vaultwarden` | vaultwarden, with HTTPS from `tailscale serve` so the Bitwarden apps trust it |
| `idler` | the idler page, which picks the containers that sleep when idle, and sablier, which stops them and wakes them on the next visit - see its compose header |
| `home-domain` | every web UI at `<name>.home.almofleh.dev` with a real certificate, and the updater that keeps those names on the mini's LAN address - see its compose header |
| `opencloud` | OpenCloud and Euro-Office, HTTPS only through tls-proxy - see its compose header |
| `adguard` | AdGuard Home, DNS on port 53 - systemd-resolved must free the port first, see its compose header |
| `dockge` | the UI itself |

## Three things that are load-bearing

**The `vpn` stack cannot be split up.** `network_mode: service:gluetun` only
resolves within one Compose project. Split them and it degrades to
`container:gluetun`, which creates no startup ordering and silently kills
networking in all the others whenever gluetun restarts.

**`mediastack` is created outside every stack**, so no single stack owns it and
bringing one down cannot take the others' networking with it:

```bash
docker network create mediastack --driver bridge \
  --subnet 172.28.10.0/24 --gateway 172.28.10.1
```

**Do not set `COMPOSE_PROJECT_NAME`.** With it set, every directory resolves to
the same project and Compose merges them back into one - Dockge would show a
single stack. Each directory takes its own name as the project instead.

## The env file

One real file at the repo root, symlinked into each stack:

```
docker-compose.env          <- the only real copy, gitignored
stacks/*/.env               -> symlink to it
```

Compose only reads `.env` from the compose file's own directory; it does not
search parent directories. Editing the real file changes every stack at once.

## Addresses that look wrong and are not

qBittorrent and Prowlarr share gluetun's network namespace and have no
hostname on the bridge. From other stacks they are reached at:

| Service | Address |
|---|---|
| qBittorrent | `gluetun:8200` |
| Prowlarr | `gluetun:9696` |
| FlareSolverr, from Prowlarr | `http://localhost:8191` |
| Byparr, from Prowlarr | `http://localhost:8291` |
