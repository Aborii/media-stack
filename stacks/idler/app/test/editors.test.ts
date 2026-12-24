import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { Manager } from '../src/manager.ts';
import { caddyFiles, type App } from '../src/plan.ts';
import { listen, makeStatusHandler } from '../src/web.ts';
import { fakeDocker, tempStack } from './helpers.ts';

const LIST = '<wopi-discovery>https://office.home.test/hosting/wopi/word/edit</wopi-discovery>';
const ICON = '/web-apps/apps/documenteditor/main/resources/img/favicon.ico';

function setup() {
  const t = tempStack();
  writeFileSync(t.caddyfile, '*.{$HOME_DOMAIN} {\n\timport app cloud 9200\n\timport app office 8095\n}\n');
  const base = { project: 'opencloud', workingDir: t.workingDir, configFiles: [t.composeFile] };
  const docker = fakeDocker([
    { name: 'opencloud', service: 'opencloud', dependsOn: ['euro-office'], ...base, ports: [{ hostIp: '127.0.0.1', hostPort: 9200, target: 9200 }] },
    { name: 'euro-office', service: 'euro-office', health: 'healthy', ...base, ports: [{ hostIp: '127.0.0.1', hostPort: 8095, target: 80 }] },
    { name: 'home-proxy', networkMode: 'host' },
  ]);
  const net = { asked: [] as { url: string; headers: Headers }[], editorUp: true, sablierUp: true, now: 1_000_000 };
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    net.asked.push({ url, headers: new Headers(init?.headers) });
    if (url.startsWith('http://sablier')) return net.sablierUp ? new Response('{}') : new Response('no', { status: 500 });
    if (!net.editorUp) return new Response('bad gateway', { status: 502 });
    if (url === `http://euro-office:80${ICON}`) return new Response(null, { status: 302, headers: { location: `https://office.home.test/9.3.7-abc${ICON}` } });
    if (url === `http://euro-office:80/9.3.7-abc${ICON}`) return new Response(new Uint8Array([0, 0, 1, 255]), { headers: { 'content-type': 'image/x-icon' } });
    if (url === 'http://euro-office:80/hosting/discovery') return new Response(LIST, { headers: { 'content-type': 'text/xml' } });
    throw new Error(`unexpected ${url}`);
  };
  const m = new Manager({ run: docker.run, dataDir: t.dataDir, homeCaddyfile: t.caddyfile, proxyContainer: 'home-proxy', sablierUrl: 'http://sablier:10000', homeDomain: 'home.test', fetcher, now: () => net.now, settleMs: 0, sleep: async () => {} });
  const pokes = () => net.asked.filter((a) => a.url.includes('/poke?group=euro-office')).length;
  return { t, docker, m, net, pokes };
}

const ENABLE = { container: 'euro-office', members: [], addresses: ['name:office'], idle: '1h' };

async function enabled() {
  const s = setup();
  await s.m.refresh();
  const r = s.m.enable(ENABLE);
  assert.ok('job' in r, JSON.stringify(r));
  await s.m.idle();
  assert.equal(r.job.status, 'done', r.job.log.join('\n'));
  return s;
}

test('the editor is an app of its own, though OpenCloud depends on it', async () => {
  const { m } = setup();
  await m.refresh();
  assert.deepEqual(m.groupOf('euro-office')!.members, ['euro-office']);
  assert.equal(m.groupOf('euro-office')!.locked, null);
  assert.match(m.groupOf('opencloud')!.locked!, /backup/);
  assert.equal(m.preview('euro-office')!.editor, true);
});

test('letting it sleep copies its list first, asked for under its home name', async () => {
  const { m, net } = await enabled();
  assert.equal(m.copyOf('euro-office', '/hosting/discovery')!.body.toString(), LIST);
  const icon = m.copyOf('euro-office', ICON)!;
  assert.deepEqual([icon.type, [...icon.body]], ['image/x-icon', [0, 0, 1, 255]], 'its redirect is followed, and bytes stay bytes');
  const asked = net.asked.find((a) => a.url.endsWith('/hosting/discovery'))!;
  assert.equal(asked.headers.get('x-forwarded-host'), 'office.home.test');
  assert.equal(asked.headers.get('x-forwarded-proto'), 'https');
  assert.equal(m.copyOf('euro-office', '/etc/passwd'), null);
  assert.equal(m.copyOf('opencloud', '/hosting/discovery'), null);
});

test('without a copy it is not put to sleep at all', async () => {
  const { m, net, docker } = setup();
  await m.refresh();
  net.editorUp = false;
  const r = m.enable(ENABLE);
  await m.idle();
  assert.ok('job' in r);
  assert.equal(r.job.status, 'failed');
  assert.match(r.job.log.join(), /answered 502/);
  assert.deepEqual(m.state.apps, {});
  assert.equal(docker.calls.filter((c) => c.startsWith('compose')).length, 0);
});

test('the copy is taken again when the editor starts, once, and a failed one keeps the last', async () => {
  const { t, m, net } = await enabled();
  const lists = () => net.asked.filter((a) => a.url.endsWith('/hosting/discovery')).length;
  await m.refresh();
  const before = lists();
  await m.refresh();
  assert.equal(lists(), before, 'reading it on every refresh would count as use');
  const file = path.join(t.dataDir, 'copies', 'euro-office.json');
  const old = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...old, startedAt: 1 }));
  net.editorUp = false;
  await m.refresh();
  assert.equal(m.copyOf('euro-office', '/hosting/discovery')!.body.toString(), LIST);
  net.editorUp = true;
  await m.refresh();
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).startedAt, old.startedAt);
});

test('a connected document keeps it awake, about once a minute', async () => {
  const { m, net, docker, pokes } = await enabled();
  net.now += 600_000;
  await m.refresh();
  assert.equal(pokes(), 0, 'nothing connected, so it may fall asleep');
  docker.connected = [8095];
  await m.refresh();
  assert.equal(pokes(), 1);
  net.now += 20_000;
  await m.refresh();
  assert.equal(pokes(), 1);
  net.now += 45_000;
  docker.failNetstat = true;
  await m.refresh();
  assert.equal(pokes(), 2, 'a reading that fails keeps what was last seen');
  docker.failNetstat = false;
  docker.connected = [9200];
  net.now += 65_000;
  await m.refresh();
  assert.equal(pokes(), 2, 'OpenCloud being used is not the editor being used');
});

test('with a document open it is neither stopped nor recreated', async () => {
  const { m, docker, net } = await enabled();
  const touched = () => docker.calls.filter((c) => c.startsWith('stop') || c.startsWith('compose')).length;
  const before = touched();
  docker.connected = [8095];
  for (const act of [() => m.sleepNow('euro-office'), () => m.setIdle('euro-office', '4h'), () => m.disable('euro-office'), () => m.repair('euro-office')]) {
    const r = act();
    await m.idle();
    assert.ok('job' in r);
    assert.equal(r.job.status, 'failed');
    assert.match(r.job.log.join(), /lose the edits/);
  }
  assert.equal(touched(), before);
  docker.connected = [];
  net.now += 60_000;
  const saving = m.sleepNow('euro-office');
  await m.idle();
  assert.ok('job' in saving && saving.job.status === 'failed', 'just closed, so it may still be saving');
  net.now += 61_000;
  docker.failNetstat = true;
  const blind = m.sleepNow('euro-office');
  await m.idle();
  assert.ok('job' in blind && blind.job.status === 'failed', 'not knowing counts as open');
  docker.failNetstat = false;
  const ok = m.sleepNow('euro-office');
  await m.idle();
  assert.ok('job' in ok && ok.job.status === 'done');
  assert.equal(touched(), before + 1);
});

test('asking whether it is ready wakes it, and answers from the container as it is now', async () => {
  const { m, net, docker, pokes } = await enabled();
  const c = docker.containers.get('euro-office')!;
  Object.assign(c, { state: 'exited', exitCode: 0 });
  assert.deepEqual(await m.readyEditor('euro-office'), { code: 503, text: 'It is starting.' });
  assert.equal(pokes(), 1);
  Object.assign(c, { state: 'running', health: 'starting' });
  assert.equal((await m.readyEditor('euro-office')).code, 503);
  assert.equal(pokes(), 1, 'the page asks every second; Sablier is not');
  c.health = 'healthy';
  assert.equal((await m.readyEditor('euro-office')).code, 200);
  net.now += 11_000;
  net.sablierUp = false;
  assert.equal((await m.readyEditor('euro-office')).code, 200, 'up is up, whatever Sablier says');
  Object.assign(c, { state: 'exited' });
  const r = await m.readyEditor('euro-office');
  assert.equal(r.code, 503);
  assert.match(r.text, /cannot be woken: Sablier answered 500/);
  assert.equal((await m.readyEditor('opencloud')).code, 404);
});

test('review: while it is being set to sleep, the proxy already gets its answers', async () => {
  const s = setup();
  await s.m.refresh();
  const seen: unknown[] = [];
  const run = s.docker.run;
  const m = new Manager({ run: async (a, o) => {
    if (a[0] === 'compose') {
      s.docker.containers.get('euro-office')!.health = 'starting';
      seen.push(m.apps().length, m.copyOf('euro-office', '/hosting/discovery')?.body.toString(), await m.readyEditor('euro-office'));
    }
    return run(a, o);
  }, dataDir: s.t.dataDir, homeCaddyfile: s.t.caddyfile, proxyContainer: 'home-proxy', sablierUrl: 'http://sablier:10000', homeDomain: 'home.test', fetcher: async (u) => new Response(String(u).endsWith('discovery') ? LIST : 'x'), settleMs: 0, sleep: async () => {} });
  await m.refresh();
  m.enable(ENABLE);
  await m.idle();
  assert.deepEqual(seen, [0, LIST, { code: 503, text: 'It is starting.' }]);
});

test('review: a damaged copy is taken again, and never stops the port guard', async () => {
  const { t, m } = await enabled();
  const file = path.join(t.dataDir, 'copies', 'euro-office.json');
  writeFileSync(file, '{"startedAt": 17');
  assert.equal(m.copyOf('euro-office', '/hosting/discovery'), null);
  await m.refresh();
  assert.equal(m.refreshError, null);
  assert.equal(m.copyOf('euro-office', '/hosting/discovery')!.body.toString(), LIST);
});

test('review: a container missing for a moment is a wait, not an error', async () => {
  const { m, docker } = await enabled();
  docker.containers.delete('euro-office');
  assert.equal((await m.readyEditor('euro-office')).code, 503);
});

test('review: repairing an editor no app owns needs a yes, since an open document cannot be seen', async () => {
  const { t, m, docker } = await enabled();
  m.state.apps = {};
  await m.refresh();
  await m.idle();
  assert.deepEqual(m.orphans().map((o) => o.container), ['euro-office']);
  const before = docker.calls.filter((c) => c.startsWith('compose')).length;
  const r = m.repairStack('euro-office');
  assert.ok('problem' in r && /Close any document/.test(r.problem));
  assert.equal(docker.calls.filter((c) => c.startsWith('compose')).length, before);
  const yes = m.repairStack('euro-office', true);
  await m.idle();
  assert.ok('job' in yes && yes.job.status === 'done', t.root);
});

test('what wakes it cannot be changed', async () => {
  const { m } = await enabled();
  const r = m.setPageOnly('euro-office', false);
  assert.ok('problem' in r && /Opening a document/.test(r.problem));
});

test('the proxy: copies and openings go to this page, the rest to the editor', async () => {
  const { m } = await enabled();
  const { names } = caddyFiles(m.apps());
  assert.match(names, /@idler_n0_copy path \/hosting\/discovery \/web-apps\S+favicon\.ico\n\thandle @idler_n0_copy \{\n\t\trewrite \* \/copy\/euro-office\{path\}\n\t\treverse_proxy 127\.0\.0\.1:3014\n/);
  assert.match(names, /@idler_n0_open \{\n\t\tmethod POST\n\t\tpath \/hosting\/wopi\/\*\n/);
  assert.match(names, /handle_errors 500 502 \{\n\t@idler_n0_down host office/);
  assert.doesNotMatch(names, /import wake|blocking/, 'a request that is not a page never wakes it');
  const other: App = { ...m.apps()[0], id: 'plain' };
  assert.doesNotMatch(caddyFiles([other]).names, /3014|502/);
});

function call(url: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: opts.method ?? 'GET', headers: opts.headers }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts) }));
    });
    req.on('error', reject);
    req.end(opts.body);
  });
}

test('the helper server: copies, readiness, and a waiting page that keeps the form', async () => {
  const { m, docker } = await enabled();
  const server = listen(makeStatusHandler(m), 0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const form = { 'content-type': 'application/x-www-form-urlencoded' };
  try {
    const icon = await call(`${base}/copy/euro-office${ICON}`);
    assert.deepEqual([icon.status, [...icon.body]], [200, [0, 0, 1, 255]]);
    assert.equal((await call(`${base}/copy/euro-office/hosting/other`)).status, 404);
    assert.equal((await call(`${base}/ready/euro-office`)).status, 200);
    docker.containers.get('euro-office')!.state = 'exited';
    assert.equal((await call(`${base}/ready/euro-office`)).status, 503);

    const hostile = `access_token=${encodeURIComponent('a+b="><script>alert(1)</script>')}&access_token_ttl=5&submit=x`;
    const page = await call(`${base}/opening/euro-office`, { method: 'POST', headers: form, body: hostile });
    const html = page.body.toString();
    assert.equal(page.status, 200);
    assert.match(html, /name="access_token" value="a\+b=&#34;&#62;&#60;script&#62;alert\(1\)&#60;\/script&#62;"/);
    assert.match(html, /name="access_token_ttl" value="5"/);
    assert.equal(html.match(/<script/g)!.length, 1);
    const nonce = /script-src 'nonce-([^']+)'/.exec(String(page.headers['content-security-policy']))![1];
    assert.ok(html.includes(`<script nonce="${nonce}">`));
    assert.equal(page.headers['cache-control'], 'no-store');
    assert.equal((await call(`${base}/opening/euro-office`)).status, 400);
    assert.equal((await call(`${base}/opening/euro-office`, { method: 'POST', headers: form, body: 'a='.padEnd(70_000, 'x') })).status, 500);
  } finally {
    server.close();
  }
});
