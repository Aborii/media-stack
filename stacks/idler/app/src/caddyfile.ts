// The home names, read from home-proxy's Caddyfile: each `import app <name>
// <port>` line is https://<name>.<home domain> sent to that port on the host.
// The page offers those names as the addresses that wake an app.
export type HomeName = { name: string; port: number; upstreamHost: boolean };

const LINE = /^\s*import\s+(app|app_upstream_host)\s+([a-z0-9-]+)\s+(\d+)\s*$/;

export function parseHomeNames(text: string): HomeName[] {
  const out: HomeName[] = [];
  for (const line of text.split('\n')) {
    const m = LINE.exec(line);
    if (m) out.push({ name: m[2], port: Number(m[3]), upstreamHost: m[1] === 'app_upstream_host' });
  }
  return out;
}
