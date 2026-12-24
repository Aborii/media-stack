// Which containers are one app: the app itself and the helpers only it uses
// (its sign-in page, front door, database), so none is left running, or
// asleep, without the others. Read from the stack, never set by hand:
//   - compose's depends_on, and
//   - names: firefox-web belongs to firefox, and in the stack called immich,
//     immich_machine_learning belongs with immich_server;
//   - PART_OF, for the odd one neither shows.
// Only within one stack folder: another checkout's containers are its own.
import type { Container } from './docker.ts';
import type { App } from './plan.ts';

// Containers others lean on without being part of them. They join no group:
// through the VPN alone, four unrelated apps would become one.
const SHARED = new Set([
  'home-proxy', 'home-dns', 'tls-proxy', 'sablier', 'idler-dockerproxy', 'dockerproxy', 'postgres17', 'gluetun', 'adguard', 'glance', 'uptime-kuma',
  // Docker itself pulls through it, not only its page.
  'registry',
  // Started and stopped by a script of its own, not with Paperless.
  'paperless-gpt',
  // OpenCloud only opens documents in it, and works without it until then.
  'euro-office',
]);

// Watches the VPN's port for qBittorrent, but depends only on the VPN.
const PART_OF: Record<string, string> = { 'qbit-port-sync': 'qbittorrent' };

export type Group = { id: string; members: string[]; app: App | null };

const isUnder = (name: string, base: string) => name.startsWith(`${base}-`) || name.startsWith(`${base}_`);

export function groupContainers(containers: Container[], apps: App[]): Group[] {
  const root = new Map(containers.map((c) => [c.name, c.name]));
  const find = (n: string): string => (root.get(n) === n ? n : find(root.get(n)!));
  const join = (a: string, b: string) => root.set(find(a), find(b));

  const stacks = new Map<string, Container[]>();
  for (const c of containers) {
    if (!c.project || !c.workingDir || SHARED.has(c.name)) continue;
    const key = `${c.workingDir}\0${c.project}`;
    stacks.set(key, [...(stacks.get(key) ?? []), c]);
  }
  for (const list of stacks.values()) {
    const named = list.filter((c) => isUnder(c.name, c.project!));
    for (const c of named) join(c.name, named[0].name);
    for (const c of list) {
      for (const o of list) if (o !== c && (isUnder(o.name, c.name) || PART_OF[o.name] === c.name || c.dependsOn.includes(o.service ?? ''))) join(o.name, c.name);
    }
  }
  // An app set to sleep keeps every container it was given, helper or not.
  const byName = new Map(containers.map((c) => [c.name, c]));
  for (const app of apps) {
    const here = app.members.filter((m) => byName.has(m.container));
    for (const m of here) join(m.container, here[0].container);
  }

  const groups = new Map<string, Container[]>();
  for (const c of containers) groups.set(find(c.name), [...(groups.get(find(c.name)) ?? []), c]);
  return [...groups.values()].flatMap((list) => {
    const mine = apps.filter((a) => a.members.some((m) => list.some((c) => c.name === m.container)));
    // Two saved apps that belong together stay two: each keeps its own.
    if (mine.length > 1) {
      return list.filter((c) => !mine.some((a) => a.members.some((m) => m.container === c.name))).map((c): Group => ({ id: c.name, members: [c.name], app: null }))
        .concat(mine.map((a) => group(list.filter((c) => a.members.some((m) => m.container === c.name)), a)));
    }
    return [group(list, mine[0] ?? null)];
  }).sort((a, b) => a.id.localeCompare(b.id));
}

function group(list: Container[], app: App | null): Group {
  const head = app && list.some((c) => c.name === app.id) ? app.id : headOf(list).name;
  return { id: app?.id ?? head, members: [head, ...list.map((c) => c.name).filter((n) => n !== head).sort()], app };
}

// The container the group is called after: the one the others are named
// after, else the one with a published port that no other member needs.
function headOf(list: Container[]): Container {
  const base = list.filter((c) => list.some((o) => isUnder(o.name, c.name) || PART_OF[o.name] === c.name)).sort((a, b) => a.name.length - b.name.length)[0];
  if (base) return base;
  const score = (c: Container) => (c.bindings.length ? 2 : 0) + (list.some((o) => o.dependsOn.includes(c.service ?? '')) ? 0 : 1);
  return [...list].sort((a, b) => score(b) - score(a) || a.name.localeCompare(b.name))[0];
}
