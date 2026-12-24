// The one page. The server sends this shell; the script in it reads
// /api/state every few seconds and draws the list, so a sleeping app turning
// into a waking one shows up without a reload.
//
// Every row has a menu, opened by its ⋯ button or by right-clicking the row;
// both are built by the same menuItems(), so they can never differ.
export function renderPage(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="color-scheme" content="dark">
<title>Idler</title>
<link rel="icon" href="data:,">
<style>${CSS}</style>
</head>
<body>
<header class="top">
  <div>
    <h1>Idler</h1>
    <p class="sub">Apps sleep when nobody uses them, and wake on the next visit.</p>
  </div>
  <div id="sablier" class="chip">…</div>
</header>
<section class="cards" id="cards"></section>
<section class="tools">
  <input id="q" type="search" placeholder="Search containers" autocomplete="off">
  <div class="filters" id="filters"></div>
</section>
<main id="list"><p class="empty">Loading…</p></main>
<div id="menu" class="menu" hidden></div>
<dialog id="dlg"></dialog>
<aside id="jobs" class="jobs"></aside>
<script>${SCRIPT}</script>
</body>
</html>`;
}

const CSS = `
:root{--bg:#0f1216;--card:#181c22;--line:#262c35;--text:#e6e8eb;--dim:#9aa3ad;--faint:#6b7480;--blue:#3b82f6;
 --green:#34d399;--amber:#fbbf24;--red:#f87171;--purple:#a78bfa}
*{box-sizing:border-box}
button,input,select{font:inherit}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;padding:24px clamp(12px,3vw,32px) 120px;max-width:1100px;margin-inline:auto}
h1{margin:0;font-size:22px;font-weight:650;letter-spacing:-.01em}
.sub{margin:2px 0 0;color:var(--dim);font-size:13px}
.top{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;flex-wrap:wrap}
.chip{display:inline-flex;align-items:center;gap:7px;padding:6px 11px;border-radius:999px;border:1px solid var(--line);background:var(--card);font-size:12.5px;color:var(--dim);white-space:nowrap}
.chip::before{content:"";width:8px;height:8px;border-radius:50%;background:var(--faint)}
.chip.ok::before{background:var(--green)} .chip.bad{color:#ffb4b4;border-color:#7a2e2e;background:#2a1618} .chip.bad::before{background:var(--red)}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;margin:20px 0 18px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px}
.card .k{color:var(--dim);font-size:12px} .card .v{font-size:22px;font-weight:650;margin-top:2px;font-variant-numeric:tabular-nums}
.card .s{color:var(--faint);font-size:12px;margin-top:2px}
.bar{height:6px;border-radius:99px;background:#232933;margin-top:10px;overflow:hidden;display:flex}
.bar i{display:block;height:100%} .bar .used{background:var(--blue)} .bar .saved{background:var(--purple)}
.tools{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:14px}
#q{flex:1 1 220px;min-width:0;padding:9px 12px;border-radius:9px;border:1px solid var(--line);background:var(--card);color:var(--text);font-size:14px}
#q:focus{outline:2px solid var(--blue);border-color:var(--blue)}
.filters{display:flex;gap:6px;flex-wrap:wrap}
.filters button{padding:7px 11px;border-radius:999px;border:1px solid var(--line);background:transparent;color:var(--dim);font-size:12.5px;cursor:pointer}
.filters button.on{background:#1f2a3d;border-color:#2f4a75;color:#cfe0ff}
.stack{background:var(--card);border:1px solid var(--line);border-radius:12px;margin-bottom:12px;overflow:hidden}
.stack>h2{display:flex;justify-content:space-between;gap:10px;margin:0;padding:11px 16px;font-size:13px;font-weight:600;color:var(--dim);border-bottom:1px solid var(--line);background:#161a20}
.stack>h2 span{color:var(--faint);font-weight:500}
.row{display:grid;grid-template-columns:minmax(0,1fr) 150px 150px 36px;gap:12px;align-items:center;padding:10px 12px 10px 16px;border-top:1px solid #1f242c;cursor:default}
.stack .row:first-of-type{border-top:0}
.row:hover{background:#1c2128}
.name{display:flex;align-items:center;gap:10px;min-width:0}
.dot{width:9px;height:9px;border-radius:50%;flex:none;background:var(--faint)}
.dot.awake{background:var(--green)} .dot.asleep{background:var(--purple)} .dot.starting{background:var(--amber);animation:pulse 1s ease-in-out infinite}
.dot.bad{background:var(--red)} .dot.partly{background:linear-gradient(90deg,var(--green) 50%,var(--purple) 50%)} .dot.off{background:var(--faint)}
.parts{grid-column:1/-1;display:flex;flex-wrap:wrap;gap:4px 14px;padding-left:19px;color:var(--faint);font-size:12px}
.parts span{display:inline-flex;align-items:center;gap:6px} .parts .dot{width:6px;height:6px}
@keyframes pulse{50%{opacity:.35}}
.nm{min-width:0} .nm b{display:block;font-weight:550;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.nm small{display:block;color:var(--faint);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mem{font-variant-numeric:tabular-nums;font-size:13px} .mem .was{color:var(--faint)}
.mem .mbar{height:4px;border-radius:9px;background:#232933;margin-top:5px;overflow:hidden} .mem .mbar i{display:block;height:100%;background:#3d6bb3}
.pill{display:inline-flex;align-items:center;gap:6px;padding:4px 9px;border-radius:999px;font-size:12px;border:1px solid var(--line);color:var(--dim);white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis}
.pill.sleeps{border-color:#4c3d7a;background:#211b33;color:#d6c9ff}
.pill.locked{border-style:dashed;color:var(--faint)}
.more{width:32px;height:32px;border-radius:8px;border:1px solid transparent;background:transparent;color:var(--dim);font-size:18px;cursor:pointer;line-height:1}
.more:hover,.more:focus-visible{border-color:var(--line);background:#222831;color:var(--text)}
.problem{grid-column:1/-1;display:flex;gap:10px;align-items:center;justify-content:space-between;background:#2a2312;border:1px solid #6b5517;color:#fde3a0;border-radius:8px;padding:8px 10px;font-size:12.5px}
.problem button{flex:none}
.empty{color:var(--dim);text-align:center;padding:40px 0}
.menu{position:fixed;z-index:20;min-width:220px;background:#1b2027;border:1px solid #2d343f;border-radius:10px;padding:5px;box-shadow:0 12px 40px rgba(0,0,0,.5)}
.menu button,.menu a{display:flex;width:100%;align-items:center;gap:8px;text-align:left;padding:8px 10px;border:0;border-radius:7px;background:transparent;color:var(--text);font-size:13.5px;cursor:pointer;text-decoration:none}
.menu button:hover,.menu a:hover,.menu button:focus-visible{background:#262d38;outline:none}
.menu button:disabled{color:var(--faint);cursor:default;background:transparent}
.menu .sep{height:1px;background:#2a313b;margin:4px 2px}
.menu .note{padding:6px 10px;color:var(--faint);font-size:12px;max-width:280px}
.menu .danger{color:#ffb4b4}
dialog{width:min(560px,94vw);max-height:88vh;background:var(--card);color:var(--text);border:1px solid #2d343f;border-radius:14px;padding:0;box-shadow:0 20px 60px rgba(0,0,0,.6)}
dialog::backdrop{background:rgba(5,7,10,.65)}
.dlg{padding:20px 22px;display:flex;flex-direction:column;gap:14px}
.dlg h3{margin:0;font-size:17px} .dlg p{margin:0;color:var(--dim);font-size:13px}
.dlg fieldset{border:1px solid var(--line);border-radius:10px;padding:8px 12px 10px;margin:0}
.dlg legend{color:var(--dim);font-size:12px;padding:0 6px}
.dlg details{margin-top:4px} .dlg summary{cursor:pointer;color:var(--dim);font-size:12.5px;padding:6px 0}
.opt{display:flex;gap:10px;align-items:flex-start;padding:6px 0;font-size:13.5px}
.opt input{margin-top:3px} .opt small{display:block;color:var(--faint);font-size:12px}
.opt.off{color:var(--faint)}
select{padding:8px 10px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--text);font-size:14px}
.notes{margin:0;padding-left:18px;color:var(--dim);font-size:12.5px} .notes li{margin:3px 0}
.actions{display:flex;justify-content:flex-end;gap:8px}
.btn{padding:9px 14px;border-radius:9px;border:1px solid var(--line);background:#222831;color:var(--text);font-size:13.5px;cursor:pointer}
.btn.primary{background:var(--blue);border-color:var(--blue);color:#fff;font-weight:600}
.btn.small{padding:5px 10px;font-size:12.5px}
.btn:disabled{opacity:.5;cursor:default}
.jobs{position:fixed;right:16px;bottom:16px;display:flex;flex-direction:column;gap:8px;width:min(380px,calc(100vw - 32px));z-index:10}
.job{background:#1b2027;border:1px solid #2d343f;border-radius:10px;padding:10px 12px;box-shadow:0 8px 30px rgba(0,0,0,.45);font-size:13px}
.job b{display:flex;gap:8px;align-items:center;font-weight:600}
.job.failed{border-color:#7a2e2e} .job.done{opacity:.92}
.job pre{margin:6px 0 0;white-space:pre-wrap;color:var(--dim);font:12px/1.4 ui-monospace,monospace;max-height:120px;overflow:auto}
.job .x{margin-left:auto;background:none;border:0;color:var(--faint);cursor:pointer;font-size:15px}
@media (max-width:700px){
 .row{grid-template-columns:auto minmax(0,1fr) 36px;row-gap:6px}
 .row .name{grid-column:1/3}
 .row .mem{grid-column:1;grid-row:2;padding-left:19px;white-space:nowrap}
 .row .idle{grid-column:2;grid-row:2;justify-self:end}
 .row .more{grid-row:1;grid-column:3}
 .mem .mbar{display:none}
 .cards{grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin:14px 0}
 .card{padding:10px 11px} .card .v{font-size:16px} .card .v span{display:none} .card .s{display:none} .card .k{font-size:11px}
}
`;

const SCRIPT = `
const $ = (s, el = document) => el.querySelector(s);
const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');
let S = null, filter = 'all', query = '', menuFor = null, menuAt = 0, dismissed = new Set();

const FILTERS = [['all','All'],['sleeps','Sleep when idle'],['asleep','Asleep now'],['awake','Awake'],['always','Always on']];

function mb(bytes) {
  if (bytes == null) return '–';
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(1) + ' GB';
  return Math.round(bytes / 1024 ** 2) + ' MB';
}
function ago(ms) {
  if (!ms) return '';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 90) return s + ' s';
  if (s < 5400) return Math.round(s / 60) + ' min';
  if (s < 172800) return Math.round(s / 3600) + ' h';
  return Math.round(s / 86400) + ' days';
}
const IDLE_WORDS = { '15m': '15 minutes', '30m': '30 minutes', '1h': '1 hour', '2h': '2 hours', '4h': '4 hours', '8h': '8 hours', '24h': '24 hours' };

async function api(path, body) {
  const r = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', 'x-idler': '1' }, body: JSON.stringify(body) });
  if (r.status === 401) { const j = await r.json(); location.href = j.login || '/login'; throw new Error('signed out'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || ('error ' + r.status));
  return j;
}

function kind(c) {
  if (c.status === 'asleep') return 'asleep';
  if (c.status === 'starting' || c.state === 'restarting') return 'starting';
  if (c.state === 'running') return c.status === 'unhealthy' ? 'bad' : 'awake';
  if (!c.app && c.state === 'exited' && (c.exitCode === 0 || c.exitCode === 143)) return 'off';
  return 'bad';
}
// One answer for an app and its helpers: any trouble shows, and half asleep
// is neither awake nor asleep.
function groupKind(list) {
  const kinds = list.map(kind);
  if (kinds.every((k) => k === kinds[0])) return kinds[0];
  for (const k of ['bad', 'starting']) if (kinds.includes(k)) return k;
  return 'partly';
}
function statusText(c) {
  const k = kind(c);
  if (k === 'asleep') return 'Asleep for ' + ago(c.since);
  if (k === 'starting') return 'Starting';
  if (k === 'awake') return 'Awake' + (c.app ? ' · ' + ago(c.since) : '');
  if (k === 'off') return 'Stopped';
  return c.status === 'unhealthy' ? 'Unhealthy' : 'Not running (' + esc(c.status) + ')';
}

function render() {
  if (!S) return;
  const chip = $('#sablier');
  chip.className = 'chip ' + (S.sablier ? 'ok' : 'bad');
  chip.textContent = S.sablier ? 'Waking works' : 'Sablier is down: sleeping apps cannot wake';

  const asleep = S.containers.filter((c) => c.status === 'asleep');
  const mem = S.memory;
  const used = mem ? mem.total - mem.available : null;
  $('#cards').innerHTML =
    '<div class="card"><div class="k">Memory in use</div><div class="v">' + (mem ? mb(used) + ' <span style="color:var(--faint);font-size:14px">of ' + mb(mem.total) + '</span>' : '–') + '</div>' +
    (mem ? '<div class="bar"><i class="used" style="width:' + (100 * used / mem.total).toFixed(1) + '%"></i><i class="saved" style="width:' + (100 * S.saving / mem.total).toFixed(1) + '%"></i></div>' : '') + '</div>' +
    '<div class="card"><div class="k">Freed by sleeping apps</div><div class="v" style="color:#d6c9ff">' + mb(S.saving) + '</div><div class="s">what they used when last awake</div></div>' +
    '<div class="card"><div class="k">Sleep when idle</div><div class="v">' + S.apps.length + '</div><div class="s">' + asleep.length + ' container' + (asleep.length === 1 ? '' : 's') + ' asleep now</div></div>';

  $('#filters').innerHTML = FILTERS.map(([k, t]) => '<button data-f="' + k + '" class="' + (k === filter ? 'on' : '') + '">' + t + '</button>').join('');

  const byName = Object.fromEntries(S.containers.map((c) => [c.name, c]));
  const sum = (list, f) => list.some((c) => f(c) != null) ? list.reduce((s, c) => s + (f(c) || 0), 0) : null;
  const all = S.groups.map((g) => ({ ...g, list: g.members.map((n) => byName[n]).filter(Boolean) })).filter((g) => g.list.length);
  const maxMem = Math.max(1, ...all.map((g) => sum(g.list, (c) => c.memory ?? c.lastMemory) || 0));
  const apps = Object.fromEntries(S.apps.map((a) => [a.id, a]));
  const shown = all.filter((g) => {
    if (query && !(g.members.join(' ') + ' ' + (g.list[0].project || '')).toLowerCase().includes(query)) return false;
    if (filter === 'sleeps') return !!g.app;
    if (filter === 'asleep') return g.list.some((c) => c.status === 'asleep');
    if (filter === 'awake') return g.list.some((c) => c.state === 'running');
    if (filter === 'always') return !g.app;
    return true;
  });
  const stacks = new Map();
  for (const g of shown) { const s = g.list[0].project || 'not from compose'; if (!stacks.has(s)) stacks.set(s, []); stacks.get(s).push(g); }
  if (!stacks.size) { $('#list').innerHTML = '<p class="empty">Nothing matches.</p>'; return; }
  let html = '';
  for (const [stack, groups] of [...stacks].sort((a, b) => a[0].localeCompare(b[0]))) {
    const total = groups.reduce((s, g) => s + (sum(g.list, (c) => c.memory) || 0), 0);
    html += '<section class="stack"><h2>' + esc(stack) + '<span>' + groups.length + ' · ' + mb(total) + '</span></h2>';
    for (const g of groups) {
      const c = g.list[0], k = groupKind(g.list), app = g.app ? apps[g.app] : null;
      const m = sum(g.list, (c) => c.memory), was = m == null ? sum(g.list, (c) => c.lastMemory) : null;
      const up = g.list.filter((c) => c.state === 'running').length;
      const status = k === 'partly' ? up + ' of ' + g.list.length + ' running' : statusText(g.list.find((c) => kind(c) === k));
      const pct = (100 * (m || was || 0) / maxMem).toFixed(1);
      let idle;
      if (app) idle = '<span class="pill sleeps" title="' + esc(app.addresses.map((a) => a.label).join(', ') || 'woken from this page') + '">Sleeps after ' + esc(IDLE_WORDS[app.idle] || app.idle) + '</span>';
      else if (g.locked) idle = '<span class="pill locked" title="' + esc(g.locked) + '">Always on · locked</span>';
      else idle = '<span class="pill">Always on</span>';
      html += '<div class="row" data-c="' + esc(c.name) + '">' +
        '<div class="name"><span class="dot ' + k + '"></span><div class="nm"><b>' + esc(c.name) + '</b><small>' + status + '</small></div></div>' +
        '<div class="mem">' + (m != null ? mb(m) : was != null ? '<span class="was">was ' + mb(was) + '</span>' : '<span class="was">–</span>') + '<div class="mbar"><i style="width:' + pct + '%"></i></div></div>' +
        '<div class="idle">' + idle + '</div>' +
        '<button class="more" aria-label="Actions for ' + esc(c.name) + '" data-more="' + esc(c.name) + '">⋯</button>';
      if (g.list.length > 1) {
        html += '<div class="parts">' + g.list.map((x) => '<span title="' + statusText(x) + '"><i class="dot ' + kind(x) + '"></i>' + esc(x.name) + '</span>').join('') + '</div>';
      }
      if (g.missing.length) {
        html += '<div class="problem"><span>' + esc(g.missing.join(', ')) + (g.missing.length === 1 ? ' does' : ' do') + ' not sleep with ' + esc(app.id) + ' yet.</span><button class="btn small" data-include="' + esc(app.id) + '">Include ' + (g.missing.length === 1 ? 'it' : 'them') + '…</button></div>';
      }
      for (const o of g.list.filter((x) => !x.app && S.orphans.includes(x.name))) {
        html += '<div class="problem"><span>' + esc(o.name) + ' still has sleep settings from this page but no app owns them, so Sablier puts it to sleep and nothing wakes it.</span><button class="btn small" data-repair-stack="' + esc(o.name) + '">Repair</button></div>';
      }
      if (app && app.blocked) {
        html += '<div class="problem"><span>' + esc(app.blocked) + '</span></div>';
      }
      if (app && app.problems.length) {
        html += '<div class="problem"><span>' + app.problems.map(esc).join(' ') + '</span><button class="btn small" data-repair="' + esc(app.id) + '">Repair</button></div>';
      }
      html += '</div>';
    }
    html += '</section>';
  }
  $('#list').innerHTML = html;
  renderJobs();
}

function renderJobs() {
  const jobs = S.jobs.filter((j) => !dismissed.has(j.id) && (j.status === 'running' || Date.now() - j.finished < 5 * 60 * 1000));
  $('#jobs').innerHTML = jobs.slice(0, 4).map((j) =>
    '<div class="job ' + j.status + '"><b><span class="dot ' + (j.status === 'running' ? 'starting' : j.status === 'done' ? 'awake' : 'bad') + '"></span>' + esc(j.title) +
    '<button class="x" data-dismiss="' + j.id + '" aria-label="Dismiss">×</button></b>' +
    (j.log.length ? '<pre>' + esc(j.log.slice(-6).join('\\n')) + '</pre>' : '') + '</div>').join('');
}

// One list for the ⋯ button and the right-click, so the two never differ.
function menuItems(g) {
  const app = g.app ? S.apps.find((a) => a.id === g.app) : null;
  const items = [];
  if (app) {
    const asleep = S.containers.filter((x) => app.members.includes(x.name)).every((x) => x.state !== 'running');
    if (asleep) items.push(['Wake now', () => act('/api/wake', { app: app.id })]);
    else items.push(['Put to sleep now', () => act('/api/sleep', { app: app.id })]);
    items.push(['Keep awake for 4 hours', () => act('/api/keep', { app: app.id, hours: 4 })]);
    items.push(['Keep awake for 24 hours', () => act('/api/keep', { app: app.id, hours: 24 })]);
    items.push('-');
    items.push(['Change idle time…', () => idleDialog(app)]);
    if (app.addresses.length && !app.editor) items.push(['Change what wakes it…', () => wakeDialog(app)]);
    if (app.editor) items.push({ note: 'Opening a document wakes it, and it stays awake while one is open.' });
    for (const a of app.addresses) if (a.href) items.push(['Open ' + a.label, a.href]);
    items.push('-');
    items.push(['Keep always on…', () => offDialog(app), 'danger']);
  } else if (g.locked) {
    items.push(['Let it sleep when idle…', null]);
    items.push({ note: g.locked });
  } else {
    items.push(['Let it sleep when idle…', () => enableDialog(g.members[0])]);
  }
  return items;
}

function openMenu(name, x, y) {
  const g = S.groups.find((x) => x.members.includes(name));
  if (!g) return;
  menuFor = name;
  menuAt = Date.now();
  const menu = $('#menu');
  menu.innerHTML = '';
  for (const it of menuItems(g)) {
    if (it === '-') { menu.insertAdjacentHTML('beforeend', '<div class="sep"></div>'); continue; }
    if (it.note) { menu.insertAdjacentHTML('beforeend', '<div class="note">' + esc(it.note) + '</div>'); continue; }
    const [label, run, cls] = it;
    const el = document.createElement(typeof run === 'string' ? 'a' : 'button');
    el.textContent = label;
    if (cls) el.className = cls;
    if (typeof run === 'string') { el.href = run; el.target = '_blank'; el.rel = 'noopener'; }
    else if (!run) el.disabled = true;
    else el.onclick = () => { closeMenu(); run(); };
    menu.appendChild(el);
  }
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  menu.style.left = Math.max(8, Math.min(x, innerWidth - r.width - 8)) + 'px';
  menu.style.top = Math.max(8, Math.min(y, innerHeight - r.height - 8)) + 'px';
  const first = menu.querySelector('button:not(:disabled),a');
  if (first) first.focus();
}
function closeMenu() { $('#menu').hidden = true; menuFor = null; }

async function act(path, body) {
  try { await api(path, body); await load(); } catch (e) { toast(e.message); }
}
function toast(text) {
  S.jobs.unshift({ id: 'local' + Date.now(), title: text, status: 'failed', log: [], finished: Date.now() });
  renderJobs();
}

function idleSelect(value) {
  return '<select id="idle">' + S.idleChoices.map((v) => '<option value="' + v + '"' + (v === value ? ' selected' : '') + '>' + IDLE_WORDS[v] + '</option>').join('') + '</select>';
}

function showDialog(html, onOk) {
  const d = $('#dlg');
  d.innerHTML = '<form method="dialog" class="dlg">' + html + '</form>';
  d.querySelector('[data-cancel]').onclick = (e) => { e.preventDefault(); d.close(); };
  d.querySelector('form').onsubmit = async (e) => {
    e.preventDefault();
    const btn = d.querySelector('.primary'); btn.disabled = true;
    try { await onOk(d); d.close(); await load(); } catch (err) { btn.disabled = false; toast(err.message); }
  };
  d.showModal();
}

async function enableDialog(name) {
  let p;
  try { p = await api('/api/preview?container=' + encodeURIComponent(name)); } catch (e) { return toast(e.message); }
  const memberRow = (c) => {
    const mine = c.group, off = !mine && (c.locked || c.managedBy);
    const why = mine ? (c.container === name ? 'this one' : 'part of ' + name) : c.locked ? c.locked : c.managedBy ? 'already sleeps with ' + c.managedBy : (c.memory ? 'uses ' + mb(c.memory) : '');
    return '<label class="opt' + (off ? ' off' : '') + '"><input type="checkbox" name="m" value="' + esc(c.container) + '"' + (mine ? ' checked disabled' : '') + (off ? ' disabled' : '') + '><span>' + esc(c.container) + '<small>' + esc(why) + '</small></span></label>';
  };
  const addrRow = (a) => {
    const label = a.kind === 'name' ? a.name + '.' + S.homeDomain : 'aboriis-mini:' + a.port;
    const help = a.kind === 'name' ? 'home address' + (a.owner !== name ? ', served by ' + a.owner : '') : 'old address; the proxy takes this port and ' + a.owner + ' moves to ' + a.backend + ' on this machine only';
    return '<label class="opt"><input type="checkbox" name="a" value="' + esc(a.key) + '"' + (a.selected ? ' checked' : '') + '><span>' + esc(label) + '<small>' + esc(help) + '</small></span></label>';
  };
  const self = p.candidates.filter((c) => c.group);
  const others = p.candidates.filter((c) => !c.group);
  const ownA = p.addresses.filter((a) => a.selected);
  const otherA = p.addresses.filter((a) => !a.selected);
  const more = (title, rows) => rows.length ? '<details><summary>' + title + ' (' + rows.length + ')</summary>' + rows.join('') + '</details>' : '';
  const members = self.map(memberRow).join('') + more('Other containers in ' + esc(p.project || 'this stack') + ' that should sleep with it', others.map(memberRow));
  const addrs = (ownA.length ? ownA.map(addrRow).join('') : '<p>No web address of its own: only this page\\'s Wake now button wakes it, unless you tick one below.</p>') +
    more('Other addresses in this stack', otherA.map(addrRow));
  showDialog(
    '<h3>Let ' + esc(name) + ' sleep when idle</h3>' +
    '<p>After the idle time with no visits and no traffic, it stops and frees its memory. A visit to one of the addresses below starts it again, behind a "Starting…" page.</p>' +
    '<fieldset><legend>Sleep together</legend>' + members + '</fieldset>' +
    '<fieldset><legend>Wake it when someone opens</legend>' + addrs + '</fieldset>' +
    '<label class="opt" style="align-items:center">Sleep after ' + idleSelect(name === 'firefox' ? '4h' : p.idle) + ' with nothing happening</label>' +
    '<ul class="notes">' + (p.editor ? '<li><b>Close any open document first:</b> it restarts once, which loses edits that are not saved yet.</li>' : '') + '<li>The containers that change restart once.</li><li>While it sleeps, any port not ticked above does not answer.</li><li>The settings go in a <code>compose.override.yaml</code> beside the stack\\'s compose file, so a later <code>docker compose up</code> keeps them.</li></ul>' +
    '<div class="actions"><button class="btn" data-cancel>Cancel</button><button class="btn primary">Let it sleep</button></div>',
    async (d) => {
      const members = [...d.querySelectorAll('input[name=m]:checked')].map((i) => i.value);
      const addresses = [...d.querySelectorAll('input[name=a]:checked')].map((i) => i.value);
      await api('/api/enable', { container: name, members, addresses, idle: d.querySelector('#idle').value });
    });
}

function idleDialog(app) {
  showDialog('<h3>Idle time for ' + esc(app.id) + '</h3><p>How long it stays up with no visits and no traffic.</p>' +
    '<label class="opt" style="align-items:center">Sleep after ' + idleSelect(app.idle) + '</label>' +
    '<ul class="notes"><li>' + esc(app.members.join(', ')) + ' restart' + (app.members.length === 1 ? 's' : '') + ' once to take the new time.</li></ul>' +
    '<div class="actions"><button class="btn" data-cancel>Cancel</button><button class="btn primary">Save</button></div>',
    (d) => api('/api/idle', { app: app.id, idle: d.querySelector('#idle').value }));
}

function includeDialog(id) {
  const g = S.groups.find((x) => x.app === id);
  showDialog('<h3>Let all of ' + esc(id) + ' sleep together?</h3>' +
    '<p>' + esc(g.missing.join(', ')) + ' will stop and start with ' + esc(id) + ' from now on.</p>' +
    '<ul class="notes"><li>They restart once, and ' + esc(id) + ' is woken if it is asleep.</li><li>While it sleeps, only the addresses set for it and this page wake it. Any other port of theirs does not answer.</li></ul>' +
    '<div class="actions"><button class="btn" data-cancel>Cancel</button><button class="btn primary">Include them</button></div>',
    () => api('/api/include', { app: id }));
}

function wakeDialog(app) {
  const row = (value, title, help) => '<label class="opt"><input type="radio" name="w" value="' + value + '"' + ((value === 'page') === app.pageOnly ? ' checked' : '') + '><span>' + title + '<small>' + help + '</small></span></label>';
  showDialog('<h3>What wakes ' + esc(app.id) + '</h3>' +
    '<fieldset><legend>Wake it on</legend>' +
    row('any', 'Any request', 'Needed when a phone app uses it. A page left open in a tab can wake it again by itself.') +
    row('page', 'Only opening or reloading its page', 'A forgotten tab stays disconnected until you reload it. Phone apps get an error while it sleeps.') +
    '</fieldset><ul class="notes"><li>Nothing restarts.</li></ul>' +
    '<div class="actions"><button class="btn" data-cancel>Cancel</button><button class="btn primary">Save</button></div>',
    (d) => api('/api/page-only', { app: app.id, pageOnly: d.querySelector('input[name=w]:checked').value === 'page' }));
}

function repairStack(name) {
  if (!S.containers.find((c) => c.name === name).editor) return act('/api/repair-stack', { container: name });
  showDialog('<h3>Repair ' + esc(name) + '?</h3><p><b>Close any open document first.</b> It restarts once, which loses edits that are not saved yet.</p>' +
    '<div class="actions"><button class="btn" data-cancel>Cancel</button><button class="btn primary">Repair</button></div>',
    () => api('/api/repair-stack', { container: name, closed: true }));
}

function offDialog(app) {
  showDialog('<h3>Keep ' + esc(app.id) + ' always on?</h3><p>It stops sleeping, its addresses go back to how they were, and ' + esc(app.members.join(', ')) + ' restart once.</p>' +
    '<div class="actions"><button class="btn" data-cancel>Cancel</button><button class="btn primary">Keep always on</button></div>',
    () => api('/api/disable', { app: app.id }));
}

async function load() {
  try { S = await api('/api/state'); render(); } catch (e) { if (e.message !== 'signed out') $('#sablier').textContent = 'Cannot reach the page: ' + e.message; }
}

document.addEventListener('click', (e) => {
  const t = e.target;
  const more = t.closest('[data-more]');
  if (more) { e.stopPropagation(); const r = more.getBoundingClientRect(); return menuFor === more.dataset.more ? closeMenu() : openMenu(more.dataset.more, r.right - 220, r.bottom + 4); }
  if (t.closest('[data-f]')) { filter = t.closest('[data-f]').dataset.f; return render(); }
  if (t.closest('[data-include]')) return includeDialog(t.closest('[data-include]').dataset.include);
  if (t.closest('[data-repair]')) return act('/api/repair', { app: t.closest('[data-repair]').dataset.repair });
  if (t.closest('[data-repair-stack]')) return repairStack(t.closest('[data-repair-stack]').dataset.repairStack);
  if (t.closest('[data-dismiss]')) { dismissed.add(isNaN(+t.closest('[data-dismiss]').dataset.dismiss) ? t.closest('[data-dismiss]').dataset.dismiss : +t.closest('[data-dismiss]').dataset.dismiss); return renderJobs(); }
  if (!t.closest('#menu')) closeMenu();
});
document.addEventListener('contextmenu', (e) => {
  const row = e.target.closest('.row');
  if (!row || e.target.closest('a,input,select')) return;
  e.preventDefault();
  openMenu(row.dataset.c, e.clientX, e.clientY);
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });
// The scroll that brings a row into view as it is clicked must not close
// the menu it opens.
addEventListener('scroll', () => { if (Date.now() - menuAt > 300) closeMenu(); }, { passive: true });
$('#q').addEventListener('input', (e) => { query = e.target.value.trim().toLowerCase(); render(); });
load();
setInterval(() => { if (!$('#dlg').open && $('#menu').hidden) load(); }, 4000);
`;
