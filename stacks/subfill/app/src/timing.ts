// Whether an Arabic subtitle keeps time with its video, told by the English one
// beside it, and what would put it right. Pure arithmetic on cue times: no
// files, no network.
//
// Two translations of one film start most of their lines at the same moments,
// even when they split sentences differently. So for a stretch of lines, one
// offset makes far more starts meet than chance would. That offset is how far
// off the stretch is. One offset for the whole file is a shift; one that only
// works after stretching the times is a wrong speed (25 frames a second
// against 23.976); offsets that change partway are breaks cut differently.
// When no offsets explain most of the file, or whole scenes have no Arabic,
// it was made for another cut (or another video), and retiming cannot help.

export type Span = { start: number; end: number };
// Lines from `from` on (until the next piece) move by `offset` seconds, after
// every time is multiplied by the plan's scale.
export type Piece = { from: number; offset: number };
export type Plan = { scale: number; pieces: Piece[] };

export type Kind =
  | 'ok'
  // Retiming fixes these.
  | 'shift'
  | 'speed'
  | 'steps'
  // Retiming cannot fix these: it needs another subtitle.
  | 'cut'
  | 'mismatch'
  // Too few lines to tell.
  | 'short';

export const RETIMED: readonly Kind[] = ['shift', 'speed', 'steps'];
export const NEEDS_ANOTHER: readonly Kind[] = ['cut', 'mismatch'];

export type Assessment = {
  kind: Kind;
  plan: Plan;
  // The share of the file, in stretches of lines, that meets the English once
  // the plan is applied.
  coverage: number;
  // How far off the lines are now, in seconds: the middle one and the worst.
  off: { typical: number; worst: number };
  // Seconds of English dialogue, in runs of whole scenes, with no Arabic.
  missing: number;
};

// Fewer lines than this and a chance match looks like a real one.
export const MIN_LINES = 60;
// A line this far off is noticed.
const NOTICEABLE = 0.7;
// Lines judged together, and how far to look for their offset.
const STRETCH = 60;
const REACH = 90;
// What a change of offset must earn, in lines that meet: more for a big jump,
// which a short run of lines can match by chance.
const CHANGE_COST = 6;
const COST_PER_SECOND = 0.25;
// Lines shorter than this are a credit typed out letter by letter, or an
// animated sign. They say nothing about timing, and move with their neighbours.
const SHORTEST = 0.3;
// The share of stretches that must meet the English for retiming to be trusted,
// and to call a file in time.
const TRUSTED = 0.85;
// Another cut: more than this many seconds of scenes with no Arabic, and the
// lines after them moved by at least the second number. Scenes that were cut
// pull everything after them along; lines merely left untranslated do not.
const MISSING_CUT = 180;
const CUT_JUMP = 30;
// The speeds films and shows are found at, against each other.
const SCALES = [1, 25 / 23.976, 23.976 / 25, 25 / 24, 24 / 25, 1.001, 1 / 1.001];

const TIMING = /(\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})([ \t]*-->[ \t]*)(\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})/;

function seconds(h: string, m: string, s: string, ms: string): number {
  return Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms.padEnd(3, '0')) / 1000;
}

// The times in an SRT file, in file order.
export function spansOf(text: string): Span[] {
  const out: Span[] = [];
  for (const m of text.matchAll(new RegExp(TIMING, 'g'))) {
    out.push({ start: seconds(m[1], m[2], m[3], m[4]), end: seconds(m[6], m[7], m[8], m[9]) });
  }
  return out;
}

function stamp(t: number): string {
  const ms = Math.round(t * 1000);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600_000))}:${p(Math.floor(ms / 60_000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
}

// The times as the plan leaves them. A line never starts before zero, and one that ran
// up against the next still does not run into it where two pieces meet.
export function retimed(spans: Span[], plan: Plan): Span[] {
  let k = 0;
  const out = spans.map((s, i) => {
    while (k + 1 < plan.pieces.length && plan.pieces[k + 1].from <= i) k++;
    const move = (t: number) => Math.max(0, t * plan.scale + plan.pieces[k].offset);
    return { start: move(s.start), end: Math.max(move(s.end), move(s.start) + 0.001) };
  });
  for (const { from } of plan.pieces.slice(1)) {
    const next = out[from];
    if (!next || !from) continue;
    // Lines that would now start after the piece that follows them (a typed-out
    // credit at the join, mostly) are held at its start.
    for (let i = from - 1; i >= 0 && out[i].start > next.start && spans[i].start <= spans[i + 1].start; i--) {
      out[i] = { start: next.start, end: next.start + Math.max(0.001, spans[i].end - spans[i].start) };
    }
    const prev = out[from - 1];
    if (prev.end > next.start && spans[from - 1].end <= spans[from].start) prev.end = Math.max(prev.start + 0.001, next.start);
  }
  return out;
}

// Whether every line still starts no earlier than the one it followed before.
export function keepsOrder(before: Span[], after: Span[]): boolean {
  return after.every((s, i) => !i || before[i].start < before[i - 1].start || s.start >= after[i - 1].start - 1e-6);
}

// The file with new times and every other byte as it was. `text` is the file
// read as latin1, so a Windows-1256 file goes back out untouched too.
export function rewriteTimes(text: string, spans: Span[]): string {
  let i = 0;
  const out = text.replace(new RegExp(TIMING, 'g'), (...m: string[]) => {
    const s = spans[i++];
    if (!s) throw new Error('more times in the file than were worked out');
    return `${stamp(s.start)}${m[5]}${stamp(s.end)}`;
  });
  if (i !== spans.length) throw new Error('fewer times in the file than were worked out');
  return out;
}

// The index of the first value not below x.
function lowerBound(a: number[], x: number): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Seconds from t to the nearest of the sorted starts, signed.
function toNearest(starts: number[], t: number): number {
  const i = lowerBound(starts, t);
  const after = i < starts.length ? starts[i] - t : Infinity;
  const before = i > 0 ? starts[i - 1] - t : -Infinity;
  return after < -before ? after : before;
}

const BIN = 0.1;

// The offset at which most of `lines` meet an English start, and how far that
// stands above chance (in standard deviations).
function bestOffset(lines: number[], english: number[]): { offset: number; z: number } {
  const half = Math.round(REACH / BIN);
  const bins = new Float64Array(2 * half + 1);
  for (const t of lines) {
    for (let i = lowerBound(english, t - REACH); i < english.length && english[i] <= t + REACH; i++) {
      bins[Math.max(0, Math.min(2 * half, Math.round((english[i] - t) / BIN) + half))]++;
    }
  }
  let total = 0;
  for (const n of bins) total += n;
  const chance = (total / bins.length) * 5 || 1;
  let top = 0;
  let at = half;
  for (let i = 2; i < bins.length - 2; i++) {
    const n = bins[i - 2] + bins[i - 1] + bins[i] + bins[i + 1] + bins[i + 2];
    if (n > top || (n === top && Math.abs(i - half) < Math.abs(at - half))) {
      top = n;
      at = i;
    }
  }
  return { offset: (at - half) * BIN, z: (top - chance) / Math.sqrt(chance) };
}

// How well one line meets the English: 1 on the dot, 0 from half a second off.
const meets = (english: number[], t: number) => Math.max(0, 1 - Math.abs(toNearest(english, t)) / 0.5);

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return s.length ? s[s.length >> 1] : 0;
}

// The offsets that fit best along the file at one speed: every stretch
// proposes one, and the cheapest path through them pays for each change.
function fitAt(scale: number, arabic: number[], english: number[]): { score: number; plan: Plan } {
  const lines = arabic.map((t) => t * scale);
  const proposals = [0, bestOffset(lines, english).offset];
  for (let i = 0; i < lines.length; i += STRETCH / 2) {
    const part = lines.slice(i, i + STRETCH);
    if (part.length < STRETCH / 2) break;
    const b = bestOffset(part, english);
    if (b.z >= 4) proposals.push(b.offset);
  }
  const offsets: number[] = [];
  for (const o of proposals.sort((a, b) => a - b)) if (!offsets.length || o - offsets[offsets.length - 1] > 0.15) offsets.push(o);

  const cost = offsets.map((a) => offsets.map((b) => (a === b ? 0 : CHANGE_COST + COST_PER_SECOND * Math.abs(a - b))));
  let totals = offsets.map(() => 0);
  const from: Int16Array[] = [];
  lines.forEach((t, i) => {
    const gap = i ? Math.max(0, t - lines[i - 1]) : Infinity;
    const back = new Int16Array(offsets.length);
    totals = totals.map((stay, k) => {
      let top = stay;
      back[k] = k;
      for (let j = 0; j < offsets.length; j++) {
        // Lines keep their order: a change may not carry this one back past
        // the one before it.
        if (totals[j] - cost[j][k] > top && gap + offsets[k] - offsets[j] >= -0.5) {
          top = totals[j] - cost[j][k];
          back[k] = j;
        }
      }
      return top + meets(english, t + offsets[k]);
    });
    from.push(back);
  });
  let k = totals.indexOf(Math.max(...totals));
  const score = totals[k];
  const chosen = new Array<number>(lines.length);
  for (let i = lines.length - 1; i >= 0; i--) {
    chosen[i] = k;
    k = from[i][k];
  }
  const pieces: Piece[] = [];
  chosen.forEach((c, i) => {
    if (!i || c !== chosen[i - 1]) pieces.push({ from: i, offset: offsets[c] });
  });
  // The bins are coarse: settle each piece on the middle of what is left.
  pieces.forEach((p, n) => {
    const part = lines.slice(p.from, pieces[n + 1]?.from ?? lines.length);
    const left = part.map((t) => toNearest(english, t + p.offset)).filter((d) => Math.abs(d) < 0.5);
    if (left.length >= 5) p.offset = Math.round((p.offset + median(left)) * 1000) / 1000;
  });
  return { score, plan: { scale, pieces } };
}

// How the stretches of the file meet the English: the share that do, and the
// longest run of them that does not. They overlap by half, so a part that is
// off cannot hide across two of them.
export function agreement(arabic: number[], english: number[]): { share: number; offRun: number } {
  let [met, off, silent, run, offRun] = [0, 0, 0, 0, 0];
  for (let i = 0; i < arabic.length; i += STRETCH / 2) {
    const part = arabic.slice(i, i + STRETCH);
    if (part.length < STRETCH / 2 || (i && part.length === STRETCH / 2)) break;
    const lo = Math.min(...part) - 30;
    const hi = Math.max(...part) + 30;
    const near = lowerBound(english, hi) - lowerBound(english, lo);
    // The English has next to nothing there: that says nothing of the Arabic.
    if (near < part.length / 5) {
      silent++;
      continue;
    }
    const density = near / (hi - lo);
    const gaps = part.map((t) => Math.abs(toNearest(english, t)));
    // The chance that a line lands within a quarter second of some start, and
    // how far from one it would be by chance.
    const p = Math.min(0.9, 1 - Math.exp(-density * 0.5));
    const hits = gaps.filter((d) => d <= 0.25).length;
    const usual = Math.LN2 / (2 * density);
    const exact = (hits - part.length * p) / Math.sqrt(part.length * p * (1 - p)) >= 3;
    // Timed more loosely than the English, but by less than anyone notices.
    const loose = median(gaps) <= Math.min(NOTICEABLE, usual * 0.7);
    if (exact || loose) {
      met++;
      run = 0;
    } else {
      off++;
      offRun = Math.max(offRun, ++run);
    }
  }
  return { share: silent > met + off ? 0 : met / (met + off || 1), offRun };
}

// Seconds of English dialogue with no Arabic near it, counting only runs long
// enough to be scenes: a song or a sign left untranslated is not a cut.
export function missingScenes(arabic: Span[], english: Span[]): number {
  const starts = arabic.map((s) => s.start).sort((a, b) => a - b);
  let total = 0;
  let run: Span[] = [];
  const close = () => {
    const long = run.length ? run[run.length - 1].end - run[0].start : 0;
    if (run.length >= 8 && long >= 45) total += long;
    run = [];
  };
  for (const e of english) {
    const i = lowerBound(starts, e.start - 4);
    if (i < starts.length && starts[i] <= e.end + 4) close();
    else run.push(e);
  }
  close();
  return total;
}

export function assess(arabic: Span[], english: Span[]): Assessment {
  const none: Plan = { scale: 1, pieces: [{ from: 0, offset: 0 }] };
  // The lines judged, and where each is in the file.
  const at = arabic.flatMap((s, i) => (s.end - s.start >= SHORTEST ? [i] : []));
  const lines = at.map((i) => arabic[i].start);
  const starts = english
    .filter((s) => s.end - s.start >= SHORTEST)
    .map((s) => s.start)
    .sort((a, b) => a - b);
  if (lines.length < MIN_LINES || starts.length < MIN_LINES) {
    return { kind: 'short', plan: none, coverage: 0, off: { typical: 0, worst: 0 }, missing: 0 };
  }
  let best = fitAt(1, lines, starts);
  for (const scale of SCALES.slice(1)) {
    const fit = fitAt(scale, lines, starts);
    // Another speed has to earn it: at the right one it wins by far.
    if (fit.score > best.score + Math.max(CHANGE_COST, lines.length * 0.03)) best = fit;
  }
  const plan: Plan = { scale: best.plan.scale, pieces: best.plan.pieces.map((p) => ({ ...p, from: p.from ? at[p.from] : 0 })) };
  const moved = retimed(arabic, plan);
  const { share: coverage, offRun } = agreement(
    at.map((i) => moved[i].start),
    starts,
  );
  const offs = at.map((i) => moved[i].start - arabic[i].start);
  const sizes = offs.map(Math.abs).sort((a, b) => a - b);
  const off = { typical: median(offs), worst: sizes[Math.floor(sizes.length * 0.98)] };
  const missing = missingScenes(moved, english);
  const pieces = plan.pieces.map((p) => p.offset);
  const jump = Math.max(...pieces) - Math.min(...pieces);
  const noticed = sizes.filter((d) => d > NOTICEABLE).length;
  const kind = ((): Kind => {
    // Three in a row (120 lines) are minutes of the film, however long it is.
    if (coverage < TRUSTED || offRun >= 3) return 'mismatch';
    if (noticed < Math.max(15, lines.length * 0.05)) return 'ok';
    if (missing > MISSING_CUT && jump >= CUT_JUMP) return 'cut';
    if (plan.scale !== 1) return 'speed';
    return plan.pieces.length > 1 ? 'steps' : 'shift';
  })();
  return { kind, plan, coverage, off, missing };
}
