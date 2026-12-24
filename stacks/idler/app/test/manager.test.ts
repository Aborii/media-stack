import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { Manager } from '../src/manager.ts';
import { caddyFiles, OVERRIDE_MARK } from '../src/plan.ts';
import { fakeDocker, json, tempStack, type FakeContainer } from './helpers.ts';
import type { Run } from '../src/run.ts';

function setup(extra: FakeContainer[] = [], fetcher?: typeof fetch) {
  const t = tempStack();
  const base = { project: 'tools', workingDir: t.workingDir, configFiles: [t.composeFile] };
  const docker = fakeDocker([
    { name: 'stirling-pdf', service: 'stirling-pdf', ...base, ports: [{ hostIp: '', hostPort: 8090, target: 8080 }], memory: 470 * 1024 ** 2 },
    { name: 'convertx', service: 'convertx', ...base, ports: [{ hostIp: '', hostPort: 3006, target: 3000 }] },
    { name: 'home-proxy', networkMode: 'host' },
    ...extra.map((c) => ({ ...base, ...c })),
  ]);
  docker.listening = [443, 8090, 3006];
  let now = 1_000_000;
  const m = new Manager({
    run: docker.run,
    dataDir: t.dataDir,
    homeCaddyfile: t.caddyfile,
    proxyContainer: 'home-proxy',
    sablierUrl: 'http://sablier:10000', homeDomain: 'home.test',
    fetcher: fetcher ?? (async () => json({ ok: true })),
    now: () => (now += 1000),
    settleMs: 0,
    sleep: async () => {},
  });
  return { t, docker, m };
}

const ENABLE = { container: 'stirling-pdf', members: [], addresses: ['name:stirling', 'port:8090'], idle: '1h' };

test('turning sleep on: proxy lets go first, then the stack, then the proxy takes the port', async () => {
  const { t, docker, m } = setup();
  await m.refresh();
  const r = m.enable(ENABLE);
  assert.ok('job' in r);
  await m.idle();
  assert.equal(r.job.status, 'done', r.job.log.join('\n'));
  const override = readFileSync(path.join(t.workingDir, 'compose.override.yaml'), 'utf8');
  assert.match(override, /127\.0\.0\.1:28090:8080/);
  const order = docker.calls.filter((c) => c.startsWith('compose') || c.includes('caddy reload'));
  assert.match(order[0], /caddy reload/, 'first reload: the name, not yet the port');
  assert.match(order[1], /^compose -p tools .* -f .*compose\.override\.yaml up -d --no-deps --no-build stirling-pdf$/);
  assert.match(order[2], /caddy reload/, 'last reload: now with the port');
  const sites = readFileSync(path.join(t.dataDir, 'caddy', 'sites.caddy'), 'utf8');
  assert.match(sites, /http:\/\/:8090/);
  const saved = JSON.parse(readFileSync(path.join(t.dataDir, 'apps.json'), 'utf8'));
  assert.deepEqual(Object.keys(saved.apps), ['stirling-pdf']);
  assert.deepEqual(saved.originalPorts[t.workingDir]['stirling-pdf'], ['8090:8080']);
  assert.equal(docker.containers.get('stirling-pdf')!.labels!['sablier.group'], 'stirling-pdf');
});

test('twice: a second click while the first is queued is refused, and only one change runs', async () => {
  const { docker, m } = setup();
  await m.refresh();
  const a = m.enable(ENABLE);
  const b = m.enable(ENABLE);
  assert.ok('job' in a);
  assert.ok('problem' in b && /already has a change waiting/.test(b.problem));
  await m.idle();
  assert.equal(docker.calls.filter((c) => c.startsWith('compose')).length, 1);
  assert.ok('problem' in m.enable(ENABLE), 'once done, it already sleeps');
});

test('halfway: when compose fails, the override and proxy files go back and the stack is recreated as it was', async () => {
  const { t, docker, m } = setup();
  await m.refresh();
  docker.failCompose = true;
  const r = m.enable(ENABLE);
  await m.idle();
  assert.ok('job' in r);
  assert.equal(r.job.status, 'failed');
  assert.match(r.job.log.join('\n'), /port is already allocated/);
  assert.equal(existsSync(path.join(t.workingDir, 'compose.override.yaml')), false);
  assert.doesNotMatch(readFileSync(path.join(t.dataDir, 'caddy', 'sites.caddy'), 'utf8'), /8090/);
  assert.deepEqual(m.apps(), []);
  assert.equal(existsSync(path.join(t.dataDir, 'apps.json')), false, 'nothing was saved');
});

test('a container that dies after the change fails the job and is put back', async () => {
  const { t, docker, m } = setup();
  await m.refresh();
  docker.exitAfterRecreate = 'stirling-pdf';
  const r = m.enable(ENABLE);
  await m.idle();
  assert.ok('job' in r);
  assert.equal(r.job.status, 'failed');
  assert.match(r.job.log.join('\n'), /stopped or kept restarting/);
  assert.equal(existsSync(path.join(t.workingDir, 'compose.override.yaml')), false);
});

test('a reload the proxy refuses leaves its old files in place', async () => {
  const { t, docker, m } = setup();
  await m.refresh();
  docker.failReload = true;
  const r = m.enable(ENABLE);
  await m.idle();
  assert.ok('job' in r);
  assert.equal(r.job.status, 'failed');
  assert.doesNotMatch(readFileSync(path.join(t.dataDir, 'caddy', 'names.caddy'), 'utf8'), /stirling/);
  assert.equal(docker.calls.filter((c) => c.startsWith('compose')).length, 0, 'the stack was not touched');
});

test('turning sleep off gives the port back before the container takes it', async () => {
  const { t, docker, m } = setup();
  await m.refresh();
  m.enable(ENABLE);
  await m.idle();
  docker.calls.length = 0;
  const r = m.disable('stirling-pdf');
  assert.ok('job' in r);
  await m.idle();
  assert.equal(r.job.status, 'done', r.job.log.join('\n'));
  const order = docker.calls.filter((c) => c.startsWith('compose') || c.includes('caddy reload'));
  assert.match(order[0], /caddy reload/);
  assert.match(order[1], /^compose .* up -d --no-deps --no-build stirling-pdf$/);
  assert.doesNotMatch(order[1], /override/);
  assert.equal(existsSync(path.join(t.workingDir, 'compose.override.yaml')), false);
  assert.doesNotMatch(readFileSync(path.join(t.dataDir, 'caddy', 'sites.caddy'), 'utf8'), /8090/);
  assert.deepEqual(docker.containers.get('stirling-pdf')!.ports, [{ hostIp: '', hostPort: 8090, target: 8080 }]);
});

test('changing the idle time rewrites the labels and the proxy', async () => {
  const { t, m } = setup();
  await m.refresh();
  m.enable(ENABLE);
  await m.idle();
  const r = m.setIdle('stirling-pdf', '4h');
  assert.ok('job' in r);
  await m.idle();
  assert.match(readFileSync(path.join(t.workingDir, 'compose.override.yaml'), 'utf8'), /"sablier.activity.session-duration": "4h"/);
  assert.match(readFileSync(path.join(t.dataDir, 'caddy', 'names.caddy'), 'utf8'), / 4h\n/);
  assert.ok('problem' in m.setIdle('stirling-pdf', '3h'));
  assert.ok('problem' in m.setIdle('nope', '1h'));
});

test('a container recreated without its override: the proxy leaves its port out at once', async () => {
  const { t, docker, m } = setup();
  await m.refresh();
  m.enable(ENABLE);
  await m.idle();
  const c = docker.containers.get('stirling-pdf')!;
  c.ports = [{ hostIp: '', hostPort: 8090, target: 8080 }];
  c.labels = {};
  await m.refresh();
  await m.idle();
  assert.doesNotMatch(readFileSync(path.join(t.dataDir, 'caddy', 'sites.caddy'), 'utf8'), /8090/);
  assert.match(m.jobs[0].title, /left out port 8090/);
  const r = m.repair('stirling-pdf');
  assert.ok('job' in r);
  await m.idle();
  assert.equal(r.job.status, 'done', r.job.log.join('\n'));
  await m.refresh();
  await m.idle();
  assert.match(readFileSync(path.join(t.dataDir, 'caddy', 'sites.caddy'), 'utf8'), /8090/, 'repaired, the port is served again');
});

test('a stack with an override someone else wrote cannot be changed', async () => {
  const { t, m } = setup();
  writeFileSync(path.join(t.workingDir, 'compose.override.yaml'), 'services: {}\n');
  await m.refresh();
  const r = m.enable(ENABLE);
  assert.ok('problem' in r && /its own compose override/.test(r.problem));
});

test('requests are checked against what the page offered', async () => {
  const { m } = setup();
  await m.refresh();
  assert.match((m.enable({ ...ENABLE, container: 'nope' }) as { problem: string }).problem, /No container/);
  assert.match((m.enable({ ...ENABLE, container: 'home-proxy' }) as { problem: string }).problem, /wakes the others/);
  assert.match((m.enable({ ...ENABLE, idle: '3h' }) as { problem: string }).problem, /idle time/);
  assert.match((m.enable({ ...ENABLE, addresses: ['port:9999'] }) as { problem: string }).problem, /not an address/);
  assert.match((m.enable({ ...ENABLE, members: ['home-proxy'] }) as { problem: string }).problem, /same stack|wakes/);
});

test('the preview: with no address of its own, an app wakes through its neighbour\'s name', async () => {
  const { m } = setup([
    { name: 'firefox', service: 'firefox', project: 'tools', ports: [] },
    { name: 'firefox-web', service: 'firefox-web', project: 'tools', ports: [{ hostIp: '127.0.0.1', hostPort: 3012, target: 80 }, { hostIp: '', hostPort: 3011, target: 443 }] },
  ]);
  await m.refresh();
  const p = m.preview('firefox')!;
  const sel = p.addresses.filter((a) => a.selected).map((a) => a.key);
  assert.deepEqual(sel, ['name:firefox']);
  assert.ok(p.addresses.some((a) => a.key === 'port:8090' && !a.selected));
  assert.equal(m.preview('missing'), null);
});

test('status: asleep on purpose is fine, a crash is not', async () => {
  const { docker, m } = setup([{ name: 'broken', service: 'broken', state: 'exited', exitCode: 1 }, { name: 'sick', service: 'sick', health: 'unhealthy' }]);
  await m.refresh();
  m.enable(ENABLE);
  await m.idle();
  assert.deepEqual(m.statusOf('stirling-pdf'), { code: 200, text: 'awake' });
  const s = m.sleepNow('stirling-pdf');
  assert.ok('job' in s);
  await m.idle();
  await m.refresh();
  assert.equal(docker.containers.get('stirling-pdf')!.state, 'exited');
  assert.deepEqual(m.statusOf('stirling-pdf'), { code: 200, text: 'asleep' });
  assert.equal(m.statusOf('broken').code, 503);
  assert.equal(m.statusOf('sick').code, 503);
  assert.equal(m.statusOf('nope').code, 404);
});

test('wake and keep awake ask Sablier for the group and the time', async () => {
  const urls: string[] = [];
  const { m } = setup([], async (u) => {
    urls.push(String(u));
    return String(u).endsWith('/health') ? new Response('OK') : json({});
  });
  await m.refresh();
  m.enable(ENABLE);
  await m.idle();
  m.wake('stirling-pdf');
  m.wake('stirling-pdf', '4h');
  await m.idle();
  assert.ok(urls.includes('http://sablier:10000/api/strategies/poke?group=stirling-pdf&session_duration=1h'));
  assert.ok(urls.includes('http://sablier:10000/api/strategies/poke?group=stirling-pdf&session_duration=4h'));
  assert.equal(m.sablierOk, true);
});

test('Sablier down: the wake fails and the page knows', async () => {
  const { m } = setup([], async () => {
    throw new Error('connect ECONNREFUSED');
  });
  await m.refresh();
  assert.equal(m.sablierOk, false);
  m.enable(ENABLE);
  await m.idle();
  const r = m.wake('stirling-pdf');
  assert.ok('job' in r);
  await m.idle();
  assert.equal(r.job.status, 'failed');
});

test('memory: what an app used while awake is kept for while it sleeps', async () => {
  const { m } = setup();
  await m.refresh();
  m.enable(ENABLE);
  await m.idle();
  await m.refresh();
  assert.equal(m.state.lastMemory['stirling-pdf'], 470 * 1024 ** 2);
});

test('a docker failure while reading is shown, not thrown', async () => {
  const { docker, m } = setup();
  docker.run = async () => ({ code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' });
  (m as unknown as { deps: { run: unknown } }).deps.run = docker.run;
  await m.refresh();
  assert.match(m.refreshError ?? '', /Cannot connect/);
});

// ── found by the second review ──────────────────────────────────────────────

test('review 1: two folders with the same project name stay apart', async () => {
  const t = tempStack();
  const wt = path.join(t.root, 'worktree', 'tools');
  mkdirSync(wt, { recursive: true });
  writeFileSync(path.join(wt, 'compose.yaml'), 'services: {}\n');
  const docker = fakeDocker([
    { name: 'stirling-pdf', project: 'tools', service: 'stirling-pdf', workingDir: t.workingDir, configFiles: [t.composeFile], ports: [{ hostIp: '', hostPort: 8090, target: 8080 }] },
    { name: 'scratch', project: 'tools', service: 'scratch', workingDir: wt, configFiles: [path.join(wt, 'compose.yaml')] },
    { name: 'home-proxy', networkMode: 'host' },
  ]);
  const m = new Manager({ run: docker.run, dataDir: t.dataDir, homeCaddyfile: t.caddyfile, proxyContainer: 'home-proxy', sablierUrl: 'http://s', homeDomain: 'home.test', fetcher: async () => new Response('OK'), settleMs: 0, sleep: async () => {} });
  await m.refresh();
  m.enable(ENABLE);
  m.enable({ container: 'scratch', members: [], addresses: [], idle: '1h' });
  await m.idle();
  assert.equal(m.apps().length, 2);
  docker.calls.length = 0;
  const r = m.disable('stirling-pdf');
  await m.idle();
  assert.ok('job' in r);
  assert.equal(r.job.status, 'done', r.job.log.join('\n'));
  const up = docker.calls.find((c) => c.startsWith('compose'))!;
  assert.match(up, new RegExp(`--project-directory ${t.workingDir} `));
  assert.doesNotMatch(up, /scratch/);
  assert.equal(existsSync(path.join(t.workingDir, 'compose.override.yaml')), false, 'the main folder is clean again');
  assert.ok(existsSync(path.join(wt, 'compose.override.yaml')), 'the worktree keeps its own');
  assert.equal(docker.containers.get('stirling-pdf')!.labels!['sablier.group'], undefined);
});

test('review 2: a container recreated with the override can still be turned off', async () => {
  const { t, docker, m } = setup();
  const override = path.join(t.workingDir, 'compose.override.yaml');
  docker.containers.get('stirling-pdf')!.configFiles = [t.composeFile, override];
  await m.refresh();
  m.enable(ENABLE);
  await m.idle();
  const r = m.disable('stirling-pdf');
  await m.idle();
  assert.ok('job' in r);
  assert.equal(r.job.status, 'done', r.job.log.join('\n'));
  assert.equal(existsSync(override), false);
});

test('review 4: an enable queued behind an "always on" in the same stack keeps the other ports', async () => {
  const { t, docker, m } = setup();
  docker.containers.get('convertx')!.ports = [{ hostIp: '', hostPort: 3006, target: 3000 }, { hostIp: '', hostPort: 2022, target: 22 }];
  await m.refresh();
  m.enable(ENABLE);
  await m.idle();
  m.disable('stirling-pdf');
  const r = m.enable({ container: 'convertx', members: [], addresses: ['name:convertx', 'port:3006'], idle: '1h' });
  await m.idle();
  assert.ok('job' in r);
  assert.equal(r.job.status, 'done', r.job.log.join('\n'));
  const y = readFileSync(path.join(t.workingDir, 'compose.override.yaml'), 'utf8');
  assert.match(y, /"2022:22"/);
  assert.match(y, /"127\.0\.0\.1:23006:3000"/);
});

test('review 5: two quick enables cannot claim the same address', async () => {
  const { m } = setup([{ name: 'stirling-helper', service: 'stirling-helper' }]);
  await m.refresh();
  const a = m.enable(ENABLE);
  const b = m.enable({ container: 'stirling-helper', members: [], addresses: ['name:stirling'], idle: '1h' });
  assert.ok('job' in a);
  assert.ok('problem' in b, 'the second claim is refused');
  await m.idle();
});

test('review 6: a container left with sleep labels and no saved app shows as a problem, and Repair clears it', async () => {
  const { t, docker, m } = setup();
  writeFileSync(path.join(t.workingDir, 'compose.override.yaml'), `${OVERRIDE_MARK}\nservices:\n  "stirling-pdf":\n    labels:\n      "sablier.group": "stirling-pdf"\n`);
  docker.containers.get('stirling-pdf')!.labels = { 'sablier.enable': 'true', 'sablier.group': 'stirling-pdf' };
  await m.refresh();
  assert.deepEqual(m.orphans().map((o) => o.container), ['stirling-pdf']);
  const r = m.repairStack('stirling-pdf');
  assert.ok('job' in r);
  await m.idle();
  assert.equal(r.job.status, 'done', r.job.log.join('\n'));
  assert.equal(existsSync(path.join(t.workingDir, 'compose.override.yaml')), false);
  assert.equal(docker.containers.get('stirling-pdf')!.labels!['sablier.group'], undefined);
  assert.deepEqual(m.orphans(), []);
});

test('review 7: "always on" for an app whose containers are gone does not bring them back', async () => {
  const { docker, m } = setup();
  await m.refresh();
  m.enable(ENABLE);
  await m.idle();
  docker.containers.delete('stirling-pdf');
  await m.refresh();
  docker.calls.length = 0;
  const r = m.disable('stirling-pdf');
  await m.idle();
  assert.ok('job' in r);
  assert.equal(r.job.status, 'done', r.job.log.join('\n'));
  assert.equal(docker.calls.filter((c) => c.startsWith('compose')).length, 0);
  assert.deepEqual(m.apps(), []);
});

test('review 8: a container that crash-loops after the change fails the job and is put back', async () => {
  const { t, docker, m } = setup();
  await m.refresh();
  docker.restartAfterRecreate = 'stirling-pdf';
  const r = m.enable(ENABLE);
  await m.idle();
  assert.ok('job' in r);
  assert.equal(r.job.status, 'failed');
  assert.equal(existsSync(path.join(t.workingDir, 'compose.override.yaml')), false);
});

test('review 9: Repair brings back a container recreated from another folder', async () => {
  const { t, docker, m } = setup();
  await m.refresh();
  m.enable(ENABLE);
  await m.idle();
  // `docker compose up -d` from a worktree: same project and container, a
  // folder with no override, so no labels and the old port taken back.
  const wt = path.join(t.root, 'worktree', 'stacks', 'tools');
  Object.assign(docker.containers.get('stirling-pdf')!, { workingDir: wt, configFiles: [path.join(wt, 'compose.yaml')], labels: {}, ports: [{ hostIp: '', hostPort: 8090, target: 8080 }] });
  await m.refresh();
  await m.idle();
  assert.notDeepEqual(m.problemsOf(m.state.apps['stirling-pdf']), []);
  const r = m.repair('stirling-pdf');
  await m.idle();
  assert.ok('job' in r);
  assert.equal(r.job.status, 'done', r.job.log.join('\n'));
  const c = docker.containers.get('stirling-pdf')!;
  assert.equal(c.workingDir, t.workingDir);
  assert.equal(c.labels!['sablier.group'], 'stirling-pdf');
  assert.deepEqual(m.problemsOf(m.state.apps['stirling-pdf']), []);
  assert.match(readFileSync(path.join(t.dataDir, 'caddy', 'sites.caddy'), 'utf8'), /http:\/\/:8090/, 'the proxy serves the old port again');
});

test('review 10: a final reload that fails is retried, so the name follows the moved port', async () => {
  const { t, docker, m } = setup();
  await m.refresh();
  // The reload after the recreate is refused; the one before it is not.
  const push = docker.calls.push.bind(docker.calls);
  docker.calls.push = (...items: string[]) => {
    if (items.some((c) => c.startsWith('compose'))) docker.failReload = true;
    return push(...items);
  };
  const r = m.enable(ENABLE);
  await m.idle();
  assert.ok('job' in r);
  assert.equal(r.job.status, 'failed');
  docker.failReload = false;
  await m.refresh();
  await m.idle();
  assert.match(readFileSync(path.join(t.dataDir, 'caddy', 'names.caddy'), 'utf8'), /reverse_proxy 127\.0\.0\.1:28090/);
  assert.match(readFileSync(path.join(t.dataDir, 'caddy', 'sites.caddy'), 'utf8'), /http:\/\/:8090/);
});

test('review 11: a restart in the middle of a change is put right', async () => {
  const { t, docker, m } = setup();
  const restart = () =>
    new Manager({ run: docker.run, dataDir: t.dataDir, homeCaddyfile: t.caddyfile, proxyContainer: 'home-proxy', sablierUrl: 'http://sablier:10000', homeDomain: 'home.test', fetcher: async () => json({}), settleMs: 0, sleep: async () => {} });
  await m.refresh();
  // Turning on, stopped after step 1: the proxy already names an app that was never saved.
  const planned = m.planEnable(ENABLE);
  assert.ok('app' in planned);
  writeFileSync(path.join(t.dataDir, 'caddy', 'names.caddy'), caddyFiles([planned.app]).names);
  const m1 = restart();
  await m1.refresh();
  await m1.idle();
  assert.doesNotMatch(readFileSync(path.join(t.dataDir, 'caddy', 'names.caddy'), 'utf8'), /stirling/);

  // Turning off, stopped after the override was removed and before the recreate.
  m1.enable(ENABLE);
  await m1.idle();
  writeFileSync(path.join(t.dataDir, 'caddy', 'names.caddy'), caddyFiles([]).names);
  writeFileSync(path.join(t.dataDir, 'caddy', 'sites.caddy'), caddyFiles([]).sites);
  rmSync(path.join(t.workingDir, 'compose.override.yaml'));
  const m2 = restart();
  await m2.refresh();
  await m2.idle();
  assert.match(readFileSync(path.join(t.dataDir, 'caddy', 'sites.caddy'), 'utf8'), /http:\/\/:8090/, 'the saved app is served again');
  assert.notDeepEqual(m2.problemsOf(m2.state.apps['stirling-pdf']), [], 'the missing override is shown');
  const r = m2.repair('stirling-pdf');
  await m2.idle();
  assert.ok('job' in r);
  assert.equal(r.job.status, 'done', r.job.log.join('\n'));
  assert.ok(existsSync(path.join(t.workingDir, 'compose.override.yaml')));
  assert.deepEqual(m2.problemsOf(m2.state.apps['stirling-pdf']), []);
});

test('review 12: sleep and wake wait for no change, and are refused while one is queued', async () => {
  const { docker, m } = setup();
  await m.refresh();
  m.enable(ENABLE);
  await m.idle();
  const off = m.disable('stirling-pdf');
  assert.ok('job' in off);
  assert.ok('problem' in m.sleepNow('stirling-pdf'));
  assert.ok('problem' in m.wake('stirling-pdf'));
  assert.ok('problem' in m.wake('stirling-pdf', '4h'));
  await m.idle();
  assert.equal(docker.containers.get('stirling-pdf')!.state, 'running');
});

test('review 12: a sleep queued before the app was turned off does not stop it', async () => {
  const { docker, m } = setup();
  await m.refresh();
  m.enable(ENABLE);
  await m.idle();
  // Queued behind a slow job, then the app is turned off before it runs.
  const hold = m.enqueue('slow', async () => {});
  const sleep = m.sleepNow('stirling-pdf');
  delete m.state.apps['stirling-pdf'];
  await m.idle();
  assert.equal(hold.status, 'done');
  assert.ok('job' in sleep);
  assert.equal(sleep.job.status, 'failed');
  assert.equal(docker.containers.get('stirling-pdf')!.state, 'running');
});

test('review 10: a proxy that refuses the files is asked again after a few minutes, not on every refresh', async () => {
  const t = tempStack();
  const docker = fakeDocker([{ name: 'home-proxy', networkMode: 'host' }]);
  let now = 1_000_000;
  const m = new Manager({ run: docker.run, dataDir: t.dataDir, homeCaddyfile: t.caddyfile, proxyContainer: 'home-proxy', sablierUrl: 'http://s', homeDomain: 'home.test', fetcher: async () => json({}), now: () => now, settleMs: 0, sleep: async () => {} });
  writeFileSync(path.join(t.dataDir, 'caddy', 'sites.caddy'), 'http://:9999 {\n}\n');
  docker.failReload = true;
  const syncs = () => m.jobs.filter((j) => j.title.startsWith('Proxy: brought back'));
  await m.refresh();
  await m.idle();
  assert.equal(syncs().length, 1);
  assert.equal(syncs()[0].status, 'failed');
  now += 60_000;
  await m.refresh();
  await m.idle();
  assert.equal(syncs().length, 1, 'not again within a minute');
  docker.failReload = false;
  now += 5 * 60_000;
  await m.refresh();
  await m.idle();
  assert.equal(syncs().length, 1, 'the same job, retried');
  assert.equal(syncs()[0].status, 'done');
  assert.equal(readFileSync(path.join(t.dataDir, 'caddy', 'sites.caddy'), 'utf8'), caddyFiles([]).sites);
});

// Like setup(), with convertx able to sleep on its own port too, and a
// compose call that can be held half way, to look at the page mid-change.
function held() {
  const { t, docker } = setup();
  let hold: (() => Promise<void>) | null = null;
  const run: Run = async (args, opts) => {
    if (args[0] === 'compose' && hold) {
      const h = hold;
      hold = null;
      await h();
    }
    return docker.run(args, opts);
  };
  const m = new Manager({ run, dataDir: t.dataDir, homeCaddyfile: t.caddyfile, proxyContainer: 'home-proxy', sablierUrl: 'http://s', homeDomain: 'home.test', fetcher: async () => json({}), settleMs: 0, sleep: async () => {} });
  return { t, docker, m, holdNextCompose: (h: () => Promise<void>) => (hold = h) };
}

const CONVERTX = { container: 'convertx', members: [], addresses: ['name:convertx', 'port:3006'], idle: '1h' };

test('review 13: while one app in a stack changes, the others show no problem and no Repair', async () => {
  const { m, holdNextCompose } = held();
  await m.refresh();
  m.enable(CONVERTX);
  await m.idle();
  let release!: () => void;
  let entered!: () => void;
  const inCompose = new Promise<void>((r) => (entered = r));
  holdNextCompose(() => {
    entered();
    return new Promise<void>((r) => (release = r));
  });
  const r = m.enable(ENABLE);
  await inCompose;
  assert.deepEqual(m.problemsOf(m.state.apps.convertx), [], 'the new override is not a fault of convertx');
  release();
  await m.idle();
  assert.ok('job' in r);
  assert.equal(r.job.status, 'done', r.job.log.join('\n'));
  assert.deepEqual(m.problemsOf(m.state.apps.convertx), []);
  assert.deepEqual(m.problemsOf(m.state.apps['stirling-pdf']), []);
});

test('review 14: Repair also brings back the owner of a port the app wakes on', async () => {
  const { t, docker, m } = held();
  await m.refresh();
  const e = m.enable({ container: 'convertx', members: [], addresses: ['name:convertx', 'port:8090'], idle: '1h' });
  assert.ok('job' in e);
  await m.idle();
  assert.equal(e.job.status, 'done', e.job.log.join('\n'));
  const wt = path.join(t.root, 'worktree', 'stacks', 'tools');
  for (const n of ['convertx', 'stirling-pdf']) Object.assign(docker.containers.get(n)!, { workingDir: wt, configFiles: [path.join(wt, 'compose.yaml')], labels: {} });
  docker.containers.get('stirling-pdf')!.ports = [{ hostIp: '', hostPort: 8090, target: 8080 }];
  await m.refresh();
  await m.idle();
  const r = m.repair('convertx');
  await m.idle();
  assert.ok('job' in r);
  assert.equal(r.job.status, 'done', r.job.log.join('\n'));
  await m.refresh();
  await m.idle();
  assert.equal(docker.containers.get('stirling-pdf')!.workingDir, t.workingDir);
  assert.deepEqual(m.problemsOf(m.state.apps.convertx), []);
});

test('review 15: a change to another app leaves a container under test in a worktree alone', async () => {
  const { t, docker, m } = held();
  await m.refresh();
  m.enable(ENABLE);
  await m.idle();
  const wt = path.join(t.root, 'worktree', 'stacks', 'tools');
  Object.assign(docker.containers.get('stirling-pdf')!, { workingDir: wt, configFiles: [path.join(wt, 'compose.yaml')], labels: {}, ports: [{ hostIp: '', hostPort: 8090, target: 8080 }] });
  await m.refresh();
  await m.idle();
  docker.calls.length = 0;
  const r = m.enable(CONVERTX);
  await m.idle();
  assert.ok('job' in r);
  assert.equal(r.job.status, 'done', r.job.log.join('\n'));
  assert.deepEqual(docker.calls.filter((c) => c.startsWith('compose')).map((c) => c.split(' --no-build ')[1]), ['convertx']);
  assert.equal(docker.containers.get('stirling-pdf')!.workingDir, wt);
});

test('review 16: an app whose folder was deleted gets no Repair that cannot work', async () => {
  const t = tempStack();
  const wt = path.join(t.root, 'worktree', 'tools');
  mkdirSync(wt, { recursive: true });
  writeFileSync(path.join(wt, 'compose.yaml'), 'services: {}\n');
  const docker = fakeDocker([
    { name: 'scratch', project: 'tools', service: 'scratch', workingDir: wt, configFiles: [path.join(wt, 'compose.yaml')] },
    { name: 'home-proxy', networkMode: 'host' },
  ]);
  const m = new Manager({ run: docker.run, dataDir: t.dataDir, homeCaddyfile: t.caddyfile, proxyContainer: 'home-proxy', sablierUrl: 'http://s', homeDomain: 'home.test', fetcher: async () => json({}), settleMs: 0, sleep: async () => {} });
  await m.refresh();
  m.enable({ container: 'scratch', members: [], addresses: [], idle: '1h' });
  await m.idle();
  rmSync(path.join(t.root, 'worktree'), { recursive: true });
  await m.refresh();
  assert.deepEqual(m.problemsOf(m.state.apps.scratch), []);
});

// Stirling-PDF and ConvertX both sleep in tools; Stirling-PDF was then
// recreated from a worktree to try a branch.
async function oneInAWorktree() {
  const s = held();
  await s.m.refresh();
  s.m.enable(ENABLE);
  await s.m.idle();
  s.m.enable(CONVERTX);
  await s.m.idle();
  const wt = path.join(s.t.root, 'worktree', 'stacks', 'tools');
  Object.assign(s.docker.containers.get('stirling-pdf')!, { workingDir: wt, configFiles: [path.join(wt, 'compose.yaml')], labels: {}, ports: [{ hostIp: '', hostPort: 8090, target: 8080 }] });
  return { ...s, wt };
}

test('review 17: Repair of one app leaves another app\'s container in its worktree', async () => {
  const { docker, m, wt } = await oneInAWorktree();
  docker.containers.get('convertx')!.labels = {};
  await m.refresh();
  await m.idle();
  docker.calls.length = 0;
  const r = m.repair('convertx');
  await m.idle();
  assert.ok('job' in r);
  assert.equal(r.job.status, 'done', r.job.log.join('\n'));
  assert.deepEqual(docker.calls.filter((c) => c.startsWith('compose')).map((c) => c.split(' --no-build ')[1]), ['convertx']);
  assert.equal(docker.containers.get('stirling-pdf')!.workingDir, wt);
  assert.match(r.job.log.join('\n'), /Left stirling-pdf alone: it was last started from .*worktree/);
});

test('review 17: an orphan\'s Repair leaves an app\'s container in its worktree', async () => {
  const { docker, m, wt } = await oneInAWorktree();
  delete m.state.apps.convertx;
  await m.refresh();
  await m.idle();
  assert.deepEqual(m.orphans().map((o) => o.container), ['convertx']);
  docker.calls.length = 0;
  const r = m.repairStack('convertx');
  await m.idle();
  assert.ok('job' in r);
  assert.equal(r.job.status, 'done', r.job.log.join('\n'));
  assert.equal(docker.containers.get('stirling-pdf')!.workingDir, wt);
});

test('review 18: a change that skips a container in a worktree says so, not "none exist"', async () => {
  const { m } = await oneInAWorktree();
  await m.refresh();
  await m.idle();
  const r = m.setIdle('stirling-pdf', '4h');
  await m.idle();
  assert.ok('job' in r);
  const log = r.job.log.join('\n');
  assert.match(log, /Left stirling-pdf alone: it was last started from .*worktree/);
  assert.doesNotMatch(log, /None of its containers exist/);
});

test('review 19: "Keep always on" for an app in a worktree promises no Repair it no longer has', async () => {
  const { m } = await oneInAWorktree();
  await m.refresh();
  await m.idle();
  const r = m.disable('stirling-pdf');
  await m.idle();
  assert.ok('job' in r);
  const log = r.job.log.join('\n');
  assert.match(log, /Left stirling-pdf alone/);
  assert.doesNotMatch(log, /Repair brings it back here/);
});

// ── small issues left from the reviews ──────────────────────────────────────

test('no Repair is offered while a change is under way, only once it is done', async () => {
  const { docker, m } = setup();
  await m.refresh();
  m.enable(ENABLE);
  await m.idle();
  // Mid "Keep always on": the container is already recreated without its
  // labels, but the app is only removed when the job ends.
  let seen: string[] | null = null;
  let orphansSeen: string[] | null = null;
  const run = docker.run;
  docker.run = async (args, opts) => {
    const r = await run(args, opts);
    if (args[0] === 'compose') {
      await m.refresh();
      seen = m.problemsOf(m.state.apps['stirling-pdf']);
      orphansSeen = m.orphans().map((o) => o.container);
    }
    return r;
  };
  (m as unknown as { deps: { run: unknown } }).deps.run = docker.run;
  m.disable('stirling-pdf');
  await m.idle();
  assert.deepEqual(seen, [], 'no problem while the change runs');
  assert.deepEqual(orphansSeen, []);
});

test('an app whose stack folder is gone says so, and its idle time is refused rather than failing', async () => {
  const { m } = setup();
  await m.refresh();
  m.enable(ENABLE);
  await m.idle();
  const app = m.state.apps['stirling-pdf'];
  app.configFiles = ['/nowhere/stacks/tools/compose.yaml'];
  app.workingDir = '/nowhere/stacks/tools';
  assert.match(m.folderGone(app) ?? '', /\/nowhere\/stacks\/tools\/compose\.yaml is gone/);
  const r = m.setIdle('stirling-pdf', '4h');
  assert.ok('problem' in r && /is gone/.test(r.problem), JSON.stringify(r));
  const rep = m.repair('stirling-pdf');
  assert.ok('problem' in rep && /is gone/.test(rep.problem));
});

test('a proxy that keeps refusing its files is retried on the same job, not a new one each time', async () => {
  const t = tempStack();
  const base = { project: 'tools', workingDir: t.workingDir, configFiles: [t.composeFile] };
  const docker = fakeDocker([{ name: 'stirling-pdf', service: 'stirling-pdf', ...base, ports: [{ hostIp: '', hostPort: 8090, target: 8080 }] }, { name: 'home-proxy', networkMode: 'host' }]);
  docker.listening = [443, 8090];
  let clock = 1_000_000;
  const m = new Manager({ run: docker.run, dataDir: t.dataDir, homeCaddyfile: t.caddyfile, proxyContainer: 'home-proxy', sablierUrl: 'http://s', homeDomain: 'home.test', fetcher: async () => new Response('OK'), now: () => clock, settleMs: 0, sleep: async () => {} });
  await m.refresh();
  m.enable(ENABLE);
  await m.idle();
  writeFileSync(path.join(t.dataDir, 'caddy', 'names.caddy'), '# out of line\n');
  docker.failReload = true;
  for (let i = 0; i < 4; i++) {
    clock += 6 * 60_000;
    await m.refresh();
    await m.idle();
  }
  const syncs = m.jobs.filter((j) => /brought back in line/.test(j.title));
  assert.equal(syncs.length, 1, 'one job, retried');
  // Twenty newer jobs push it off the list; a retry brings it back.
  for (let i = 0; i < 20; i++) m.enqueue(`filler ${i}`, async () => {});
  await m.idle();
  assert.ok(!m.jobs.includes(syncs[0]));
  clock += 6 * 60_000;
  await m.refresh();
  await m.idle();
  assert.ok(m.jobs.includes(syncs[0]), 'shown again when retried');
  assert.equal(syncs[0].status, 'failed');
  assert.ok(syncs[0].log.filter((l) => /Tried again/.test(l)).length >= 3, syncs[0].log.join('\n'));
  docker.failReload = false;
  clock += 6 * 60_000;
  await m.refresh();
  await m.idle();
  assert.equal(m.jobs.filter((j) => /brought back in line/.test(j.title)).length, 1);
  assert.equal(syncs[0].status, 'done', 'the same job ends done once the proxy takes the files');
});

test('page only: changes the proxy files and the saved app, and restarts nothing', async () => {
  const { t, docker, m } = setup();
  await m.refresh();
  m.enable(ENABLE);
  await m.idle();
  const names = () => readFileSync(path.join(t.dataDir, 'caddy', 'names.caddy'), 'utf8');
  docker.calls.length = 0;
  const on = m.setPageOnly('stirling-pdf', true);
  assert.ok('job' in on);
  assert.ok('problem' in m.setIdle('stirling-pdf', '4h'), 'held while the change waits');
  await m.idle();
  assert.equal(on.job.status, 'done', on.job.log.join('\n'));
  assert.doesNotMatch(names(), /import wake/);
  assert.equal(docker.calls.filter((c) => c.startsWith('compose') || c.startsWith('stop')).length, 0);
  assert.equal(docker.calls.filter((c) => c.includes('caddy reload')).length, 1);
  assert.equal(JSON.parse(readFileSync(path.join(t.dataDir, 'apps.json'), 'utf8')).apps['stirling-pdf'].pageOnly, true);
  // It survives the other changes to the app.
  m.setIdle('stirling-pdf', '4h');
  await m.idle();
  assert.equal(m.state.apps['stirling-pdf'].pageOnly, true);
  m.setPageOnly('stirling-pdf', false);
  await m.idle();
  assert.match(names(), /import wake/);
  assert.ok('problem' in m.setPageOnly('nope', true));
});

test('page only: a proxy that refuses the files leaves the app as it was', async () => {
  const { t, docker, m } = setup();
  await m.refresh();
  m.enable(ENABLE);
  await m.idle();
  docker.failReload = true;
  const r = m.setPageOnly('stirling-pdf', true);
  await m.idle();
  assert.ok('job' in r);
  assert.equal(r.job.status, 'failed');
  assert.ok(!m.state.apps['stirling-pdf'].pageOnly);
  assert.match(readFileSync(path.join(t.dataDir, 'caddy', 'names.caddy'), 'utf8'), /import wake/);
});

// ── an app and its helpers ─────────────────────────────────────────────────

const FIREFOX: FakeContainer[] = [
  { name: 'firefox', service: 'firefox', memory: 500 * 1024 ** 2 },
  { name: 'firefox-login', service: 'firefox-login' },
  { name: 'firefox-web', service: 'firefox-web', dependsOn: ['firefox-login'], ports: [{ hostIp: '127.0.0.1', hostPort: 3012, target: 80 }, { hostIp: '', hostPort: 3011, target: 443 }] },
];
const ALL = ['firefox', 'firefox-login', 'firefox-web'];

test('group: letting any one of them sleep takes them all, and every action is for all', async () => {
  const { docker, m } = setup(FIREFOX);
  await m.refresh();
  // Asked from a helper, with no other member named.
  const r = m.enable({ container: 'firefox-login', members: [], addresses: ['name:firefox'], idle: '4h' });
  assert.ok('job' in r, JSON.stringify(r));
  await m.idle();
  assert.equal(r.job.status, 'done', r.job.log.join('\n'));
  assert.deepEqual(m.apps().map((a) => [a.id, a.members.map((x) => x.container)]), [['firefox', ALL]]);
  for (const c of ALL) assert.equal(docker.containers.get(c)!.labels!['sablier.group'], 'firefox', c);
  m.sleepNow('firefox');
  await m.idle();
  for (const c of ALL) assert.equal(docker.containers.get(c)!.state, 'exited', c);
  assert.equal(docker.containers.get('stirling-pdf')!.state ?? 'running', 'running', 'its neighbours in the stack stay');
  m.disable('firefox');
  await m.idle();
  for (const c of ALL) assert.equal(docker.containers.get(c)!.labels!['sablier.group'], undefined, c);
});

test('group: the preview offers the whole app and its address, from any of its containers', async () => {
  const { m } = setup(FIREFOX);
  await m.refresh();
  for (const c of ALL) {
    const p = m.preview(c)!;
    assert.equal(p.container, 'firefox');
    assert.deepEqual(p.members, ALL);
    assert.deepEqual(p.addresses.filter((a) => a.selected).map((a) => a.key), ['name:firefox']);
  }
});

test('group: an app set to sleep before its helpers were known says which are left out, and includes them', async () => {
  const { t, docker, m } = setup(FIREFOX);
  // Set to sleep while its helpers did not exist yet.
  const helpers = ALL.slice(1).map((c) => [c, docker.containers.get(c)!] as const);
  for (const [c] of helpers) docker.containers.delete(c);
  await m.refresh();
  m.enable({ container: 'firefox', members: [], addresses: [], idle: '4h' });
  await m.idle();
  for (const [c, x] of helpers) docker.containers.set(c, x);
  await m.refresh();
  m.state.apps.firefox.pageOnly = true;
  assert.deepEqual(m.groupOf('firefox')!.missing, ['firefox-login', 'firefox-web']);
  assert.deepEqual(m.groupOf('firefox-web')!.id, 'firefox', 'still shown with its app');
  const r = m.include('firefox');
  assert.ok('job' in r, JSON.stringify(r));
  assert.ok('problem' in m.include('firefox'), 'held while the change waits');
  await m.idle();
  assert.equal(r.job.status, 'done', r.job.log.join('\n'));
  assert.deepEqual(m.state.apps.firefox.members.map((x) => x.container), ALL);
  assert.equal(m.state.apps.firefox.pageOnly, true, 'its other settings stay');
  assert.equal(m.state.apps.firefox.idle, '4h');
  assert.match(readFileSync(path.join(t.workingDir, 'compose.override.yaml'), 'utf8'), /"firefox-login":/);
  assert.equal(docker.containers.get('firefox-web')!.labels!['sablier.group'], 'firefox');
  assert.ok('problem' in m.include('firefox'), 'nothing left to include');
  assert.ok('problem' in m.include('nope'));
});

test('group: one locked member locks the whole app', async () => {
  const { m } = setup([{ name: 'opencloud', service: 'opencloud', dependsOn: ['helper'] }, { name: 'helper', service: 'helper' }]);
  await m.refresh();
  assert.match(m.groupOf('helper')!.locked!, /backup/);
  const r = m.enable({ container: 'helper', members: [], addresses: [], idle: '1h' });
  assert.ok('problem' in r && /backup/.test(r.problem));
});

test('review: the status of an app counts its helpers', async () => {
  const { docker, m } = setup(FIREFOX);
  await m.refresh();
  m.enable({ container: 'firefox', members: [], addresses: [], idle: '1h' });
  await m.idle();
  assert.equal(m.appStatus('firefox').code, 200);
  Object.assign(docker.containers.get('firefox-web')!, { state: 'exited', exitCode: 1 });
  await m.refresh();
  assert.deepEqual(m.appStatus('firefox'), { code: 503, text: 'firefox-web: exited (exit 1)' });
  assert.equal(m.statusOf('firefox').code, 200, 'the page still shows each container as it is');
  for (const c of ALL) Object.assign(docker.containers.get(c)!, { state: 'exited', exitCode: 143 });
  await m.refresh();
  assert.deepEqual(m.appStatus('firefox'), { code: 200, text: 'asleep' });
  assert.equal(m.appStatus('nope').code, 404);
});

test('review: a locked helper is not offered to include', async () => {
  const { m } = setup([{ name: 'opencloud', service: 'opencloud', dependsOn: ['helper'] }, { name: 'helper', service: 'helper' }]);
  await m.refresh();
  m.state.apps.helper = { id: 'helper', project: 'tools', workingDir: '/x', configFiles: [], members: [{ container: 'helper', service: 'helper', restartAlways: false }], idle: '1h', addresses: [], enabledAt: 0 };
  assert.deepEqual(m.groupOf('helper')!.missing, []);
});

test('group: an include that fails puts everything back', async () => {
  const { t, docker, m } = setup(FIREFOX);
  // Set to sleep while its helpers did not exist yet.
  const helpers = ALL.slice(1).map((c) => [c, docker.containers.get(c)!] as const);
  for (const [c] of helpers) docker.containers.delete(c);
  await m.refresh();
  m.enable({ container: 'firefox', members: [], addresses: [], idle: '4h' });
  await m.idle();
  for (const [c, x] of helpers) docker.containers.set(c, x);
  await m.refresh();
  docker.failCompose = true;
  const r = m.include('firefox');
  await m.idle();
  assert.ok('job' in r);
  assert.equal(r.job.status, 'failed');
  assert.deepEqual(m.state.apps.firefox.members.map((x) => x.container), ['firefox']);
  assert.doesNotMatch(readFileSync(path.join(t.workingDir, 'compose.override.yaml'), 'utf8'), /firefox-web/);
});
