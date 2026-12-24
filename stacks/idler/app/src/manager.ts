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
import { EDITORS } from './editors.ts';
import { groupContainers } from './groups.ts';
import { listContainers, memoryUse, readContainers, stopContainers, type Container } from './docker.ts';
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
  withoutOverride,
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
  homeDomain: string;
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
  candidates: { container: string; memory: number | null; locked: string | null; managedBy: string | null; group: boolean }[];
  addresses: (Address & { selected: boolean })[];
  members: string[];
  idle: string;
  editor: boolean; // documents are edited in it (editors.ts)
};

// A stack is its folder, with the compose project and files it was started from.
type Stack = { project: string; workingDir: string; configFiles: string[] };

export type AppGroup = { id: string; members: string[]; app: string | null; missing: string[]; locked: string | null };

export type EnableRequest = { container: string; members: string[]; addresses: string[]; idle: string };

const RETRY_REFUSED_MS = 5 * 60_000;
// How often an editor in use has its idle timer restarted, and how often the
// page that waits for one may ask Sablier to wake it.
const KEEP_AWAKE_MS = 60_000;
const WAKE_AGAIN_MS = 10_000;
// An editor saves a document only once it is closed, a few seconds after.
const SAVING_MS = 2 * 60_000;

// What an editor answered when it last started (editors.ts).
type Copies = { startedAt: number | null; items: Record<string, { type: string; body: string }> };

export class Manager {
  state: State = { apps: {}, originalPorts: {}, lastMemory: {} };
  containers: Container[] = [];
  memory: Record<string, number> = {};
  homeNames: HomeName[] = [];
  listening = new Set<number>();
  // Ports on this machine something is connected to right now.
  connected = new Set<number>();
  sablierOk: boolean | null = null;
  refreshedAt: number | null = null;
  refreshError: string | null = null;
  skipPorts = new Set<number>();
  jobs: Job[] = [];
  // Containers and apps with a change waiting in the queue. The saved state
  // only changes when a job runs, so without this two quick clicks would
  // both pass the checks and queue the same change twice.
  private busy = new Set<string>();
  // Jobs queued or running. The proxy files are checked against the saved
  // apps only when there are none, since a change writes them on purpose
  // half way through.
  private pending = 0;
  // Proxy files a check last failed to load, and when, so a config the proxy
  // refuses is tried again every few minutes rather than on every refresh.
  private refusedCaddy: { files: string; at: number; job: Job } | null = null;
  // When each editor was last kept awake or woken.
  private poked: Record<string, number> = {};
  // When each editor was last seen in use.
  private seenOpen: Record<string, number> = {};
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
    const caddyDir = path.join(deps.dataDir, 'caddy');
    mkdirSync(caddyDir, { recursive: true });
    this.state = this.load();
    // home-proxy imports these; missing files only cost a warning there, but a
    // restart of the proxy should find the apps that already sleep.
    if (!existsSync(path.join(caddyDir, 'names.caddy')) || !existsSync(path.join(caddyDir, 'sites.caddy'))) this.ensureCaddyFiles();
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

  // Every app with its helpers, asleep-able or not. `missing` are helpers an
  // app set to sleep does not have yet: it was set before they were known, or
  // the stack gained one since.
  groups(): AppGroup[] {
    const byName = this.byName();
    return groupContainers(this.containers, this.apps()).map((g) => {
      const has = new Set(g.app?.members.map((m) => m.container));
      const blocked = g.members.map((n) => ({ n, why: this.lockOf(byName.get(n)!) })).find((x) => x.why);
      return {
        id: g.id,
        members: g.members,
        app: g.app?.id ?? null,
        missing: g.app ? g.members.filter((n) => !has.has(n) && !this.lockOf(byName.get(n)!)) : [],
        locked: blocked ? (blocked.n !== g.members[0] ? `Its container ${blocked.n} cannot sleep. ${blocked.why}` : blocked.why) : null,
      };
    });
  }

  groupOf(container: string): AppGroup | null {
    return this.groups().find((g) => g.members.includes(container)) ?? null;
  }

  // ── reading ──────────────────────────────────────────────────────────────

  async refresh(): Promise<void> {
    try {
      this.containers = await listContainers(this.deps.run);
      this.homeNames = existsSync(this.deps.homeCaddyfile) ? parseHomeNames(readFileSync(this.deps.homeCaddyfile, 'utf8')) : [];
      this.memory = await memoryUse(this.deps.run).catch(() => this.memory);
      await this.readPorts().catch(() => {});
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
      await this.tendEditors();
    } catch (err) {
      this.refreshError = (err as Error).message;
    }
  }

  // Ports in use on the host, as home-proxy (host network) sees them, and
  // the local ones it or anything else there is connected to. Both stay as
  // they were when the reading fails, so an editor in use still counts as in
  // use.
  private async readPorts(): Promise<void> {
    const out = await must(this.deps.run, ['exec', this.deps.proxyContainer, 'netstat', '-tan'], { timeoutMs: 10_000 });
    const listening = new Set<number>();
    const connected = new Set<number>();
    for (const line of out.split('\n')) {
      const l = /:(\d+)\s+\S+\s+LISTEN/.exec(line);
      if (l) listening.add(Number(l[1]));
      const c = /\s\S*127\.0\.0\.1:(\d+)\s+ESTABLISHED/.exec(line);
      if (c) connected.add(Number(c[1]));
    }
    this.listening = listening;
    this.connected = connected;
  }

  // ── editors (editors.ts) ─────────────────────────────────────────────────

  // Whether a document may be open in it: home-proxy holds a connection to it.
  inUse(app: App): boolean {
    if (!EDITORS[app.id]) return false;
    const backend = new Map(app.addresses.flatMap((a) => (a.kind === 'port' ? [[a.port, a.backend] as const] : [])));
    const open = app.addresses.some((a) => this.connected.has(backend.get(a.port) ?? a.port));
    if (open) this.seenOpen[app.id] = this.now();
    return open;
  }

  // Stopping or recreating an editor with a document open loses the edits, so
  // this looks again first, and an answer it cannot get counts as open. So
  // does one closed a moment ago, which may still be saving.
  private async refuseWhileOpen(apps: App[]): Promise<void> {
    if (!apps.some((a) => EDITORS[a.id])) return;
    await this.readPorts();
    const open = apps.find((a) => this.inUse(a) || this.now() - (this.seenOpen[a.id] ?? -Infinity) < SAVING_MS);
    if (open) throw new Error(`A document may be open in ${open.id}, and stopping it now would lose the edits. Close it, wait two minutes and try again.`);
  }

  private async tendEditors(): Promise<void> {
    for (const app of this.apps()) {
      const c = EDITORS[app.id] && this.byName().get(app.id);
      if (!c || c.state !== 'running') continue;
      // A failure to do either is tried again on the next refresh.
      if (this.inUse(app) && this.now() - (this.poked[app.id] ?? 0) >= KEEP_AWAKE_MS) await this.poke(app.id, app.idle).catch(() => {});
      if ((c.health === null || c.health === 'healthy') && this.copies(app.id)?.startedAt !== c.startedAt) await this.takeCopies(app, c).catch(() => {});
    }
  }

  private async poke(id: string, span: string): Promise<void> {
    const url = `${this.deps.sablierUrl}/api/strategies/poke?group=${encodeURIComponent(id)}&session_duration=${encodeURIComponent(span)}`;
    const r = await this.fetcher(url, { signal: AbortSignal.timeout(15_000) });
    if (!r.ok) throw new Error(`Sablier answered ${r.status}: ${(await r.text()).slice(0, 300)}`);
    this.poked[id] = this.now();
  }

  private copiesPath(id: string): string {
    return path.join(this.deps.dataDir, 'copies', `${id}.json`);
  }

  private copies(id: string): Copies | null {
    // A damaged file counts as none, so the next refresh takes a new copy.
    try {
      return JSON.parse(readOr(this.copiesPath(id))) as Copies;
    } catch {
      return null;
    }
  }

  // All or nothing: a copy that cannot be read whole leaves the last one.
  private async takeCopies(app: App, c: Container): Promise<void> {
    const address = app.addresses.find((a) => a.kind === 'name');
    const target = address && c.bindings.find((b) => b.hostPort === address.port)?.target;
    if (!address || address.kind !== 'name' || !target) throw new Error(`${app.id} has no home name to be opened at.`);
    const items: Copies['items'] = {};
    for (const p of EDITORS[app.id].copies) {
      const r = await this.fetcher(`http://${c.name}:${target}${p}`, {
        // It writes the address it was asked at into its answers.
        headers: { 'x-forwarded-host': `${address.name}.${this.deps.homeDomain}`, 'x-forwarded-proto': 'https' },
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
      const moved = r.headers.get('location');
      const last = moved ? await this.fetcher(`http://${c.name}:${target}${new URL(moved, 'http://x').pathname}`, { signal: AbortSignal.timeout(10_000) }) : r;
      const body = Buffer.from(await last.arrayBuffer());
      if (last.status !== 200 || body.length === 0) throw new Error(`${app.id} answered ${last.status} for ${p}.`);
      items[p] = { type: last.headers.get('content-type') ?? 'application/octet-stream', body: body.toString('base64') };
    }
    mkdirSync(path.dirname(this.copiesPath(app.id)), { recursive: true });
    writeAtomic(this.copiesPath(app.id), JSON.stringify({ startedAt: c.startedAt, items } satisfies Copies));
  }

  // This and readyEditor also answer for an editor that is not saved as an
  // app: while it is being set to sleep, the proxy asks before it is.
  copyOf(id: string, p: string): { type: string; body: Buffer } | null {
    const item = EDITORS[id] ? this.copies(id)?.items[p] : undefined;
    return item ? { type: item.type, body: Buffer.from(item.body, 'base64') } : null;
  }

  // Asked when a document is being opened, and by the page that waits for the
  // editor. It wakes the editor, and restarts its idle timer if it is up, so
  // it cannot fall asleep between this answer and the document.
  async readyEditor(id: string): Promise<{ code: number; text: string }> {
    if (!EDITORS[id]) return { code: 404, text: `${id} is not a document editor.` };
    const app = this.state.apps[id];
    let problem = '';
    if (app && this.now() - (this.poked[id] ?? 0) >= WAKE_AGAIN_MS) await this.poke(id, app.idle).catch((err) => (problem = (err as Error).message));
    // Missing for a moment while it is recreated: the page asks again.
    const [c] = await readContainers(this.deps.run, [id]).catch(() => []);
    if (c?.state === 'running' && c.health !== 'starting') return { code: 200, text: 'ready' };
    return { code: 503, text: problem ? `It cannot be woken: ${problem}` : 'It is starting.' };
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
    if (sameSet(conflicts, this.skipPorts)) return this.syncCaddy();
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

  // The proxy files on disk must match the saved apps. They do not after a
  // change whose last reload failed, or one cut short by a restart of this
  // page; left alone, the app's name and old port point nowhere.
  private syncCaddy(): void {
    if (this.pending) return;
    const files = caddyFiles(this.apps(), this.skipPorts);
    const want = `${files.names}\0${files.sites}`;
    const dir = path.join(this.deps.dataDir, 'caddy');
    const have = `${readOr(path.join(dir, 'names.caddy'))}\0${readOr(path.join(dir, 'sites.caddy'))}`;
    if (have === want) return;
    const again = this.refusedCaddy && this.refusedCaddy.files === want ? this.refusedCaddy : null;
    if (again && this.now() - again.at < RETRY_REFUSED_MS) return;
    const work = async (log: (l: string) => void) => {
      if (again) log(`Tried again at ${new Date(this.now()).toISOString().slice(11, 16)} UTC.`);
      try {
        await this.writeCaddy(this.apps(), this.skipPorts, log);
        this.refusedCaddy = null;
      } catch (err) {
        this.refusedCaddy = { files: want, at: this.now(), job: again?.job ?? job };
        throw err;
      }
    };
    // A refusal that keeps happening stays one job, retried, not a new
    // failed job every few minutes.
    // Back at the front if twenty newer jobs pushed it off the list.
    if (again && !this.jobs.includes(again.job)) this.jobs = [again.job, ...this.jobs].slice(0, 20);
    const job = again ? this.run(again.job, work) : this.enqueue('Proxy: brought back in line with the saved apps', work);
  }

  apps(): App[] {
    return Object.values(this.state.apps);
  }

  // What is wrong with an app as it runs now; the page offers Repair for it.
  // The override is only compared with no job queued or running, since a
  // change writes it before it saves the apps; and not when the stack's folder
  // is gone, where a Repair cannot write it.
  problemsOf(app: App): string[] {
    // Mid-change the containers are already recreated and the apps not yet
    // saved, so everything looks wrong for those seconds; say nothing then.
    if (this.pending) return [];
    const problems = driftOf(app, this.byName()).problems;
    // A deleted folder is said apart (folderGone): a Repair cannot fix it.
    if (this.folderGone(app)) return problems;
    const file = this.overridePathFor(app.configFiles);
    const inStack = this.apps().filter((a) => a.workingDir === app.workingDir && a.project === app.project);
    const want = overrideYaml(inStack, this.state.originalPorts[app.workingDir] ?? {});
    const have = existsSync(file) ? readFileSync(file, 'utf8') : null;
    if (have !== want) problems.push(`${file} is not what this page last wrote (a change cut short?).`);
    return problems;
  }

  // An app whose stack folder was deleted (a worktree it was last started
  // from) cannot have its override written; say so instead of failing a job.
  folderGone(app: App): string | null {
    const file = withoutOverride(app.configFiles)[0];
    if (existsSync(file)) return null;
    return `${file} is gone, so its sleep settings cannot be changed here. Recreate it from the folder its stack lives in now, then turn sleep off and on again.`;
  }

  overridePathFor(configFiles: string[]): string {
    const first = withoutOverride(configFiles)[0];
    return path.join(path.dirname(first), overrideNameFor(first));
  }

  // A stack whose override was written by someone else cannot be changed here.
  foreignOverride(c: Container): boolean {
    if (withoutOverride(c.configFiles).length === 0) return false;
    const file = this.overridePathFor(c.configFiles);
    if (!existsSync(file)) return false;
    return !readFileSync(file, 'utf8').startsWith(OVERRIDE_MARK);
  }

  lockOf(c: Container): string | null {
    const reason = lockReason(c, this.foreignOverride(c));
    if (reason) return reason;
    const file = withoutOverride(c.configFiles)[0];
    if (!existsSync(file)) return `Its compose file (${file}) is not visible to this page.`;
    return null;
  }

  private takenPorts(): Set<number> {
    const taken = new Set<number>(this.listening);
    for (const c of this.containers) for (const b of c.bindings) taken.add(b.hostPort);
    for (const app of this.apps()) for (const a of app.addresses) if (a.kind === 'port') taken.add(a.backend);
    return taken;
  }

  preview(name: string): Preview | null {
    const group = this.groupOf(name);
    const c = group && this.byName().get(group.members[0]);
    if (!group || !c) return null;
    const mine = new Set(group.members);
    const siblings = this.containers.filter((s) => s.project && s.project === c.project && s.workingDir === c.workingDir);
    const taken = this.takenPorts();
    const claimed = new Set(this.apps().flatMap((a) => a.addresses.map((x) => x.key)));
    for (const k of this.busy) if (k.startsWith('addr:')) claimed.add(k.slice(5));
    const own = siblings.filter((s) => mine.has(s.name)).flatMap((s) => addressesOf(s, this.homeNames, taken));
    const others = siblings.filter((s) => !mine.has(s.name)).flatMap((s) => (this.lockOf(s) ? [] : addressesOf(s, this.homeNames, taken)));
    const addresses = [...own, ...others]
      .filter((a) => !claimed.has(a.key))
      // The app's own addresses, whichever of its containers serves them
      // (firefox through firefox-web); the rest of the stack's are offered,
      // not ticked.
      .map((a) => ({ ...a, selected: own.includes(a) }));
    return {
      container: c.name,
      locked: group.locked,
      project: c.project,
      candidates: siblings.map((s) => ({
        container: s.name,
        memory: this.memory[s.name] ?? this.state.lastMemory[s.name] ?? null,
        locked: this.lockOf(s),
        managedBy: this.appOf(s.name)?.id ?? null,
        group: mine.has(s.name),
      })),
      addresses,
      members: group.members,
      idle: DEFAULT_IDLE,
      editor: c.name in EDITORS,
    };
  }

  // ── jobs ─────────────────────────────────────────────────────────────────

  enqueue(title: string, work: (log: (line: string) => void) => Promise<void>): Job {
    const job: Job = { id: this.nextJob++, title, status: 'running', log: [], started: this.now(), finished: null };
    this.jobs = [job, ...this.jobs].slice(0, 20);
    return this.run(job, work);
  }

  // Queues work on an existing job, a new one or one being retried.
  private run(job: Job, work: (log: (line: string) => void) => Promise<void>): Job {
    const log = (line: string) => job.log.push(line);
    this.pending++;
    this.queue = this.queue.then(async () => {
      job.status = 'running';
      job.finished = null;
      try {
        await work(log);
        job.status = 'done';
      } catch (err) {
        job.status = 'failed';
        log((err as Error).message);
      } finally {
        job.finished = this.now();
        this.pending--;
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
    // The whole app, however few of its containers were named.
    const members = [...new Set([...p.members, ...req.members])];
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
    const c = byName.get(p.container)!;
    return {
      app: {
        id: p.container,
        project: c.project!,
        workingDir: c.workingDir!,
        configFiles: withoutOverride(c.configFiles),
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
    // Its addresses are held too, so a second app queued meanwhile cannot
    // claim the same name or port.
    const keys = [...app.members.map((m) => m.container), ...app.addresses.map((a) => `addr:${a.key}`)];
    return {
      job: this.guarded(keys, `Let ${app.id} sleep after ${app.idle} idle`, async (log) => {
        // Without the copies, the other app loses its editor the first time
        // this one sleeps.
        if (EDITORS[app.id]) {
          await this.takeCopies(app, this.byName().get(app.id)!);
          log('Copied its list of file types.');
        }
        await this.change(app, { ...this.state.apps, [app.id]: app }, log);
      }),
    };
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
        return this.change(app, after, log);
      }),
    };
  }

  setIdle(id: string, idle: string): { problem: string } | { job: Job } {
    const busy = this.busyApp(id);
    if (busy) return busy;
    if (!validIdle(idle)) return { problem: 'Pick an idle time from the list.' };
    const app = this.state.apps[id];
    const gone = this.folderGone(app);
    if (gone) return { problem: gone };
    return {
      job: this.guarded(app.members.map((m) => m.container), `${id}: sleep after ${idle} idle`, (log) =>
        this.change(app, { ...this.state.apps, [id]: { ...this.state.apps[id], idle } }, log),
      ),
    };
  }

  // Gives an app the helpers it was set to sleep without.
  include(id: string): { problem: string } | { job: Job } {
    const busy = this.busyApp(id);
    if (busy) return busy;
    const app = this.state.apps[id];
    const gone = this.folderGone(app);
    if (gone) return { problem: gone };
    const missing = this.groups().find((g) => g.app === id)?.missing ?? [];
    if (missing.length === 0) return { problem: `${id} already sleeps with all its containers.` };
    const byName = this.byName();
    for (const n of missing) {
      if (this.busy.has(n)) return { problem: `${n} already has a change waiting.` };
      const locked = this.lockOf(byName.get(n)!);
      if (locked) return { problem: `${n}: ${locked}` };
    }
    const added = missing.map((n) => ({ container: n, service: byName.get(n)!.service!, restartAlways: byName.get(n)!.restart === 'always' }));
    return {
      job: this.guarded([...app.members.map((m) => m.container), ...missing], `${missing.join(', ')}: sleep with ${id}`, (log) => {
        const now = this.state.apps[id];
        return this.change(app, { ...this.state.apps, [id]: { ...now, members: [...now.members, ...added] } }, log);
      }),
    };
  }

  // Only the proxy's files change, so nothing is recreated.
  setPageOnly(id: string, pageOnly: boolean): { problem: string } | { job: Job } {
    const busy = this.busyApp(id);
    if (busy) return busy;
    if (EDITORS[id]) return { problem: `Opening a document is what wakes ${id}.` };
    const app = this.state.apps[id];
    return {
      job: this.guarded(app.members.map((m) => m.container), pageOnly ? `${id}: only page visits wake it` : `${id}: any request wakes it`, async (log) => {
        const after = { ...this.state.apps, [id]: { ...this.state.apps[id], pageOnly } };
        await this.writeCaddy(Object.values(after), this.skipPorts, log);
        this.state.apps = after;
        this.save();
      }),
    };
  }

  repair(id: string): { problem: string } | { job: Job } {
    const busy = this.busyApp(id);
    if (busy) return busy;
    const app = this.state.apps[id];
    const gone = this.folderGone(app);
    if (gone) return { problem: gone };
    return { job: this.guarded(app.members.map((m) => m.container), `Repair ${id}`, (log) => this.change(app, { ...this.state.apps }, log, [], reclaimOf(app))) };
  }

  // Containers with Sablier's labels from this page's override that no saved
  // app owns: the page stopped between writing the override and saving (a
  // restart mid-change), or the state file was lost. Sablier still puts them
  // to sleep, but nothing wakes them.
  orphans(): { container: string; service: string; workingDir: string; project: string; configFiles: string[] }[] {
    const out: { container: string; service: string; workingDir: string; project: string; configFiles: string[] }[] = [];
    if (this.pending) return out;
    for (const c of this.containers) {
      if (!c.labels['sablier.group'] || this.appOf(c.name) || !c.service || !c.workingDir || !c.project) continue;
      const base = withoutOverride(c.configFiles);
      if (base.length === 0) continue;
      const file = this.overridePathFor(base);
      if (existsSync(file) && readFileSync(file, 'utf8').startsWith(OVERRIDE_MARK)) {
        out.push({ container: c.name, service: c.service, workingDir: c.workingDir, project: c.project, configFiles: base });
      }
    }
    return out;
  }

  // Rewrites an orphan's stack from the saved apps, which drops its labels.
  // An open document in an editor cannot be seen here: without its proxy
  // lines, OpenCloud's own reading is always connected to it. So the owner has
  // to say that none is.
  repairStack(container: string, closed = false): { problem: string } | { job: Job } {
    const o = this.orphans().find((x) => x.container === container);
    if (!o) return { problem: `${container} needs no repair.` };
    if (EDITORS[container] && !closed) return { problem: `Close any document open in ${container} first: a repair restarts it, which loses unsaved edits.` };
    if (this.busy.has(container)) return { problem: `${container} already has a change waiting.` };
    const stack = { project: o.project, workingDir: o.workingDir, configFiles: o.configFiles };
    const services = this.orphans().filter((x) => x.workingDir === o.workingDir).map((x) => x.service);
    return { job: this.guarded([container], `Repair ${container}`, (log) => this.change(stack, { ...this.state.apps }, log, services)) };
  }

  // Wake and sleep wait for a queued change to the app, and check it still
  // sleeps when their turn comes: a stop after "Keep always on" would leave
  // it stopped with nothing to wake it.
  wake(id: string, duration?: string): { problem: string } | { job: Job } {
    const busy = this.busyApp(id);
    if (busy) return busy;
    const span = duration ?? this.state.apps[id].idle;
    return {
      job: this.enqueue(duration ? `Keep ${id} awake for ${duration}` : `Wake ${id}`, async (log) => {
        if (!this.state.apps[id]) throw new Error(`${id} no longer sleeps, so it was left as it is.`);
        await this.poke(id, span);
        log(`Sablier is starting it; it stays up at least ${span}.`);
      }),
    };
  }

  sleepNow(id: string): { problem: string } | { job: Job } {
    const busy = this.busyApp(id);
    if (busy) return busy;
    return {
      job: this.enqueue(`Put ${id} to sleep`, async (log) => {
        const app = this.state.apps[id];
        if (!app) throw new Error(`${id} no longer sleeps, so it was left running.`);
        await this.refuseWhileOpen([app]);
        await stopContainers(this.deps.run, app.members.map((m) => m.container));
        log('Stopped. The next visit wakes it.');
      }),
    };
  }

  // ── the change itself ────────────────────────────────────────────────────

  // One stack is one folder: two checkouts of a stack share its compose
  // project name, and must never share an override or a recreate.
  // `force` lists services to recreate even when the override text is
  // unchanged (a repair); an empty list means every service of the stack's apps.
  // `reclaim` names the containers a Repair may bring back from another folder.
  private async change(stack: Stack, after: Record<string, App>, log: (l: string) => void, force?: string[], reclaim: string[] = []): Promise<void> {
    const beforeApps = this.apps();
    const afterApps = Object.values(after);
    const inStack = (apps: App[]) => apps.filter((a) => a.workingDir === stack.workingDir && a.project === stack.project);
    const stackBefore = inStack(beforeApps);
    const stackAfter = inStack(afterApps);
    const overridePath = this.overridePathFor(stack.configFiles);
    const oldOverride = existsSync(overridePath) ? readFileSync(overridePath, 'utf8') : null;

    // The ports as the stack's own file publishes them, read now (not at the
    // click) from containers the jobs before this one already settled.
    const byName = this.byName();
    const orig = { ...(this.state.originalPorts[stack.workingDir] ?? {}) };
    for (const a of stackAfter.flatMap((x) => x.addresses)) {
      if (a.kind !== 'port' || orig[a.ownerService]) continue;
      const owner = byName.get(a.owner);
      if (owner) orig[a.ownerService] = owner.bindings.map(portString);
    }
    const newOverride = overrideYaml(stackAfter, orig);

    const portsOf = (apps: App[]) => new Set(apps.flatMap((a) => a.addresses.flatMap((x) => (x.kind === 'port' ? [x.port] : []))));
    const claimed = [...portsOf(afterApps)].filter((p) => !portsOf(beforeApps).has(p));
    const wanted = new Set<string>(force ?? []);
    for (const a of [...stackBefore, ...stackAfter]) {
      for (const m of a.members) wanted.add(m.service);
      for (const x of a.addresses) if (x.kind === 'port') wanted.add(x.ownerService);
    }
    if (force === undefined && oldOverride === newOverride) wanted.clear();
    // Only containers that exist: a stack taken down stays down. The ones a
    // Repair reclaims (its app's members and port owners) count from another
    // folder too: compose finds a service's container by project and service,
    // so running it from this folder brings it back here. Any other container
    // in another folder, such as one under test in a worktree, is left alone.
    const ours = new Set(reclaim);
    const present = new Set(
      this.containers.filter((c) => c.project === stack.project && (c.workingDir === stack.workingDir || ours.has(c.name))).map((c) => c.service),
    );
    const services = [...wanted].filter((s) => present.has(s));
    const elsewhere = this.containers.filter((c) => c.project === stack.project && c.service && wanted.has(c.service) && !present.has(c.service));

    // Only the ones that slept already: until then OpenCloud's own reading
    // keeps a connection to the editor at all times.
    if (wanted.size) await this.refuseWhileOpen(stackBefore.filter((a) => a.members.some((m) => services.includes(m.service))));

    const oldNames = readOr(path.join(this.deps.dataDir, 'caddy', 'names.caddy'));
    const oldSites = readOr(path.join(this.deps.dataDir, 'caddy', 'sites.caddy'));

    // 1. The proxy lets go of what it gives back, and does not yet take what is new.
    await this.writeCaddy(afterApps, new Set([...this.skipPorts, ...claimed]), log);
    try {
      // 2. The stack.
      if (wanted.size) {
        if (newOverride) writeAtomic(overridePath, newOverride);
        else if (existsSync(overridePath)) rmSync(overridePath);
        log(newOverride ? `Wrote ${overridePath}.` : `Removed ${overridePath}.`);
        const repairable = new Set(stackAfter.flatMap(reclaimOf));
        for (const c of elsewhere) log(`Left ${c.name} alone: it was last started from ${c.workingDir}.${repairable.has(c.name) ? ' Repair brings it back here.' : ''}`);
        if (services.length) await this.recreate(stack, services, newOverride ? overridePath : null, log);
        else if (!elsewhere.length) log('None of its containers exist, so none were started.');
      }
    } catch (err) {
      log('Putting the stack back as it was.');
      if (oldOverride === null) {
        if (existsSync(overridePath)) rmSync(overridePath);
      } else writeAtomic(overridePath, oldOverride);
      await this.recreate(stack, services, oldOverride ? overridePath : null, log, false).catch((e) => log(`Could not put it back: ${(e as Error).message}`));
      writeAtomic(path.join(this.deps.dataDir, 'caddy', 'names.caddy'), oldNames);
      writeAtomic(path.join(this.deps.dataDir, 'caddy', 'sites.caddy'), oldSites);
      await this.reload(log).catch((e) => log(`Proxy reload failed: ${(e as Error).message}`));
      throw err;
    }
    this.state.apps = after;
    if (stackAfter.length) this.state.originalPorts[stack.workingDir] = orig;
    else delete this.state.originalPorts[stack.workingDir];
    this.save();
    // 3. The proxy takes the ports it now serves.
    await this.refresh();
    await this.writeCaddy(afterApps, this.skipPorts, log);
    log('Done.');
  }

  private async recreate(stack: Stack, services: string[], override: string | null, log: (l: string) => void, settle = true): Promise<void> {
    if (services.length === 0) return;
    const args = ['compose', '-p', stack.project, '--project-directory', stack.workingDir];
    for (const f of withoutOverride(stack.configFiles)) args.push('-f', f);
    if (override) args.push('-f', override);
    args.push('up', '-d', '--no-deps', '--no-build', ...[...services].sort());
    log(`Recreating ${services.join(', ')}…`);
    const before = new Map(this.containers.map((c) => [c.name, c.restartCount]));
    await must(this.deps.run, args, { cwd: stack.workingDir, timeoutMs: 10 * 60_000 });
    if (!settle) return;
    // A container that exits or keeps restarting right after is a failed
    // change, not a sleep.
    const deadline = this.now() + (this.deps.settleMs ?? 20_000);
    for (;;) {
      await this.sleepFor(2_000);
      const list = await listContainers(this.deps.run);
      const mine = list.filter((c) => c.workingDir === stack.workingDir && c.project === stack.project && services.includes(c.service ?? ''));
      const bad = mine.filter((c) => (c.state === 'exited' && c.exitCode !== 0) || c.state === 'restarting' || c.restartCount > (before.get(c.name) ?? 0));
      if (bad.length) throw new Error(`${bad.map((c) => c.name).join(', ')} stopped or kept restarting after the change.`);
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
  private ensureCaddyFiles(): void {
    const files = caddyFiles(this.apps(), this.skipPorts);
    const dir = path.join(this.deps.dataDir, 'caddy');
    writeAtomic(path.join(dir, 'names.caddy'), files.names);
    writeAtomic(path.join(dir, 'sites.caddy'), files.sites);
  }

  // What the dashboard and Uptime Kuma ask. For an app it answers for all its
  // containers: Firefox running behind a dead front door is down.
  appStatus(name: string): { code: number; text: string } {
    for (const m of this.state.apps[name]?.members ?? []) {
      const s = this.statusOf(m.container);
      if (s.code !== 200) return { code: 503, text: m.container === name ? s.text : `${m.container}: ${s.text}` };
    }
    return this.statusOf(name);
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


// A Repair's own containers: its members, and the owners of the ports it wakes on.
function reclaimOf(app: App): string[] {
  return [...app.members.map((m) => m.container), ...app.addresses.flatMap((a) => (a.kind === 'port' ? [a.owner] : []))];
}
