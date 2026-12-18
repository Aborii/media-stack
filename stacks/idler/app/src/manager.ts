// The page's memory and its hands: what every container is doing, which apps
// sleep, and the jobs that change that. Jobs run one at a time, so two clicks
// can never write the same override or reload the proxy over each other.
//
// Turning sleep on, off or changing an app's idle time is one job in three
// steps, ordered so a port is never wanted by two things at once:
//   1. the proxy drops the old ports it is giving back, and keeps the ones it
//      already had (a reload; nothing drops);
//   2. the stack's override is written and the touched containers are
//      recreated, which moves their ports and sets Sablier's labels;
//   3. the proxy takes the old ports it is now asked to serve.
// If step 2 fails, the old override and proxy files are put back and the
// containers recreated from them, so the stack ends where it started.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseHomeNames, type HomeName } from './caddyfile.ts';
import { listContainers, memoryUse, stopContainers, type Container } from './docker.ts';
import {
  addressesOf,
  caddyFiles,
  DEFAULT_IDLE,
  driftOf,
  lockReason,
  OVERRIDE_MARK,
  overrideNameFor,
  overrideYaml,
  portString,
  validIdle,
  type Address,
  type App,
  type State,
} from './plan.ts';
import { must, type Run } from './run.ts';

export type Job = { id: number; title: string; status: 'running' | 'done' | 'failed'; log: string[]; started: number; finished: number | null };

export type Deps = {
  run: Run;
  dataDir: string;
  homeCaddyfile: string;
  proxyContainer: string;
  sablierUrl: string;
  fetcher?: typeof fetch;
  now?: () => number;
  // How long to wait for a recreated container before calling it failed.
  settleMs?: number;
  sleep?: (ms: number) => Promise<void>;
};

export type Preview = {
  container: string;
  locked: string | null;
  project: string | null;
  candidates: { container: string; memory: number | null; locked: string | null; managedBy: string | null }[];
  addresses: (Address & { selected: boolean })[];
  members: string[];
  idle: string;
};

export type EnableRequest = { container: string; members: string[]; addresses: string[]; idle: string };

export class Manager {
  state: State = { apps: {}, originalPorts: {}, lastMemory: {} };
  containers: Container[] = [];
  memory: Record<string, number> = {};
  homeNames: HomeName[] = [];
  listening = new Set<number>();
  sablierOk: boolean | null = null;
  refreshedAt: number | null = null;
  refreshError: string | null = null;
  skipPorts = new Set<number>();
  jobs: Job[] = [];
  // Containers and apps with a change waiting in the queue. The saved state
  // only changes when a job runs, so without this two quick clicks would
  // both pass the checks and queue the same change twice.
  private busy = new Set<string>();
  private queue: Promise<void> = Promise.resolve();
  private nextJob = 1;
  private readonly deps: Deps;
  private readonly now: () => number;
  private readonly fetcher: typeof fetch;
  private readonly sleepFor: (ms: number) => Promise<void>;

  constructor(deps: Deps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.fetcher = deps.fetcher ?? fetch;
    this.sleepFor = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    mkdirSync(path.join(deps.dataDir, 'caddy'), { recursive: true });
    this.state = this.load();
  }

  private get statePath(): string {
    return path.join(this.deps.dataDir, 'apps.json');
  }

  private load(): State {
    if (!existsSync(this.statePath)) return { apps: {}, originalPorts: {}, lastMemory: {} };
    const raw = JSON.parse(readFileSync(this.statePath, 'utf8')) as Partial<State>;
    return { apps: raw.apps ?? {}, originalPorts: raw.originalPorts ?? {}, lastMemory: raw.lastMemory ?? {} };
  }

  private save(): void {
    writeAtomic(this.statePath, `${JSON.stringify(this.state, null, 2)}\n`);
  }

  byName(): Map<string, Container> {
    return new Map(this.containers.map((c) => [c.name, c]));
  }

  appOf(container: string): App | null {
    return Object.values(this.state.apps).find((a) => a.members.some((m) => m.container === container)) ?? null;
  }

  // ── reading ──────────────────────────────────────────────────────────────

  async refresh(): Promise<void> {
    try {
      this.containers = await listContainers(this.deps.run);
      this.homeNames = existsSync(this.deps.homeCaddyfile) ? parseHomeNames(readFileSync(this.deps.homeCaddyfile, 'utf8')) : [];
      this.memory = await memoryUse(this.deps.run).catch(() => this.memory);
      this.listening = await this.listeningPorts().catch(() => this.listening);
      this.sablierOk = await this.sablierHealthy();
      let changed = false;
      for (const app of Object.values(this.state.apps)) {
        for (const m of app.members) {
          const use = this.memory[m.container];
          const last = this.state.lastMemory[m.container];
          if (use && (!last || Math.abs(use - last) / last > 0.1)) {
            this.state.lastMemory[m.container] = use;
            changed = true;
          }
        }
      }
      if (changed) this.save();
      this.refreshedAt = this.now();
      this.refreshError = null;
      await this.guardPorts();
    } catch (err) {
      this.refreshError = (err as Error).message;
    }
  }

  // Ports in use on the host, as home-proxy (host network) sees them.
  private async listeningPorts(): Promise<Set<number>> {
    const out = await must(this.deps.run, ['exec', this.deps.proxyContainer, 'netstat', '-ltn'], { timeoutMs: 10_000 });
    const ports = new Set<number>();
    for (const line of out.split('\n')) {
      const m = /:(\d+)\s+\S+\s+LISTEN/.exec(line);
      if (m) ports.add(Number(m[1]));
    }
    return ports;
  }

  async sablierHealthy(): Promise<boolean> {
    try {
      const r = await this.fetcher(`${this.deps.sablierUrl}/health`, { signal: AbortSignal.timeout(3_000) });
      return r.ok;
    } catch {
      return false;
    }
  }

  // An old port someone took back (a container recreated without its
  // override) must leave the proxy's files at once: a Caddy that cannot bind
  // a port refuses to start, and with it every home name.
  private async guardPorts(): Promise<void> {
    const byName = this.byName();
    const conflicts = new Set<number>();
    for (const app of Object.values(this.state.apps)) for (const p of driftOf(app, byName).portConflicts) conflicts.add(p);
    if (sameSet(conflicts, this.skipPorts)) return;
    const before = this.skipPorts;
    this.skipPorts = conflicts;
    const title = conflicts.size ? `Proxy: left out port ${[...conflicts].join(', ')}, held by a container again` : 'Proxy: took its ports back';
    this.enqueue(title, async (log) => {
      try {
        await this.writeCaddy(this.apps(), this.skipPorts, log);
      } catch (err) {
        this.skipPorts = before;
        throw err;
      }
    });
  }

  apps(): App[] {
    return Object.values(this.state.apps);
  }

  overridePathFor(configFiles: string[]): string {
    const first = configFiles[0];
    return path.join(path.dirname(first), overrideNameFor(first));
  }

  // A stack whose override was written by someone else cannot be changed here.
  foreignOverride(c: Container): boolean {
    if (c.configFiles.length === 0) return false;
    const file = this.overridePathFor(c.configFiles);
    if (!existsSync(file)) return false;
    return !readFileSync(file, 'utf8').startsWith(OVERRIDE_MARK);
  }

  lockOf(c: Container): string | null {
    const reason = lockReason(c, this.foreignOverride(c));
    if (reason) return reason;
    if (!existsSync(c.configFiles[0])) return `Its compose file (${c.configFiles[0]}) is not visible to this page.`;
    return null;
  }

  private takenPorts(): Set<number> {
    const taken = new Set<number>(this.listening);
    for (const c of this.containers) for (const b of c.bindings) taken.add(b.hostPort);
    for (const app of this.apps()) for (const a of app.addresses) if (a.kind === 'port') taken.add(a.backend);
    return taken;
  }

  preview(name: string): Preview | null {
    const c = this.byName().get(name);
    if (!c) return null;
    const siblings = this.containers.filter((s) => s.project && s.project === c.project && s.workingDir === c.workingDir);
    const taken = this.takenPorts();
    const claimed = new Set(this.apps().flatMap((a) => a.addresses.map((x) => x.key)));
    const own = addressesOf(c, this.homeNames, taken);
    const others = siblings.filter((s) => s.name !== c.name).flatMap((s) => (this.lockOf(s) ? [] : addressesOf(s, this.homeNames, taken)));
    const addresses = [...own, ...others]
      .filter((a) => !claimed.has(a.key))
      // With no address of its own, the app wakes through its own front
      // door's name (firefox through firefox-web's "firefox"); the rest of the
      // stack's addresses are offered, not ticked.
      .map((a) => ({ ...a, selected: own.length ? own.includes(a) : a.kind === 'name' && (a.name === c.name || a.owner.startsWith(`${c.name}-`)) }));
    return {
      container: c.name,
      locked: this.lockOf(c),
      project: c.project,
      candidates: siblings.map((s) => ({
        container: s.name,
        memory: this.memory[s.name] ?? this.state.lastMemory[s.name] ?? null,
        locked: this.lockOf(s),
        managedBy: this.appOf(s.name)?.id ?? null,
      })),
      addresses,
      members: [c.name],
      idle: DEFAULT_IDLE,
    };
  }

  // ── jobs ─────────────────────────────────────────────────────────────────

  enqueue(title: string, work: (log: (line: string) => void) => Promise<void>): Job {
    const job: Job = { id: this.nextJob++, title, status: 'running', log: [], started: this.now(), finished: null };
    this.jobs = [job, ...this.jobs].slice(0, 20);
    const log = (line: string) => job.log.push(line);
    this.queue = this.queue.then(async () => {
      try {
        await work(log);
        job.status = 'done';
      } catch (err) {
        job.status = 'failed';
        log((err as Error).message);
      } finally {
        job.finished = this.now();
      }
    });
    return job;
  }

  idle(): Promise<void> {
    return this.queue;
  }

  // Checks a request against what the page offered; returns a problem or the app.
  planEnable(req: EnableRequest): { problem: string } | { app: App } {
    const p = this.preview(req.container);
    if (!p) return { problem: `No container called ${req.container}.` };
    if (p.locked) return { problem: p.locked };
    if (!validIdle(req.idle)) return { problem: 'Pick an idle time from the list.' };
    const members = [...new Set([req.container, ...req.members])];
    for (const m of members) {
      if (this.busy.has(m)) return { problem: `${m} already has a change waiting.` };
      const cand = p.candidates.find((x) => x.container === m);
      if (!cand) return { problem: `${m} is not in the same stack.` };
      if (cand.locked) return { problem: `${m}: ${cand.locked}` };
      if (cand.managedBy) return { problem: `${m} already sleeps with ${cand.managedBy}.` };
    }
    const addresses: Address[] = [];
    for (const key of req.addresses) {
      const a = p.addresses.find((x) => x.key === key);
      if (!a) return { problem: `${key} is not an address of this stack, or another app uses it.` };
      const { selected: _selected, ...plain } = a;
      addresses.push(plain as Address);
    }
    const byName = this.byName();
    const c = byName.get(req.container)!;
    return {
      app: {
        id: req.container,
        project: c.project!,
        workingDir: c.workingDir!,
        configFiles: c.configFiles,
        members: members.map((m) => {
          const mc = byName.get(m)!;
          return { container: m, service: mc.service!, restartAlways: mc.restart === 'always' };
        }),
        idle: req.idle,
        addresses,
        enabledAt: this.now(),
      },
    };
  }

  enable(req: EnableRequest): { problem: string } | { job: Job } {
    const planned = this.planEnable(req);
    if ('problem' in planned) return planned;
    const app = planned.app;
    // The ports as the stack's own file publishes them, before anything moves.
    const byName = this.byName();
    const orig = (this.state.originalPorts[app.project] ??= {});
    for (const a of app.addresses) {
      if (a.kind !== 'port' || orig[a.ownerService]) continue;
      orig[a.ownerService] = byName.get(a.owner)!.bindings.map(portString);
    }
    const keys = app.members.map((m) => m.container);
    return { job: this.guarded(keys, `Let ${app.id} sleep after ${app.idle} idle`, (log) => this.change(app.project, { ...this.state.apps, [app.id]: app }, log)) };
  }

  // A job that holds its containers until it ends, so no second change to
  // them can be queued meanwhile. The new state is built when the job runs,
  // from the state as the jobs before it left it.
  private guarded(keys: string[], title: string, work: (log: (l: string) => void) => Promise<void>): Job {
    for (const k of keys) this.busy.add(k);
    return this.enqueue(title, async (log) => {
      try {
        await work(log);
      } finally {
        for (const k of keys) this.busy.delete(k);
      }
    });
  }

  private busyApp(id: string): { problem: string } | null {
    const app = this.state.apps[id];
    if (!app) return { problem: `${id} does not sleep.` };
    if (app.members.some((m) => this.busy.has(m.container))) return { problem: `${id} already has a change waiting.` };
    return null;
  }

  disable(id: string): { problem: string } | { job: Job } {
    const busy = this.busyApp(id);
    if (busy) return busy;
    const app = this.state.apps[id];
    return {
      job: this.guarded(app.members.map((m) => m.container), `Keep ${id} always on`, (log) => {
        const after = { ...this.state.apps };
        delete after[id];
        return this.change(app.project, after, log);
      }),
    };
  }

  setIdle(id: string, idle: string): { problem: string } | { job: Job } {
    const busy = this.busyApp(id);
    if (busy) return busy;
    if (!validIdle(idle)) return { problem: 'Pick an idle time from the list.' };
    const app = this.state.apps[id];
    return {
      job: this.guarded(app.members.map((m) => m.container), `${id}: sleep after ${idle} idle`, (log) =>
        this.change(app.project, { ...this.state.apps, [id]: { ...this.state.apps[id], idle } }, log),
      ),
    };
  }

  repair(id: string): { problem: string } | { job: Job } {
    const busy = this.busyApp(id);
    if (busy) return busy;
    const app = this.state.apps[id];
    return { job: this.guarded(app.members.map((m) => m.container), `Repair ${id}`, (log) => this.change(app.project, { ...this.state.apps }, log, true)) };
  }

  wake(id: string, duration?: string): { problem: string } | { job: Job } {
    const app = this.state.apps[id];
    if (!app) return { problem: `${id} does not sleep.` };
    const span = duration ?? app.idle;
    return {
      job: this.enqueue(duration ? `Keep ${id} awake for ${duration}` : `Wake ${id}`, async (log) => {
        const url = `${this.deps.sablierUrl}/api/strategies/poke?group=${encodeURIComponent(id)}&session_duration=${encodeURIComponent(span)}`;
        const r = await this.fetcher(url, { signal: AbortSignal.timeout(15_000) });
        if (!r.ok) throw new Error(`Sablier answered ${r.status}: ${(await r.text()).slice(0, 300)}`);
        log(`Sablier is starting it; it stays up at least ${span}.`);
      }),
    };
  }

  sleepNow(id: string): { problem: string } | { job: Job } {
    const app = this.state.apps[id];
    if (!app) return { problem: `${id} does not sleep.` };
    return {
      job: this.enqueue(`Put ${id} to sleep`, async (log) => {
        await stopContainers(this.deps.run, app.members.map((m) => m.container));
        log('Stopped. The next visit wakes it.');
      }),
    };
  }

  // ── the change itself ────────────────────────────────────────────────────

  private async change(project: string, after: Record<string, App>, log: (l: string) => void, force = false): Promise<void> {
    const beforeApps = this.apps();
    const afterApps = Object.values(after);
    const inProject = (apps: App[]) => apps.filter((a) => a.project === project);
    const projBefore = inProject(beforeApps);
    const projAfter = inProject(afterApps);
    const anyApp = projAfter[0] ?? projBefore[0];
    const overridePath = this.overridePathFor(anyApp.configFiles);
    const oldOverride = existsSync(overridePath) ? readFileSync(overridePath, 'utf8') : null;
    const newOverride = overrideYaml(projAfter, this.state.originalPorts[project] ?? {});

    const portsOf = (apps: App[]) => new Set(apps.flatMap((a) => a.addresses.flatMap((x) => (x.kind === 'port' ? [x.port] : []))));
    const claimed = [...portsOf(afterApps)].filter((p) => !portsOf(beforeApps).has(p));
    const services = new Set<string>();
    for (const a of [...projBefore, ...projAfter]) {
      for (const m of a.members) services.add(m.service);
      for (const x of a.addresses) if (x.kind === 'port') services.add(x.ownerService);
    }
    if (!force && oldOverride === newOverride) services.clear();

    const oldNames = readOr(path.join(this.deps.dataDir, 'caddy', 'names.caddy'));
    const oldSites = readOr(path.join(this.deps.dataDir, 'caddy', 'sites.caddy'));

    // 1. The proxy lets go of what it gives back, and does not yet take what is new.
    await this.writeCaddy(afterApps, new Set([...this.skipPorts, ...claimed]), log);
    try {
      // 2. The stack.
      if (services.size) {
        if (newOverride) writeAtomic(overridePath, newOverride);
        else if (existsSync(overridePath)) rmSync(overridePath);
        log(newOverride ? `Wrote ${overridePath}.` : `Removed ${overridePath}.`);
        await this.recreate(anyApp, [...services], newOverride ? overridePath : null, log);
      }
    } catch (err) {
      log('Putting the stack back as it was.');
      if (oldOverride === null) {
        if (existsSync(overridePath)) rmSync(overridePath);
      } else writeAtomic(overridePath, oldOverride);
      await this.recreate(anyApp, [...services], oldOverride ? overridePath : null, log).catch((e) => log(`Could not put it back: ${(e as Error).message}`));
      writeAtomic(path.join(this.deps.dataDir, 'caddy', 'names.caddy'), oldNames);
      writeAtomic(path.join(this.deps.dataDir, 'caddy', 'sites.caddy'), oldSites);
      await this.reload(log).catch((e) => log(`Proxy reload failed: ${(e as Error).message}`));
      throw err;
    }
    this.state.apps = after;
    if (!projAfter.length) delete this.state.originalPorts[project];
    this.save();
    // 3. The proxy takes the ports it now serves.
    await this.refresh();
    await this.writeCaddy(afterApps, this.skipPorts, log);
    log('Done.');
  }

  private async recreate(app: App, services: string[], override: string | null, log: (l: string) => void): Promise<void> {
    const args = ['compose', '-p', app.project, '--project-directory', app.workingDir];
    for (const f of app.configFiles) args.push('-f', f);
    if (override) args.push('-f', override);
    args.push('up', '-d', '--no-deps', '--no-build', ...services.sort());
    log(`Recreating ${services.join(', ')}…`);
    await must(this.deps.run, args, { cwd: app.workingDir, timeoutMs: 10 * 60_000 });
    // A container that exits straight away is a failed change, not a sleep.
    const deadline = this.now() + (this.deps.settleMs ?? 20_000);
    for (;;) {
      await this.sleepFor(2_000);
      const list = await listContainers(this.deps.run);
      const mine = list.filter((c) => c.project === app.project && services.includes(c.service ?? ''));
      const dead = mine.filter((c) => c.state === 'exited' && c.exitCode !== 0);
      if (dead.length) throw new Error(`${dead.map((c) => c.name).join(', ')} stopped with an error after the change.`);
      if (this.now() >= deadline) break;
    }
    log('Recreated.');
  }

  private async writeCaddy(apps: App[], skip: Set<number>, log: (l: string) => void): Promise<void> {
    const files = caddyFiles(apps, skip);
    const dir = path.join(this.deps.dataDir, 'caddy');
    const namesPath = path.join(dir, 'names.caddy');
    const sitesPath = path.join(dir, 'sites.caddy');
    const oldNames = readOr(namesPath);
    const oldSites = readOr(sitesPath);
    if (oldNames === files.names && oldSites === files.sites) return;
    writeAtomic(namesPath, files.names);
    writeAtomic(sitesPath, files.sites);
    try {
      await this.reload(log);
    } catch (err) {
      writeAtomic(namesPath, oldNames);
      writeAtomic(sitesPath, oldSites);
      throw err;
    }
  }

  private async reload(log: (l: string) => void): Promise<void> {
    await must(
      this.deps.run,
      ['exec', this.deps.proxyContainer, 'caddy', 'reload', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile', '--address', 'unix//admin/caddy.sock'],
      { timeoutMs: 60_000 },
    );
    log('Proxy reloaded.');
  }

  // Writes the proxy files from the saved apps, for a fresh start.
  ensureCaddyFiles(): void {
    const files = caddyFiles(this.apps(), this.skipPorts);
    const dir = path.join(this.deps.dataDir, 'caddy');
    writeAtomic(path.join(dir, 'names.caddy'), files.names);
    writeAtomic(path.join(dir, 'sites.caddy'), files.sites);
  }

  // What the page shows for one container.
  statusOf(name: string): { code: number; text: string } {
    const c = this.byName().get(name);
    if (!c) return { code: 404, text: 'no such container' };
    const app = this.appOf(name);
    if (c.state === 'running') {
      if (c.health === 'unhealthy') return { code: 503, text: 'unhealthy' };
      return { code: 200, text: c.health === 'starting' ? 'starting' : 'awake' };
    }
    // Stopped by Sablier (SIGTERM, 143) or exited cleanly: asleep on purpose.
    if (app && c.state === 'exited' && [0, 137, 143].includes(c.exitCode)) return { code: 200, text: 'asleep' };
    return { code: 503, text: `${c.state} (exit ${c.exitCode})` };
  }
}

function sameSet(a: Set<number>, b: Set<number>): boolean {
  return a.size === b.size && [...a].every((x) => b.has(x));
}

function readOr(file: string): string {
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

export function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

