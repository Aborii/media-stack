import assert from 'node:assert/strict';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { Manager } from '../src/manager.ts';
import { listen, makePageHandler, makeStatusHandler } from '../src/web.ts';
import { fakeDocker, tempStack } from './helpers.ts';

function manager() {
  const t = tempStack();
  const docker = fakeDocker([
    { name: 'stirling-pdf', project: 'tools', service: 'stirling-pdf', workingDir: t.workingDir, configFiles: [t.composeFile], ports: [{ hostIp: '', hostPort: 8090, target: 8080 }] },
    { name: 'crashed', project: 'tools', service: 'crashed', workingDir: t.workingDir, configFiles: [t.composeFile], state: 'exited', exitCode: 2 },
    { name: 'home-proxy', networkMode: 'host' },
  ]);
  const m = new Manager({ run: docker.run, dataDir: t.dataDir, homeCaddyfile: t.caddyfile, proxyContainer: 'home-proxy', sablierUrl: 'http://sablier:10000', homeDomain: 'home.test', fetcher: async () => new Response('OK'), settleMs: 0, sleep: async () => {} });
  return m;
}

// The gate: signed in when the cookie says so.
const gate: typeof fetch = async (input, init) => {
  const url = String(input);
  if (url.endsWith('/auth')) {
    const cookie = new Headers(init?.headers).get('cookie') ?? '';
    return cookie.includes('s=ok') ? new Response('ok') : new Response('', { status: 401, headers: { 'x-login-redirect': '/login?next=%2F' } });
  }
  if (url.includes('/login')) return new Response('<form>', { status: 200, headers: { 'content-type': 'text/html', 'set-cookie': 's=ok' } });
  return new Response('', { status: 404 });
};

// The real fetch is switched off for tests (no-network.ts); this is the
// local server only.
type Reply = { status: number; headers: Record<string, string | string[] | undefined>; text: string; json: () => unknown };
function call(url: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: opts.method ?? 'GET', headers: opts.headers }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json: () => JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(opts.body);
  });
}

async function serve(handler: Parameters<typeof listen>[0]) {
  const server = listen(handler, 0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: () => server.close() };
}

test('the page is closed without a session, and open with one', async () => {
  const m = manager();
  await m.refresh();
  const s = await serve(makePageHandler({ manager: m, loginUrl: 'http://gate', homeDomain: 'home.test', fetcher: gate, meminfo: () => ({ total: 100, available: 40 }) }));
  try {
    const out = await call(`${s.base}/`);
    assert.equal(out.status, 302);
    assert.equal(out.headers.location, '/login?next=%2F');
    const api = await call(`${s.base}/api/state`);
    assert.equal(api.status, 401);
    const login = await call(`${s.base}/login`);
    assert.equal(String(login.headers['set-cookie']), 's=ok');
    const page = await call(`${s.base}/`, { headers: { cookie: 's=ok' } });
    assert.match(page.text, /<title>Idler<\/title>/);
    const state = (await call(`${s.base}/api/state`, { headers: { cookie: 's=ok' } })).json() as Record<string, unknown>;
    assert.equal(state.homeDomain, 'home.test');
    assert.deepEqual(state.memory, { total: 100, available: 40 });
    const containers = state.containers as { name: string; locked: string | null }[];
    assert.match(containers.find((c) => c.name === 'home-proxy')!.locked!, /wakes the others/);
    const pv = await call(`${s.base}/api/preview?container=stirling-pdf`, { headers: { cookie: 's=ok' } });
    assert.equal((pv.json() as { addresses: unknown[] }).addresses.length, 2);
    assert.equal((await call(`${s.base}/api/preview?container=nope`, { headers: { cookie: 's=ok' } })).status, 404);
    assert.equal((await call(`${s.base}/healthz`)).status, 200);
  } finally {
    s.close();
  }
});

test('actions need the X-Idler header and a JSON object, and answer with a job or a problem', async () => {
  const m = manager();
  await m.refresh();
  const s = await serve(makePageHandler({ manager: m, loginUrl: 'http://gate', homeDomain: 'home.test', fetcher: gate }));
  const post = (path: string, body: unknown, headers: Record<string, string> = { 'x-idler': '1' }) =>
    call(`${s.base}${path}`, { method: 'POST', headers: { cookie: 's=ok', 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  try {
    assert.equal((await post('/api/enable', {}, {})).status, 403);
    assert.equal((await post('/api/enable', '[1]')).status, 400);
    const ok = await post('/api/enable', { container: 'stirling-pdf', members: [], addresses: ['name:stirling'], idle: '1h' });
    assert.equal(ok.status, 202);
    await m.idle();
    assert.equal((await post('/api/keep', { app: 'stirling-pdf', hours: 3 })).status, 400);
    assert.equal((await post('/api/keep', { app: 'stirling-pdf', hours: 4 })).status, 202);
    assert.equal((await post('/api/idle', { app: 'stirling-pdf', idle: 'forever' })).status, 409);
    assert.equal((await post('/api/page-only', { app: 'stirling-pdf', pageOnly: 'yes' })).status, 400);
    assert.equal((await post('/api/page-only', { app: 'stirling-pdf', pageOnly: true })).status, 202);
    await m.idle();
    const state = (await call(`${s.base}/api/state`, { headers: { cookie: 's=ok' } })).json() as { apps: { pageOnly: boolean }[] };
    assert.equal(state.apps[0].pageOnly, true);
    assert.equal((await post('/api/sleep', { app: 'nope' })).status, 409);
    assert.equal((await post('/api/nothing', {})).status, 404);
    assert.equal((await post('/api/include', { app: 'stirling-pdf' })).status, 409, 'it has no helpers to include');
    assert.equal((await call(`${s.base}/api/wake`, { method: 'PUT', headers: { cookie: 's=ok' } })).status, 405);
    await m.idle();
  } finally {
    s.close();
  }
});

test('a gate that does not answer keeps the page closed', async () => {
  const m = manager();
  const s = await serve(makePageHandler({ manager: m, loginUrl: 'http://gate', homeDomain: 'home.test', fetcher: async () => { throw new Error('down'); } }));
  try {
    assert.equal((await call(`${s.base}/`, { headers: { cookie: 's=ok' } })).status, 503);
  } finally {
    s.close();
  }
});

test('status answers for the dashboard', async () => {
  const m = manager();
  await m.refresh();
  const s = await serve(makeStatusHandler(m));
  try {
    assert.equal((await call(`${s.base}/status/stirling-pdf`)).status, 200);
    assert.equal((await call(`${s.base}/status/crashed`)).status, 503);
    assert.equal((await call(`${s.base}/status/nope`)).status, 404);
    assert.equal((await call(`${s.base}/status/sablier`)).status, 200);
    assert.equal((await call(`${s.base}/other`)).status, 404);
    assert.equal((await call(`${s.base}/healthz`)).status, 200);
  } finally {
    s.close();
  }
});

test('the page shell has one menu builder for the button and the right-click', async () => {
  const { renderPage } = await import('../src/views/page.ts');
  const html = renderPage();
  // The script is a string inside a template literal; one wrong escape and
  // the browser gets a page that never loads.
  const { Script } = await import('node:vm');
  const script = /<script>([\s\S]*)<\/script>/.exec(html)![1];
  assert.doesNotThrow(() => new Script(script));
  assert.match(html, /function menuItems/);
  assert.match(html, /addEventListener\('contextmenu'/);
  assert.equal((html.match(/openMenu\(/g) ?? []).length, 3, 'defined once, called from the click and the right-click');
});

test('buttons and links in the menu use the page font, not the browser default', async () => {
  const { renderPage } = await import('../src/views/page.ts');
  assert.match(renderPage(), /button,input,select\{font:inherit\}/);
});
