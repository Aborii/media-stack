// idler: the page that picks which containers sleep, and the status answers
// for the dashboard. Sablier does the sleeping and waking; this sets it up.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Manager } from './manager.ts';
import { runDocker } from './run.ts';
import { listen, makePageHandler, makeStatusHandler } from './web.ts';

const env = (k: string, d: string) => process.env[k] || d;

const manager = new Manager({
  run: runDocker,
  dataDir: env('DATA_DIR', '/data'),
  homeCaddyfile: env('HOME_CADDYFILE', '/home/aborii/media-stack/stacks/home-domain/Caddyfile'),
  proxyContainer: env('PROXY_CONTAINER', 'home-proxy'),
  sablierUrl: env('SABLIER_URL', 'http://sablier:10000').replace(/\/+$/, ''),
});

// home-proxy imports these; missing files only cost a warning there, but a
// restart of the proxy should find the apps that already sleep.
const caddyDir = path.join(env('DATA_DIR', '/data'), 'caddy');
if (!existsSync(path.join(caddyDir, 'names.caddy')) || !existsSync(path.join(caddyDir, 'sites.caddy'))) manager.ensureCaddyFiles();

function meminfo(): { total: number; available: number } | null {
  try {
    const text = readFileSync('/proc/meminfo', 'utf8');
    const kb = (k: string) => Number(new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(text)?.[1] ?? NaN) * 1024;
    const total = kb('MemTotal');
    const available = kb('MemAvailable');
    return Number.isFinite(total) && Number.isFinite(available) ? { total, available } : null;
  } catch {
    return null;
  }
}

listen(makePageHandler({ manager, loginUrl: env('LOGIN_URL', 'http://idler-login:8000'), homeDomain: env('HOME_DOMAIN', 'home.almofleh.dev'), meminfo }), Number(env('PORT', '8080')));
listen(makeStatusHandler(manager), Number(env('STATUS_PORT', '8081')));

const every = Number(env('REFRESH_SECONDS', '20')) * 1000;
const tick = async () => {
  await manager.refresh();
  setTimeout(tick, every);
};
void tick();
console.log('idler: page on :%s, status on :%s', env('PORT', '8080'), env('STATUS_PORT', '8081'));
