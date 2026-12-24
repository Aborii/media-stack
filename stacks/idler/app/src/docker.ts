// What the page knows about each container, read with `docker inspect` and
// `docker stats`, and the two things it does to a running one: start and stop.
import { must, type Run } from './run.ts';

export type Binding = { hostIp: string; hostPort: number; target: number; proto: string };

export type Container = {
  name: string;
  state: string; // running, exited, created, restarting, paused, dead
  exitCode: number;
  health: string | null; // healthy, unhealthy, starting, or null without a healthcheck
  image: string;
  project: string | null;
  service: string | null;
  workingDir: string | null;
  configFiles: string[];
  networkMode: string;
  restart: string;
  labels: Record<string, string>;
  bindings: Binding[];
  startedAt: number | null;
  finishedAt: number | null;
  restartCount: number;
  dependsOn: string[]; // services, from compose's depends_on
};

type Inspect = {
  Name: string;
  RestartCount?: number;
  Config: { Image: string; Labels: Record<string, string> | null };
  State: { Status: string; ExitCode: number; Health?: { Status: string }; StartedAt: string; FinishedAt: string };
  HostConfig: {
    NetworkMode: string;
    RestartPolicy: { Name: string };
    PortBindings: Record<string, { HostIp: string; HostPort: string }[] | null> | null;
  };
};

function time(s: string): number | null {
  const t = Date.parse(s);
  return Number.isFinite(t) && t > 0 ? t : null;
}

export function parseInspect(raw: Inspect): Container {
  const labels = raw.Config.Labels ?? {};
  const bindings: Binding[] = [];
  for (const [key, list] of Object.entries(raw.HostConfig.PortBindings ?? {})) {
    const [target, proto = 'tcp'] = key.split('/');
    for (const b of list ?? []) {
      const hostPort = Number(b.HostPort);
      if (Number.isInteger(hostPort) && hostPort > 0) bindings.push({ hostIp: b.HostIp ?? '', hostPort, target: Number(target), proto });
    }
  }
  const files = labels['com.docker.compose.project.config_files'];
  return {
    name: raw.Name.replace(/^\//, ''),
    state: raw.State.Status,
    exitCode: raw.State.ExitCode,
    health: raw.State.Health?.Status ?? null,
    image: raw.Config.Image,
    project: labels['com.docker.compose.project'] ?? null,
    service: labels['com.docker.compose.service'] ?? null,
    workingDir: labels['com.docker.compose.project.working_dir'] ?? null,
    configFiles: files ? files.split(',').filter(Boolean) : [],
    networkMode: raw.HostConfig.NetworkMode,
    restart: raw.HostConfig.RestartPolicy.Name,
    labels,
    bindings,
    startedAt: time(raw.State.StartedAt),
    finishedAt: time(raw.State.FinishedAt),
    restartCount: raw.RestartCount ?? 0,
    // "db:service_healthy:false,cache:service_started:false"
    dependsOn: (labels['com.docker.compose.depends_on'] ?? '').split(',').map((d) => d.split(':')[0]).filter(Boolean),
  };
}

export async function listContainers(run: Run): Promise<Container[]> {
  const ids = (await must(run, ['ps', '-aq', '--no-trunc'])).split('\n').filter(Boolean);
  if (ids.length === 0) return [];
  const out = await must(run, ['inspect', ...ids]);
  return (JSON.parse(out) as Inspect[]).map(parseInspect).sort((a, b) => a.name.localeCompare(b.name));
}

// A few containers as they are this moment, without reading all the others.
export async function readContainers(run: Run, names: string[]): Promise<Container[]> {
  return (JSON.parse(await must(run, ['inspect', ...names])) as Inspect[]).map(parseInspect);
}

const UNITS: Record<string, number> = { B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, kB: 1000, MB: 1000 ** 2, GB: 1000 ** 3 };

export function parseSize(text: string): number | null {
  const m = /^([\d.]+)\s*([A-Za-z]+)$/.exec(text.trim());
  if (!m) return null;
  const unit = UNITS[m[2]];
  return unit ? Math.round(Number(m[1]) * unit) : null;
}

// Memory in use per running container, in bytes.
export async function memoryUse(run: Run): Promise<Record<string, number>> {
  const out = await must(run, ['stats', '--no-stream', '--format', '{{json .}}'], { timeoutMs: 30_000 });
  const use: Record<string, number> = {};
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as { Name: string; MemUsage: string };
    const bytes = parseSize(row.MemUsage.split('/')[0]);
    if (bytes !== null) use[row.Name] = bytes;
  }
  return use;
}

export async function stopContainers(run: Run, names: string[]): Promise<void> {
  if (names.length) await must(run, ['stop', ...names], { timeoutMs: 120_000 });
}
