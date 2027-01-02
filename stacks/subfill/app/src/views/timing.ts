// The timing page: the Arabic subtitles that do not keep time with their
// video, what is wrong with each, and a Fix button; then the fixes made, each
// with Undo. Nothing here is fixed until its button is pressed. Fix all asks
// once more first, on a page that says what it would take.
import { NEEDS_ANOTHER, type Assessment, type Kind } from '../timing.ts';
import { FIXABLE, type Check, type CheckState, type Fix } from '../timingStore.ts';
import { ago, button, esc, page, pageHeader } from './layout.ts';
import type { View } from './view.ts';

const SHOWN = 300;
// Seconds of scenes without Arabic worth mentioning in a file that keeps time.
const PARTIAL = 300;

const FILTERS = {
  '': ['Out of sync', ['bad', 'queued', 'fixing']],
  unsure: ['Not sure', ['unsure']],
  english: ['English is the wrong one', ['english_off']],
  fixed: ['Fixed', null],
} as const satisfies Record<string, readonly [string, readonly CheckState[] | null]>;
type Filter = keyof typeof FILTERS;

const ABOUT: Record<Filter, string> = {
  '': 'These do not fit the video: the English subtitle and the sound both say so.',
  unsure: 'These do not line up with the English subtitle, but the sound does not settle which of the two is wrong. Watch a minute before you press Fix.',
  english: 'Here the Arabic fits the sound and the English one does not, so there is nothing to fix in the Arabic.',
  fixed: 'Every subtitle you had fixed. Undo puts the original back.',
};

const LABEL: Partial<Record<CheckState, string>> = { bad: 'out of sync', unsure: 'not sure', english_off: 'Arabic is fine', queued: 'fix is next', fixing: 'fixing now' };

export function amount(s: number): string {
  const a = Math.abs(s);
  if (a < 10) return `${a.toFixed(1)} s`;
  if (a < 90) return `${Math.round(a)} s`;
  return `${Math.round(a / 60)} min`;
}

// What is wrong, in words. The plan moves lines later when they come early.
export function wrong(f: Assessment): string {
  switch (f.kind) {
    case 'shift':
      return `${amount(f.off.typical)} too ${f.off.typical > 0 ? 'early' : 'late'} all the way through`;
    case 'speed':
      return `Made for another playback speed: up to ${amount(f.off.worst)} off`;
    case 'steps':
      return `The gap changes along the way: up to ${amount(f.off.worst)} off`;
    case 'cut':
      return `Made for another cut: about ${amount(f.missing)} of scenes have no Arabic`;
    case 'mismatch':
      return 'Does not follow this video at all';
    default:
      return '';
  }
}

const row = (title: string, file: string, state: string, label: string, what: string, note: string, when: string, act: string) =>
  `<tr><td><b>${esc(title)}</b><div class="dim">${esc(file.split('/').pop())}</div></td><td><span class="badge t-${state}">${esc(label)}</span></td><td>${esc(what)}${note ? `<div class="dim">${esc(note)}</div>` : ''}</td><td class="dim" data-label="When">${when}</td><td class="num">${act}</td></tr>`;

function checkRow(c: Check, v: View, back: string): string {
  const another = NEEDS_ANOTHER.includes(c.found.kind);
  const act = FIXABLE.includes(c.state) ? button(String(c.id), 'fix-timing', another ? 'Fix: find another' : 'Fix', back, c.state === 'bad' ? 'primary' : '') : '';
  const what = c.state === 'english_off' ? 'The English subtitle does not fit the sound' : wrong(c.found);
  return row(c.title, c.path, c.state, LABEL[c.state] ?? c.state, what, c.note ?? '', ago(c.checked_at, v.now), act);
}

function fixRow(f: Fix, v: View, back: string): string {
  return row(f.title, f.path, 'fixed', 'fixed', `subfill ${f.what ?? 'fixed it'}`, '', ago(f.at, v.now), button(String(f.id), 'undo-timing', 'Undo', back));
}

const filterOf = (q: URLSearchParams): Filter => {
  const f = q.get('f') ?? '';
  return Object.hasOwn(FILTERS, f) ? (f as Filter) : '';
};

// The list and its counts, sent fresh by /live while the page is open. `back`
// is the page asking, and carries the filter and search it shows.
export function renderTimingBody(v: View, back: string): string {
  const query = new URL(back, 'http://subfill.local').searchParams;
  const filter = filterOf(query);
  const q = (query.get('q') ?? '').slice(0, 100);
  const counts = v.timing.counts();
  const states = FILTERS[filter][1];
  const found = states ? v.timing.list(states, SHOWN, q) : null;
  const fixes = v.timing.fixes('fixed', filter === 'fixed' ? SHOWN : 0, filter === 'fixed' ? q : '');
  const count = (f: Filter) => {
    const s = FILTERS[f][1];
    return s ? s.reduce((n, x) => n + counts[x], 0) : v.timing.fixes('fixed', 0).total;
  };
  const chips = (Object.keys(FILTERS) as Filter[])
    .map((f) => {
      const p = new URLSearchParams({ ...(f ? { f } : {}), ...(q ? { q } : {}) });
      return `<a class="${f === filter ? 'on' : ''}" href="/timing${p.size ? `?${p}` : ''}">${FILTERS[f][0]}<span class="c">${count(f).toLocaleString('en')}</span></a>`;
    })
    .join('');
  const totals = v.timing.totals();
  const unheard = v.timing.unheard();
  const partial = v.timing.partial(PARTIAL);
  const n = (x: number) => x.toLocaleString('en');
  const state = [
    totals ? `${n(counts.ok - partial)} keep time` : '',
    partial ? `${n(partial)} keep time but leave more than ${PARTIAL / 60} minutes of scenes without Arabic` : '',
    counts.suspect ? `${n(counts.suspect)} look off and wait for the sound check` : '',
    unheard ? `the sound of ${n(unheard)} of them could not be read and is tried again later` : '',
    counts.short ? `${n(counts.short)} have too few lines to tell` : '',
    totals?.unchecked ? `${n(totals.unchecked)} of ${n(totals.arabic)} could not be checked: no English subtitle file beside them` : '',
  ].filter(Boolean);
  const all = filter === '' ? v.timing.fixAllCounts(q).total : 0;
  const bulk = [
    all > 1 ? `<a class="btn primary" href="/timing/fix-all${q ? `?${new URLSearchParams({ q })}` : ''}">Fix all ${n(all)}${q ? ' found' : ''}</a>` : '',
    filter === '' && counts.queued ? `${button('all', 'stop-timing', `Stop the ${n(counts.queued)} waiting`, back)}` : '',
  ].join('');
  const rows = found ? found.checks.map((c) => checkRow(c, v, back)).join('') : fixes.fixes.map((f) => fixRow(f, v, back)).join('');
  const total = found ? found.total : fixes.total;
  const shown = found ? found.checks.length : fixes.fixes.length;
  const none = q ? 'No subtitle matches.' : filter === 'fixed' ? 'Nothing fixed yet.' : totals ? 'Nothing here.' : 'Still checking.';
  return `${totals ? '' : '<div class="note">The first check of the library is still running, so this list is not complete yet.</div>'}
<div class="toolbar"><div class="seg">${chips}</div>${bulk}</div>
<p class="dim">${ABOUT[filter]}</p>
<div class="card flush wrap"><table class="stack"><thead><tr><th>Subtitle</th><th>State</th><th>${filter === 'fixed' ? 'What was done' : 'What is wrong'}</th><th>When</th><th></th></tr></thead><tbody>${rows || `<tr><td colspan="5" class="dim">${none}</td></tr>`}</tbody></table></div>
${total > shown ? `<p class="dim">Showing ${shown} of ${n(total)}. Search to find the rest.</p>` : ''}
${state.length ? `<p class="dim">${state.join(' &middot; ')}.</p>` : ''}`;
}

const KIND: Partial<Record<Kind, string>> = { shift: 'too early or too late all the way through', speed: 'made for another playback speed', steps: 'with a gap that changes along the way' };

// What Fix all would do, before it does it.
export function renderFixAll(v: View, query: URLSearchParams): string {
  const q = (query.get('q') ?? '').slice(0, 100);
  const back = `/timing${q ? `?${new URLSearchParams({ q })}` : ''}`;
  const { total, kinds, undone } = v.timing.fixAllCounts(q);
  const n = (x: number) => x.toLocaleString('en');
  const crumb = `<p class="crumb"><a href="${esc(back)}">Timing</a> / Fix all</p>`;
  if (!total) return page({ title: 'subfill - fix all', tab: 'timing', v, body: `${crumb}${pageHeader('Nothing to fix', 'No subtitle there can be fixed by moving its lines.')}<a class="btn" href="${esc(back)}">Back</a>` });
  const others = v.timing.list(['bad'], 0, q).total - total - undone;
  const body = `${crumb}${pageHeader(`Fix ${n(total)} subtitle${total === 1 ? '' : 's'}?`, q ? `Only the ones matching &quot;${esc(q)}&quot;.` : '')}
<div class="card"><ul>${kinds.map(([k, c]) => `<li><b>${n(c)}</b> ${esc(KIND[k] ?? k)}</li>`).join('')}</ul>
<p>Their lines are moved to fit the video, one file after another. The words stay as they are. A copy of each original is kept, and each one gets its own Undo on the Fixed list. You can stop the ones still waiting at any time.</p>
${others ? `<p class="dim">Left out: ${n(others)} that need${others === 1 ? 's' : ''} another subtitle. Press Fix on those one by one.</p>` : ''}
${undone ? `<p class="dim">Left out: ${n(undone)} whose fix you undid before.</p>` : ''}
<p class="dim">The files under "Not sure" are never part of this.</p>
<div class="row">${button(`${total}:${q}`, 'fix-all-timing', `Fix all ${n(total)}`, back, 'primary')}<a class="btn" href="${esc(back)}">Cancel</a></div></div>`;
  return page({ title: 'subfill - fix all', tab: 'timing', body, v });
}

export function renderTiming(v: View, query: URLSearchParams): string {
  const filter = filterOf(query);
  const back = `/timing${query.size ? `?${query}` : ''}`;
  const search = `<div class="toolbar"><form class="row" method="get" action="/timing">${filter ? `<input type="hidden" name="f" value="${esc(filter)}">` : ''}<input type="search" name="q" value="${esc((query.get('q') ?? '').slice(0, 100))}" placeholder="Search titles"></form></div>`;
  const body = `${pageHeader('Timing', 'Arabic subtitles that are out of sync with their video. Nothing is changed until you press Fix, and a copy of the original is always kept.')}
${search}<div data-live="timing">${renderTimingBody(v, back)}</div>`;
  return page({ title: 'subfill - timing', tab: 'timing', body, v });
}
