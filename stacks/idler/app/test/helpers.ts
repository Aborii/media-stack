// A fake docker CLI: containers in memory, compose that applies an override's
// labels and ports to the services it recreates, and a log of every call in
// order, so the tests can check what happened and in which order.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Run, RunResult } from '../src/run.ts';

export type FakeContainer = {
  name: string;
  project?: string;
  service?: string;
  dependsOn?: string[];
  workingDir?: string;
  configFiles?: string[];
  state?: string;
  exitCode?: number;
  health?: string;
  restart?: string;
  networkMode?: string;
  labels?: Record<string, string>;
  ports?: { hostIp: string; hostPort: number; target: number; proto?: string }[];
  memory?: number;
  restartCount?: number;
};

export type FakeDocker = {
  run: Run;
  calls: string[];
  containers: Map<string, FakeContainer>;
  failCompose: boolean;
  failReload: boolean;
  exitAfterRecreate: string | null;
  restartAfterRecreate: string | null;
  listening: number[];
  connected: number[]; // local ports home-proxy holds a connection to
  failNetstat: boolean;
};

function ok(stdout = ''): RunResult {
  return { code: 0, stdout, stderr: '' };
}

function inspectOf(c: FakeContainer): unknown {
  const labels: Record<string, string> = { ...(c.labels ?? {}) };
  if (c.project) {
    labels['com.docker.compose.project'] = c.project;
    labels['com.docker.compose.service'] = c.service ?? c.name;
    if (c.dependsOn) labels['com.docker.compose.depends_on'] = c.dependsOn.map((d) => `${d}:service_started:false`).join(',');
    labels['com.docker.compose.project.working_dir'] = c.workingDir ?? '';
    labels['com.docker.compose.project.config_files'] = (c.configFiles ?? []).join(',');
  }
  const bindings: Record<string, { HostIp: string; HostPort: string }[]> = {};
  for (const p of c.ports ?? []) (bindings[`${p.target}/${p.proto ?? 'tcp'}`] ??= []).push({ HostIp: p.hostIp, HostPort: String(p.hostPort) });
  return {
    Name: `/${c.name}`,
    RestartCount: c.restartCount ?? 0,
    Config: { Image: 'img', Labels: labels },
    State: { Status: c.state ?? 'running', ExitCode: c.exitCode ?? 0, ...(c.health ? { Health: { Status: c.health } } : {}), StartedAt: '2026-12-18T10:00:00Z', FinishedAt: '2026-12-18T09:00:00Z' },
    HostConfig: { NetworkMode: c.networkMode ?? 'mediastack', RestartPolicy: { Name: c.restart ?? 'unless-stopped' }, PortBindings: bindings },
  };
}

// Reads back what overrideYaml wrote: labels and an !override port list.
function applyOverride(text: string, c: FakeContainer, base: FakeContainer): void {
  const lines = text.split('\n');
  let inSvc = false;
  let section = '';
  const labels: Record<string, string> = {};
  let ports: FakeContainer['ports'] | null = null;
  for (const line of lines) {
    const svc = /^ {2}"(.+)":$/.exec(line);
    if (svc) {
      inSvc = svc[1] === c.service;
      continue;
    }
    if (!inSvc) continue;
    if (/^ {4}labels:/.test(line)) section = 'labels';
    else if (/^ {4}ports: !override/.test(line)) {
      section = 'ports';
      ports = [];
    } else if (/^ {4}\S/.test(line)) section = '';
    const kv = /^ {6}"(.+)": "(.*)"$/.exec(line);
    if (section === 'labels' && kv) labels[kv[1]] = kv[2];
    const item = /^ {6}- "(.+)"$/.exec(line);
    if (section === 'ports' && item && ports) {
      const parts = item[1].replace(/\/tcp$/, '').split(':');
      const target = Number(parts.pop());
      const hostPort = Number(parts.pop());
      ports.push({ hostIp: parts.join(':'), hostPort, target });
    }
  }
  c.labels = { ...(base.labels ?? {}), ...labels };
  c.ports = ports ?? base.ports;
}

export function fakeDocker(list: FakeContainer[]): FakeDocker {
  const containers = new Map(list.map((c) => [c.name, { ...c }]));
  const originals = new Map(list.map((c) => [c.name, structuredClone(c)]));
  const fake: FakeDocker = {
    calls: [],
    containers,
    failCompose: false,
    failReload: false,
    exitAfterRecreate: null,
    restartAfterRecreate: null,
    listening: [],
    connected: [],
    failNetstat: false,
    run: async (args) => {
      fake.calls.push(args.join(' '));
      if (args[0] === 'ps') return ok([...containers.keys()].join('\n'));
      if (args[0] === 'inspect') return ok(JSON.stringify(args.slice(1).map((n) => inspectOf(containers.get(n)!))));
      if (args[0] === 'stats') {
        return ok(
          [...containers.values()]
            .filter((c) => (c.state ?? 'running') === 'running')
            .map((c) => JSON.stringify({ Name: c.name, MemUsage: `${((c.memory ?? 50 * 1024 ** 2) / 1024 ** 2).toFixed(2)}MiB / 30GiB` }))
            .join('\n'),
        );
      }
      if (args[0] === 'exec' && args[2] === 'netstat') {
        if (fake.failNetstat) return { code: 1, stdout: '', stderr: 'container home-proxy is not running' };
        return ok([...fake.listening.map((p) => `tcp 0 0 0.0.0.0:${p} 0.0.0.0:* LISTEN`), ...fake.connected.map((p) => `tcp        0      0 127.0.0.1:54916         127.0.0.1:${p}          ESTABLISHED `)].join('\n'));
      }
      if (args[0] === 'exec' && args[2] === 'caddy') return fake.failReload ? { code: 1, stdout: '', stderr: 'adapting config: bad' } : ok();
      if (args[0] === 'stop') {
        for (const n of args.slice(1)) {
          const c = containers.get(n);
          if (c) Object.assign(c, { state: 'exited', exitCode: 143 });
        }
        return ok();
      }
      if (args[0] === 'compose') {
        if (fake.failCompose) return { code: 1, stdout: '', stderr: 'Error response from daemon: port is already allocated' };
        const files: string[] = [];
        for (let i = 0; i < args.length; i++) if (args[i] === '-f') files.push(args[i + 1]);
        // Like the real one: a missing -f file is an error.
        const missing = files.find((f) => !existsSync(f));
        if (missing) return { code: 1, stdout: '', stderr: `open ${missing}: no such file or directory` };
        const dir = args[args.indexOf('--project-directory') + 1];
        const project = args[args.indexOf('-p') + 1];
        const override = files.find((f) => /override/.test(f));
        const services = args.slice(args.indexOf('--no-build') + 1);
        // Like the real one: a service's container is found by its project and
        // service labels, whichever folder it was last created from, and the
        // recreate records this folder and these files on it.
        for (const c of containers.values()) {
          if (!services.includes(c.service ?? '') || c.project !== project) continue;
          c.workingDir = dir;
          c.configFiles = files;
          const base = originals.get(c.name)!;
          if (override) applyOverride(readFileSync(override, 'utf8'), c, base);
          else {
            c.labels = { ...(base.labels ?? {}) };
            c.ports = base.ports;
          }
          if (fake.restartAfterRecreate === c.name) {
            c.state = 'restarting';
            c.restartCount = (c.restartCount ?? 0) + 3;
            continue;
          }
          c.state = fake.exitAfterRecreate === c.name ? 'exited' : 'running';
          c.exitCode = fake.exitAfterRecreate === c.name ? 1 : 0;
        }
        return ok();
      }
      return { code: 1, stdout: '', stderr: `fake docker does not know: ${args.join(' ')}` };
    },
  };
  return fake;
}

process.setMaxListeners(0);
export function tempStack(): { root: string; dataDir: string; workingDir: string; composeFile: string; caddyfile: string } {
  const root = mkdtempSync(path.join(tmpdir(), 'idler-test-'));
  process.on('exit', () => rmSync(root, { recursive: true, force: true }));
  const workingDir = path.join(root, 'stacks', 'tools');
  mkdirSync(workingDir, { recursive: true });
  const composeFile = path.join(workingDir, 'compose.yaml');
  writeFileSync(composeFile, 'services: {}\n');
  const caddyfile = path.join(root, 'Caddyfile');
  writeFileSync(caddyfile, ['*.{$HOME_DOMAIN} {', '\timport app stirling 8090', '\timport app convertx 3006', '\timport app firefox 3012', '\timport app_upstream_host qbittorrent 8200', '}'].join('\n'));
  const dataDir = path.join(root, 'data');
  return { root, dataDir, workingDir, composeFile, caddyfile };
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
