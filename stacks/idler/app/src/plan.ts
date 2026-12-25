// The rules, with no Docker and no files: which containers may sleep, which
// addresses can wake them, and the two kinds of settings an app needs.
//
//   - compose.override.yaml beside the stack's compose file: Sablier's labels
//     on every container that sleeps, and, for an old port that should wake
//     the app, that port moved to 127.0.0.1 so home-proxy can take it. Compose
//     loads the file by itself, so a later `docker compose up` in that folder
//     keeps both (not one run from another checkout of the repo).
//   - two Caddy files home-proxy imports: names.caddy inside the home-name
//     site (ahead of the Caddyfile's own lines, so it wins) and sites.caddy
//     for the old ports.
import type { Binding, Container } from './docker.ts';
import type { HomeName } from './caddyfile.ts';
import { editorLines, EDITORS } from './editors.ts';

export type Member = { container: string; service: string; restartAlways: boolean };

export type Address =
  | { kind: 'name'; key: string; name: string; owner: string; port: number; upstreamHost: boolean }
  | { kind: 'port'; key: string; owner: string; ownerService: string; port: number; target: number; backend: number };

export type App = {
  id: string; // Sablier's group: the first member's container name
  project: string;
  workingDir: string;
  configFiles: string[];
  members: Member[];
  idle: string;
  addresses: Address[];
  enabledAt: number;
  // Only opening or reloading a page wakes it. For an app whose open tab
  // reconnects by itself (Firefox): otherwise a forgotten tab wakes it again
  // seconds after every sleep. Not for one a phone app uses.
  pageOnly?: boolean;
};

export type State = {
  apps: Record<string, App>;
  // A service's ports as its own compose file publishes them, kept from the
  // first time one of them was moved, so the override can list them all.
  // Keyed by the stack's folder, then the service.
  originalPorts: Record<string, Record<string, string[]>>;
  // What each container used when last seen awake, for "saving" figures.
  lastMemory: Record<string, number>;
};

export const IDLE_CHOICES = ['15m', '30m', '1h', '2h', '4h', '8h', '24h'] as const;
export const DEFAULT_IDLE = '1h';
export const OVERRIDE_MARK = '# Written by the idler page (stacks/idler). Edit it there, not here.';

// The pieces everything else stands on. Each sleeping would break more than
// it saves: the proxy and Sablier wake the others, the database and the VPN
// carry other apps, DNS and the dashboard must always answer.
const LOCKED: Record<string, string> = {
  'home-proxy': 'wakes the others',
  'home-dns': 'keeps the home names pointing here',
  'tls-proxy': 'serves the HTTPS ports',
  sablier: 'does the sleeping and waking',
  'idler-dockerproxy': "is Sablier's way to Docker",
  idler: 'is this page',
  'idler-login': "is this page's sign-in",
  dockerproxy: 'is the dashboard\'s way to Docker',
  postgres17: 'is the database other apps share',
  gluetun: 'is the VPN other apps go through',
  adguard: 'answers DNS',
  glance: 'is the dashboard',
  'uptime-kuma': 'watches the others',
  // The nightly backups stop these for a consistent copy and start them
  // again; a wake in between would write during the copy.
  immich_server: 'is stopped and started by the nightly Immich backup',
  immich_postgres: 'is dumped by the nightly Immich backup',
  opencloud: 'is stopped and started by the nightly OpenCloud backup',
  // Dumped while running; asleep, the backup would skip it without a word.
  dawarich_db: 'is dumped by the nightly backup',
  // Glance reads both all day, and its polls wake nothing.
  glances: "feeds the dashboard's tiles",
  'glances-cpu': "feeds the dashboard's tiles",
};

export function isLoopback(ip: string): boolean {
  return ip === '127.0.0.1' || ip === '::1' || ip.startsWith('127.');
}

const OVERRIDE_NAMES = /(^|\/)(docker-)?compose\.override\.ya?ml$/;

// Compose records every file it loaded on the container, the override
// included; the stack's own files are the rest.
export function withoutOverride(files: string[]): string[] {
  return files.filter((f) => !OVERRIDE_NAMES.test(f));
}

export function overrideNameFor(configFile: string): string {
  return /(^|\/)docker-compose\.ya?ml$/.test(configFile) ? 'docker-compose.override.yml' : 'compose.override.yaml';
}

export function lockReason(c: Container, foreignOverride: boolean): string | null {
  if (LOCKED[c.name]) return `It ${LOCKED[c.name]}.`;
  if (!c.project || !c.service || !c.workingDir || c.configFiles.length === 0) return 'It was not started by docker compose, so its settings cannot be changed.';
  if (foreignOverride) return 'Its stack already has its own compose override file.';
  return null;
}

// Web addresses this container can be reached at: its home names, and its
// old ports on the network for those names. Ports with no home name are not
// known to speak HTTP, so they are left alone.
export function addressesOf(c: Container, homeNames: HomeName[], taken: Set<number>): Address[] {
  const out: Address[] = [];
  const seen = new Set<number>();
  for (const b of c.bindings) {
    if (b.proto !== 'tcp' || seen.has(b.hostPort)) continue;
    seen.add(b.hostPort);
    const names = homeNames.filter((h) => h.port === b.hostPort);
    if (names.length === 0) continue;
    for (const h of names) out.push({ kind: 'name', key: `name:${h.name}`, name: h.name, owner: c.name, port: b.hostPort, upstreamHost: h.upstreamHost });
    if (!isLoopback(b.hostIp) && c.service) {
      out.push({ kind: 'port', key: `port:${b.hostPort}`, owner: c.name, ownerService: c.service, port: b.hostPort, target: b.target, backend: pickBackend(b.hostPort, taken) });
    }
  }
  return out;
}

export function pickBackend(port: number, taken: Set<number>): number {
  let p = port + 20000 <= 65535 ? port + 20000 : 40000;
  while (taken.has(p)) p = p >= 65535 ? 40000 : p + 1;
  return p;
}

export function portString(b: Binding): string {
  const proto = b.proto === 'tcp' ? '' : `/${b.proto}`;
  return b.hostIp ? `${b.hostIp}:${b.hostPort}:${b.target}${proto}` : `${b.hostPort}:${b.target}${proto}`;
}

function q(s: string): string {
  return JSON.stringify(s);
}

// The override for one stack, from every app in it; null when none needs one.
export function overrideYaml(apps: App[], originalPorts: Record<string, string[]>): string | null {
  type Svc = { labels: Record<string, string>; restart?: string; ports?: string[] };
  const services = new Map<string, Svc>();
  const svc = (name: string) => {
    let s = services.get(name);
    if (!s) services.set(name, (s = { labels: {} }));
    return s;
  };
  for (const app of apps) {
    // Traffic counts as use only on the containers people reach. An app's
    // chatter with its own database would keep it awake for good.
    const reached = new Set(app.addresses.map((a) => a.owner).filter((o) => app.members.some((m) => m.container === o)));
    if (reached.size === 0) reached.add(app.id);
    for (const m of app.members) {
      const s = svc(m.service);
      s.labels['sablier.enable'] = 'true';
      s.labels['sablier.group'] = app.id;
      if (reached.has(m.container)) {
        s.labels['sablier.activity.enable'] = 'true';
        s.labels['sablier.activity.session-duration'] = app.idle;
      }
      // With `always`, Docker starts a sleeping container again whenever
      // the daemon restarts.
      if (m.restartAlways) s.restart = 'unless-stopped';
    }
    for (const a of app.addresses) {
      if (a.kind !== 'port') continue;
      const s = svc(a.ownerService);
      const base = s.ports ?? [...(originalPorts[a.ownerService] ?? [])];
      s.ports = base.map((p) => (portMatches(p, a.port) ? `127.0.0.1:${a.backend}:${a.target}` : p));
      if (!s.ports.some((p) => p === `127.0.0.1:${a.backend}:${a.target}`)) s.ports.push(`127.0.0.1:${a.backend}:${a.target}`);
    }
  }
  if (services.size === 0) return null;
  const lines = [OVERRIDE_MARK, 'services:'];
  for (const name of [...services.keys()].sort()) {
    const s = services.get(name)!;
    lines.push(`  ${q(name)}:`);
    if (Object.keys(s.labels).length) {
      lines.push('    labels:');
      for (const [k, v] of Object.entries(s.labels)) lines.push(`      ${q(k)}: ${q(v)}`);
    }
    if (s.restart) lines.push(`    restart: ${q(s.restart)}`);
    if (s.ports) {
      lines.push('    ports: !override');
      for (const p of s.ports) lines.push(`      - ${q(p)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

// "8090:8080", "0.0.0.0:8090:8080/tcp" and so on, for host port 8090.
function portMatches(spec: string, hostPort: number): boolean {
  const parts = spec.replace(/\/(tcp|udp|sctp)$/, '').split(':');
  if (parts.length < 2) return false;
  return Number(parts[parts.length - 2]) === hostPort;
}

function displayOf(app: App): string {
  const name = app.addresses.find((a) => a.kind === 'name');
  const raw = name && name.kind === 'name' ? name.name : app.id;
  return raw.replace(/[^A-Za-z0-9._-]/g, '-');
}

// Asks Sablier to wake the app. Page only is the page half of the Caddyfile's
// `wake`, written out here because a snippet of its own would need home-proxy
// restarted to load; without the other half, a background request goes
// straight to the app and fails while it sleeps. An editor (editors.ts) is
// always page only, besides its own way of opening a document.
function wakeLines(key: string, app: App, display: string): string[] {
  if (!app.pageOnly && !EDITORS[app.id]) return [`\timport wake ${key} ${app.id} ${display} ${app.idle}`];
  return [
    `\t@${key}_page header Accept *text/html*`,
    `\tsablier @${key}_page http://127.0.0.1:10000 {`,
    `\t\tgroup ${app.id}`,
    `\t\tsession_duration ${app.idle}`,
    '\t\tdynamic {',
    `\t\t\tdisplay_name ${display}`,
    '\t\t}',
    '\t}',
  ];
}

// Sablier calls an app with no health check ready as soon as its container
// runs, which can be seconds before it answers. So home-proxy keeps trying for
// a while instead of giving a 502. It sends a request again only if the app
// never took it, or if it is a GET (Caddy's own rule), so nothing is saved
// twice. Not for an app only a page visit wakes: its background requests are
// meant to fail at once while it sleeps, not to wait here.
const WAIT_FOR_START = '\tlb_try_duration 15s';
const waits = (app: App) => !app.pageOnly && !EDITORS[app.id];

// What home-proxy imports. When Sablier does not answer, its handler ends the
// request with a 500 before it reaches the app; handle_errors then sends it
// there anyway, so an app that is up keeps working without Sablier. Ports in
// `skipPorts` are left out: something else holds them, and a Caddy that cannot
// bind a port does not start at all.
export function caddyFiles(apps: App[], skipPorts: Set<number> = new Set()): { names: string; sites: string } {
  const moved = new Map<string, number>(); // owner:port -> backend
  for (const app of apps) for (const a of app.addresses) if (a.kind === 'port' && !skipPorts.has(a.port)) moved.set(`${a.owner}:${a.port}`, a.backend);
  const names: string[] = ['# Written by the idler page (stacks/idler). Imported by home-proxy.'];
  const sites: string[] = [...names];
  let n = 0;
  for (const app of [...apps].sort((a, b) => a.id.localeCompare(b.id))) {
    const display = displayOf(app);
    for (const a of app.addresses) {
      if (a.kind === 'name') {
        const key = `idler_n${n++}`;
        const port = moved.get(`${a.owner}:${a.port}`) ?? a.port;
        const proxy = [
          `reverse_proxy 127.0.0.1:${port} {`,
          ...(a.upstreamHost ? ['\theader_up Host {upstream_hostport}'] : []),
          '\theader_down Location "^http://(.*)$" "https://$1"',
          '}',
        ];
        const first = waits(app) ? [...proxy.slice(0, -1), WAIT_FOR_START, '}'] : proxy;
        names.push(
          `@${key} host ${a.name}.{$HOME_DOMAIN}`,
          `handle @${key} {`,
          ...(EDITORS[app.id] ? editorLines(key, app, proxy).map((l) => `\t${l}`) : []),
          ...wakeLines(key, app, display),
          ...first.map((l) => `\t${l}`),
          '}',
          // An editor also leans on this page, which gives a 502 when it is down.
          `handle_errors 500${EDITORS[app.id] ? ' 502' : ''} {`,
          `\t@${key}_down host ${a.name}.{$HOME_DOMAIN}`,
          `\thandle @${key}_down {`,
          ...proxy.map((l) => `\t\t${l}`),
          '\t}',
          '}',
        );
      } else if (!skipPorts.has(a.port)) {
        const key = `idler_p${a.port}`;
        const proxy = `reverse_proxy 127.0.0.1:${a.backend}`;
        const first = waits(app) ? [`${proxy} {`, WAIT_FOR_START, '}'] : [proxy];
        sites.push(`http://:${a.port} {`, ...wakeLines(key, app, display), ...first.map((l) => `\t${l}`), '\thandle_errors 500 {', `\t\t${proxy}`, '\t}', '}');
      }
    }
  }
  return { names: `${names.join('\n')}\n`, sites: `${sites.join('\n')}\n` };
}

export type Drift = { problems: string[]; portConflicts: number[] };

// Where the running containers no longer match what the app needs: someone
// recreated one without the override, or removed it.
export function driftOf(app: App, byName: Map<string, Container>): Drift {
  const problems: string[] = [];
  const portConflicts: number[] = [];
  for (const m of app.members) {
    const c = byName.get(m.container);
    if (!c) problems.push(`${m.container} no longer exists.`);
    else if (c.labels['sablier.group'] !== app.id) problems.push(`${m.container} lost its sleep settings (recreated without its override?).`);
  }
  for (const a of app.addresses) {
    if (a.kind !== 'port') continue;
    const c = byName.get(a.owner);
    if (!c) continue;
    if (c.bindings.some((b) => b.hostPort === a.port && !isLoopback(b.hostIp))) {
      problems.push(`${a.owner} holds port ${a.port} again, so visiting it no longer wakes ${app.id}.`);
      portConflicts.push(a.port);
    }
  }
  return { problems, portConflicts };
}

export function validIdle(v: unknown): v is string {
  return typeof v === 'string' && (IDLE_CHOICES as readonly string[]).includes(v);
}
