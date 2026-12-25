import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseHomeNames } from '../src/caddyfile.ts';
import { parseInspect, parseSize, type Container } from '../src/docker.ts';
import { addressesOf, caddyFiles, driftOf, lockReason, withoutOverride, OVERRIDE_MARK, overrideNameFor, overrideYaml, pickBackend, portString, type App } from '../src/plan.ts';

function container(over: Partial<Container> = {}): Container {
  return {
    name: 'stirling-pdf',
    state: 'running',
    exitCode: 0,
    health: null,
    image: 'img',
    project: 'tools',
    service: 'stirling-pdf',
    workingDir: '/s/tools',
    configFiles: ['/s/tools/compose.yaml'],
    networkMode: 'mediastack',
    restart: 'unless-stopped',
    labels: {},
    bindings: [{ hostIp: '', hostPort: 8090, target: 8080, proto: 'tcp' }],
    startedAt: null,
    finishedAt: null,
    restartCount: 0,
    dependsOn: [],
    ...over,
  };
}

const NAMES = parseHomeNames('\timport app stirling 8090\n\timport app firefox 3012\n\timport app_upstream_host qbittorrent 8200\n\timport sleepy other 1 2 3\n');

const STIRLING: App = {
  id: 'stirling-pdf',
  project: 'tools',
  workingDir: '/s/tools',
  configFiles: ['/s/tools/compose.yaml'],
  members: [{ container: 'stirling-pdf', service: 'stirling-pdf', restartAlways: false }],
  idle: '1h',
  addresses: [
    { kind: 'name', key: 'name:stirling', name: 'stirling', owner: 'stirling-pdf', port: 8090, upstreamHost: false },
    { kind: 'port', key: 'port:8090', owner: 'stirling-pdf', ownerService: 'stirling-pdf', port: 8090, target: 8080, backend: 28090 },
  ],
  enabledAt: 0,
};

test('home names are read from the app lines only', () => {
  assert.deepEqual(NAMES, [
    { name: 'stirling', port: 8090, upstreamHost: false },
    { name: 'firefox', port: 3012, upstreamHost: false },
    { name: 'qbittorrent', port: 8200, upstreamHost: true },
  ]);
});

test('an old port on the network gives a name and a port that moves; a 127.0.0.1 port gives the name only', () => {
  const lan = addressesOf(container(), NAMES, new Set());
  assert.deepEqual(lan.map((a) => a.key), ['name:stirling', 'port:8090']);
  assert.equal(lan[1].kind === 'port' && lan[1].backend, 28090);
  const local = addressesOf(container({ name: 'firefox-web', bindings: [{ hostIp: '127.0.0.1', hostPort: 3012, target: 80, proto: 'tcp' }, { hostIp: '', hostPort: 3011, target: 443, proto: 'tcp' }] }), NAMES, new Set());
  assert.deepEqual(local.map((a) => a.key), ['name:firefox'], 'the HTTPS port 3011 has no home name, so it is left alone');
});

test('the backend port skips taken ones and wraps above 65535', () => {
  assert.equal(pickBackend(8090, new Set([28090, 28091])), 28092);
  assert.equal(pickBackend(50000, new Set()), 40000);
});

test('the override labels every member and moves the old port to 127.0.0.1', () => {
  const y = overrideYaml([STIRLING], { 'stirling-pdf': ['8090:8080', '9000:9000/udp'] })!;
  assert.ok(y.startsWith(OVERRIDE_MARK));
  assert.match(y, /"sablier.group": "stirling-pdf"/);
  assert.match(y, /"sablier.activity.session-duration": "1h"/);
  assert.match(y, /ports: !override\n {6}- "127.0.0.1:28090:8080"\n {6}- "9000:9000\/udp"/);
  assert.doesNotMatch(y, /restart/);
  assert.equal(overrideYaml([], {}), null);
});

test('restart: always becomes unless-stopped, or Docker would wake it on a daemon restart', () => {
  const app = { ...STIRLING, addresses: [], members: [{ ...STIRLING.members[0], restartAlways: true }] };
  assert.match(overrideYaml([app], {})!, /restart: "unless-stopped"/);
});

test('the proxy files send the name to the moved port and serve the old one', () => {
  const f = caddyFiles([STIRLING]);
  assert.match(f.names, /@idler_n0 host stirling\.\{\$HOME_DOMAIN\}/);
  assert.match(f.names, /import wake idler_n0 stirling-pdf stirling 1h/);
  assert.match(f.names, /reverse_proxy 127\.0\.0\.1:28090/);
  assert.match(f.sites, /http:\/\/:8090 \{\n\timport wake idler_p8090 stirling-pdf stirling 1h\n\treverse_proxy 127\.0\.0\.1:28090 \{\n\t\tlb_try_duration 15s\n\t\}\n/);
  const skipped = caddyFiles([STIRLING], new Set([8090]));
  assert.doesNotMatch(skipped.sites, /:8090/);
  assert.match(skipped.names, /reverse_proxy 127\.0\.0\.1:8090/, 'with the port given back, the name goes to it again');
});

test('a name with app_upstream_host keeps its Host header', () => {
  const app: App = { ...STIRLING, id: 'qbittorrent', addresses: [{ kind: 'name', key: 'name:qbittorrent', name: 'qbittorrent', owner: 'gluetun', port: 8200, upstreamHost: true }] };
  assert.match(caddyFiles([app]).names, /header_up Host \{upstream_hostport\}/);
});

test('drift: a lost label and a port taken back are both found', () => {
  const lost = driftOf(STIRLING, new Map([['stirling-pdf', container()]]));
  assert.equal(lost.problems.length, 2);
  assert.deepEqual(lost.portConflicts, [8090]);
  const fine = driftOf(STIRLING, new Map([['stirling-pdf', container({ labels: { 'sablier.group': 'stirling-pdf' }, bindings: [{ hostIp: '127.0.0.1', hostPort: 28090, target: 8080, proto: 'tcp' }] })]]));
  assert.deepEqual(fine, { problems: [], portConflicts: [] });
  assert.match(driftOf(STIRLING, new Map()).problems[0], /no longer exists/);
});

test('the core pieces and containers not from compose are locked', () => {
  assert.match(lockReason(container({ name: 'home-proxy' }), false)!, /wakes the others/);
  assert.match(lockReason(container({ project: null }), false)!, /not started by docker compose/);
  assert.match(lockReason(container(), true)!, /its own compose override/);
  assert.equal(lockReason(container(), false), null);
});

test('override file name follows the compose file name', () => {
  assert.equal(overrideNameFor('/x/compose.yaml'), 'compose.override.yaml');
  assert.equal(overrideNameFor('/x/docker-compose.yml'), 'docker-compose.override.yml');
});

test('port strings and sizes', () => {
  assert.equal(portString({ hostIp: '', hostPort: 8090, target: 8080, proto: 'tcp' }), '8090:8080');
  assert.equal(portString({ hostIp: '127.0.0.1', hostPort: 53, target: 53, proto: 'udp' }), '127.0.0.1:53:53/udp');
  assert.equal(parseSize('470.5MiB'), Math.round(470.5 * 1024 ** 2));
  assert.equal(parseSize('1.2GiB'), Math.round(1.2 * 1024 ** 3));
  assert.equal(parseSize('nonsense'), null);
});

test('inspect output is read into a container', () => {
  const c = parseInspect({
    Name: '/x',
    Config: { Image: 'i', Labels: null },
    State: { Status: 'exited', ExitCode: 143, StartedAt: '0001-01-01T00:00:00Z', FinishedAt: '2026-12-18T09:00:00Z' },
    HostConfig: { NetworkMode: 'host', RestartPolicy: { Name: 'always' }, PortBindings: { '80/tcp': [{ HostIp: '', HostPort: '' }] } },
  });
  assert.equal(c.name, 'x');
  assert.equal(c.project, null);
  assert.deepEqual(c.bindings, []);
  assert.equal(c.startedAt, null);
  assert.ok(c.finishedAt);
});

test('review 3: containers the nightly backups stop and start are locked', () => {
  for (const name of ['immich_server', 'immich_postgres', 'opencloud']) assert.match(lockReason(container({ name }), false)!, /backup/);
});

test('review 2: the stack\'s own override is not one of its compose files', () => {
  assert.deepEqual(withoutOverride(['/s/compose.yaml', '/s/compose.override.yaml']), ['/s/compose.yaml']);
  assert.deepEqual(withoutOverride(['/s/docker-compose.yml', '/s/docker-compose.override.yml']), ['/s/docker-compose.yml']);
});

test('page only: a page visit wakes the app, a background request does not', () => {
  const f = caddyFiles([{ ...STIRLING, pageOnly: true }]);
  for (const [text, key] of [[f.names, 'idler_n0'], [f.sites, 'idler_p8090']]) {
    assert.doesNotMatch(text, /import wake/, 'the wake snippet also holds background requests');
    assert.doesNotMatch(text, /blocking/);
    assert.ok(text.includes(`@${key}_page header Accept *text/html*`));
    assert.match(text, new RegExp(`sablier @${key}_page http://127\\.0\\.0\\.1:10000 \\{\\s+group stirling-pdf\\s+session_duration 1h\\s+dynamic \\{\\s+display_name stirling\\s+\\}\\s+\\}`));
    assert.match(text, /reverse_proxy 127\.0\.0\.1:28090/);
  }
});

test('an app that is still starting is waited for, on its name and its old port', () => {
  const f = caddyFiles([STIRLING]);
  const parts = (text: string) => text.split('handle_errors 500');
  for (const text of [f.names, f.sites]) {
    assert.match(parts(text)[0], /reverse_proxy 127\.0\.0\.1:28090 \{[^}]*lb_try_duration 15s\n\s*\}/);
    assert.doesNotMatch(parts(text)[1], /lb_try/, 'with Sablier down nothing is starting it, so there is nothing to wait for');
    assert.doesNotMatch(text, /lb_retry_match/, 'only GETs are sent again');
  }
});

test('an app only a page visit wakes, and an editor, still fail at once while asleep', () => {
  for (const app of [{ ...STIRLING, pageOnly: true }, { ...STIRLING, id: 'euro-office' }]) {
    const f = caddyFiles([app]);
    assert.doesNotMatch(f.names + f.sites, /lb_try/);
  }
});

test('with Sablier down, a running app still answers: each address falls back to it', () => {
  const both = caddyFiles([STIRLING, { ...STIRLING, id: 'qbittorrent', pageOnly: true, addresses: [{ kind: 'name', key: 'name:qbittorrent', name: 'qbittorrent', owner: 'gluetun', port: 8200, upstreamHost: true }] }]);
  // Names share one site, so each fallback is for its own host only.
  assert.match(both.names, /handle_errors 500 \{\n\t@idler_n1_down host stirling\.\{\$HOME_DOMAIN\}\n\thandle @idler_n1_down \{\n\t\treverse_proxy 127\.0\.0\.1:28090 \{/);
  assert.match(both.names, /@idler_n0_down host qbittorrent\.\{\$HOME_DOMAIN\}\n\thandle @idler_n0_down \{\n\t\treverse_proxy 127\.0\.0\.1:8200 \{\n\t\t\theader_up Host \{upstream_hostport\}/);
  assert.match(both.sites, /\thandle_errors 500 \{\n\t\treverse_proxy 127\.0\.0\.1:28090\n\t\}\n\}/);
});

test('review: every database the nightly backup dumps is locked, or its dump is skipped while it sleeps', () => {
  const script = readFileSync(new URL('../../../../scripts/backup.sh', import.meta.url), 'utf8');
  const dumped = [...script.matchAll(/^\s*dump_db\s+\S+\s+(\S+)/gm)].map((m) => m[1]);
  assert.ok(dumped.includes('dawarich_db'), 'the script still names its databases this way');
  for (const name of dumped) assert.ok(lockReason(container({ name }), false), `${name} is not locked`);
});

test('review: what feeds the dashboard\'s tiles is locked', () => {
  for (const name of ['glances', 'glances-cpu']) assert.match(lockReason(container({ name }), false)!, /dashboard/);
});

test('only the container people reach counts as use, not the app talking to itself', () => {
  const m = (c: string) => ({ container: c, service: c, restartAlways: false });
  const tracked = (app: App) => [...overrideYaml([app], {})!.matchAll(/^ {2}"([^"]+)":\n {4}labels:\n(?: {6}.*\n)*? {6}"sablier\.activity\.enable": "true"/gm)].map((x) => x[1]);
  const web = { kind: 'name' as const, key: 'name:firefox', name: 'firefox', owner: 'firefox-web', port: 3012, upstreamHost: false };
  const app: App = { ...STIRLING, id: 'firefox', members: [m('firefox'), m('firefox-login'), m('firefox-web')], addresses: [web] };
  assert.deepEqual(tracked(app), ['firefox-web']);
  assert.equal(overrideYaml([app], {})!.match(/"sablier\.group": "firefox"/g)!.length, 3, 'they still sleep together');
  assert.deepEqual(tracked({ ...app, addresses: [] }), ['firefox'], 'with no address, the app itself');
  assert.deepEqual(tracked({ ...app, members: [m('firefox')] }), ['firefox'], 'and when the one that serves it is not a member');
});
