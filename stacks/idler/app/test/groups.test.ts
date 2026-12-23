import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Container } from '../src/docker.ts';
import { groupContainers } from '../src/groups.ts';
import type { App } from '../src/plan.ts';

// The mini's own stacks, as of December 2026: name, dependencies (services),
// published port. The service is the name unless given.
type Row = [name: string, dependsOn?: string[], port?: number, service?: string];
function stack(project: string, rows: Row[], workingDir = `/s/${project}`): Container[] {
  return rows.map(([name, dependsOn = [], port, service]) => ({
    name, project, service: service ?? name, workingDir, dependsOn, configFiles: [`${workingDir}/compose.yaml`],
    state: 'running', exitCode: 0, health: null, image: 'i', networkMode: 'n', restart: 'unless-stopped', labels: {},
    bindings: port ? [{ hostIp: '', hostPort: port, target: 80, proto: 'tcp' }] : [], startedAt: null, finishedAt: null, restartCount: 0,
  }));
}
const shown = (list: Container[]) => groupContainers(list, []).map((g) => g.members.join(' ')).sort();

test('an app and its helpers are one group, headed by the app', () => {
  assert.deepEqual(shown(stack('tools', [
    ['changedetection', ['changedetection-browser'], 5010], ['changedetection-browser'], ['convertx', [], 3006],
    ['firefox'], ['firefox-login'], ['firefox-web', ['firefox-login'], 3011],
    ['omnitools', ['omnitools-login'], 8094], ['omnitools-login'], ['searxng', [], 8092], ['stirling-pdf', [], 8090],
  ])), ['changedetection changedetection-browser', 'convertx', 'firefox firefox-login firefox-web', 'omnitools omnitools-login', 'searxng', 'stirling-pdf']);
});

test('with no container named after the app, the one people open heads the group', () => {
  assert.deepEqual(shown(stack('dawarich', [['dawarich_app', ['dawarich_db', 'dawarich_redis'], 3004], ['dawarich_db'], ['dawarich_redis'], ['dawarich_sidekiq', ['dawarich_app']]])), ['dawarich_app dawarich_db dawarich_redis dawarich_sidekiq']);
  assert.deepEqual(shown(stack('aldafter', [['aldafter-api', [], 4101, 'api'], ['aldafter-web', ['api'], 4100, 'web']])), ['aldafter-web aldafter-api']);
  // Nothing depends on immich_machine_learning; the stack's name ties it in.
  assert.deepEqual(shown(stack('immich', [['immich_machine_learning', [], undefined, 'immich-machine-learning'], ['immich_postgres', [], undefined, 'immich-database'], ['immich_server', ['immich-database'], 2283, 'immich-server']])), ['immich_server immich_machine_learning immich_postgres']);
});

test('a shared container joins no group and links none', () => {
  assert.deepEqual(shown(stack('vpn', [['flaresolverr', ['gluetun']], ['gluetun', [], 8200], ['prowlarr', ['gluetun']], ['qbittorrent', ['gluetun']]])), ['flaresolverr', 'gluetun', 'prowlarr', 'qbittorrent']);
  // Its own script starts and stops paperless-gpt; Docker itself uses registry.
  assert.deepEqual(shown(stack('paperless', [['paperless', ['paperless-tika'], 8000], ['paperless-tika'], ['paperless-gpt', ['paperless']]])), ['paperless paperless-tika', 'paperless-gpt']);
  assert.deepEqual(shown(stack('registry', [['registry', [], 5001], ['registry-ui', ['registry'], 5002]])), ['registry', 'registry-ui']);
});

test('review: a helper named and linked to nothing is placed by hand', () => {
  assert.deepEqual(shown(stack('vpn', [['gluetun'], ['qbittorrent', ['gluetun']], ['qbit-port-sync', ['gluetun']]])), ['gluetun', 'qbittorrent qbit-port-sync']);
});

const saved = (id: string, members: string[]): App => ({ id, project: 'tools', workingDir: '/s/tools', configFiles: [], idle: '1h', addresses: [], enabledAt: 0, members: members.map((m) => ({ container: m, service: m, restartAlways: false })) });

test('review: a saved app whose first container is gone is still one group', () => {
  const g = groupContainers(stack('tools', [['firefox-login'], ['firefox-web', ['firefox-login']], ['searxng'], ['omnitools']]), [saved('firefox', ['firefox', 'searxng', 'omnitools', 'firefox-web'])]);
  assert.equal(g.length, 1);
  assert.equal(g[0].id, 'firefox');
});

test('two saved apps that belong together stay two, and every container shows once', () => {
  const g = groupContainers(stack('tools', [['firefox'], ['firefox-login'], ['firefox-web', ['firefox-login']]]), [saved('firefox', ['firefox']), saved('firefox-web', ['firefox-web'])]);
  assert.deepEqual(g.map((x) => [x.id, x.members.join(' '), x.app?.id ?? null]), [['firefox', 'firefox', 'firefox'], ['firefox-login', 'firefox-login', null], ['firefox-web', 'firefox-web', 'firefox-web']]);
});

test('two checkouts of a stack, and containers outside compose, are never joined', () => {
  assert.deepEqual(shown([...stack('tools', [['firefox']]), ...stack('tools', [['firefox-web']], '/worktree/tools')]), ['firefox', 'firefox-web']);
  const loose = stack('x', [['a'], ['a-b']]).map((c) => ({ ...c, project: null, workingDir: null }));
  assert.deepEqual(shown(loose), ['a', 'a-b']);
});
