// The timing check on made-up films: each way a subtitle goes wrong is told
// apart, one that is fine is left alone, and retiming puts it right.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { agreement, assess, keepsOrder, missingScenes, retimed, rewriteTimes, spansOf, type Kind, type Span } from '../src/timing.ts';
import { film, move, srt, translated } from './subs.ts';

const english = film(700);
const arabic = translated(english);

function fixes(broken: Span[], kind: Kind): ReturnType<typeof assess> {
  const a = assess(broken, english);
  assert.equal(a.kind, kind);
  const after = retimed(broken, a.plan);
  assert.equal(assess(after, english).kind, 'ok');
  const errors = after.map((s, i) => Math.abs(s.start - arabic[i].start)).sort((x, y) => x - y);
  assert.ok(errors[Math.floor(errors.length * 0.95)] < 0.4, `95% of lines land within 0.4 s, not ${errors[Math.floor(errors.length * 0.95)]}`);
  return a;
}

test('a subtitle that keeps time is left alone, over many films', () => {
  for (let seed = 1; seed <= 25; seed++) {
    const e = film(500, seed);
    assert.equal(assess(translated(e, seed + 100), e).kind, 'ok', `film ${seed}`);
  }
});

test('small differences nobody would notice are left alone', () => {
  assert.equal(assess(move(arabic, (t) => t + 0.4), english).kind, 'ok');
});

test('a shift either way is found, with its size and direction', () => {
  for (const by of [1, -1, 8.3, -8.3, 45]) {
    const a = fixes(move(arabic, (t) => t + by), 'shift');
    assert.ok(Math.abs(a.off.typical + by) < 0.15, `${by}: ${a.off.typical}`);
  }
});

test('a subtitle for another playback speed is found, shifted or not', () => {
  const slower = move(arabic, (t) => (t * 23.976) / 25);
  assert.ok(Math.abs(fixes(slower, 'speed').plan.scale - 25 / 23.976) < 1e-6);
  fixes(move(arabic, (t) => (t * 25) / 23.976 + 3), 'speed');
});

test('a gap that changes at each break is followed', () => {
  const broken = arabic.map((s, i) => {
    const by = i < 200 ? 0 : i < 400 ? -6 : -13;
    return { start: s.start + by, end: s.end + by };
  });
  assert.equal(fixes(broken, 'steps').plan.pieces.length >= 3, true);
});

test('a subtitle for a shorter cut needs another one, not retiming', () => {
  // Five minutes of the film are not in the Arabic's version of it.
  const [from, to] = [english[300].start, english[300].start + 300];
  const shorter = arabic.filter((s) => s.start < from || s.start > to).map((s) => (s.start > to ? { start: s.start - 85, end: s.end - 85 } : s));
  const a = assess(shorter, english);
  assert.equal(a.kind, 'cut');
  assert.ok(a.missing > 180);
});

test('lines left untranslated in a subtitle that keeps time are not another cut', () => {
  const [from, to] = [english[300].start, english[300].start + 400];
  assert.equal(assess(arabic.filter((s) => s.start < from || s.start > to), english).kind, 'ok');
});

test('a subtitle for another video matches nowhere', () => {
  for (let seed = 50; seed < 70; seed++) assert.equal(assess(translated(film(700, seed)), english).kind, 'mismatch', `film ${seed}`);
});

test('too few lines on either side is not judged', () => {
  assert.equal(assess(arabic.slice(0, 40), english).kind, 'short');
  assert.equal(assess(arabic, []).kind, 'short');
  assert.deepEqual(agreement([], []), { share: 0, offRun: 0 });
  assert.equal(missingScenes([], []), 0);
});

test('retiming changes the times and no other byte, whatever the encoding', () => {
  // Windows-1256 Arabic, a styled line, a position after the times, odd spacing.
  const bytes = Buffer.concat([
    Buffer.from('1\r\n00:00:10,000 --> 00:00:12,500  X1:40\r\n<i>'),
    Buffer.from([0xe3, 0xd1, 0xcd, 0xc8, 0xc7]),
    Buffer.from('</i>\r\n\r\n2\n0:00:13.5 --> 0:00:15.250\nline  \n\n\n'),
  ]);
  const text = bytes.toString('latin1');
  const out = rewriteTimes(text, retimed(spansOf(text), { scale: 1, pieces: [{ from: 0, offset: 2.25 }] }));
  assert.equal(out, text.replace('00:00:10,000 --> 00:00:12,500', '00:00:12,250 --> 00:00:14,750').replace('0:00:13.5 --> 0:00:15.250', '00:00:15,750 --> 00:00:17,500'));
  assert.throws(() => rewriteTimes(text, [{ start: 0, end: 1 }]), /more times/);
  assert.throws(() => rewriteTimes('', [{ start: 0, end: 1 }]), /fewer times/);
});

test('lines never land before zero, out of order, or on top of the next at a join', () => {
  const spans = spansOf(srt([{ start: 1, end: 2 }, { start: 10, end: 14 }, { start: 14.5, end: 16 }]));
  const out = retimed(spans, { scale: 1, pieces: [{ from: 0, offset: -5 }, { from: 2, offset: -7 }] });
  assert.equal(out[0].start, 0);
  assert.ok(out[0].end > out[0].start);
  assert.ok(out[1].end <= out[2].start && out[1].start < out[2].start);
  const crossed = retimed(spans, { scale: 1, pieces: [{ from: 0, offset: 0 }, { from: 2, offset: -20 }] });
  assert.ok(crossed[2].start >= crossed[1].start && crossed[2].end > crossed[2].start && crossed[1].end > crossed[1].start);
});

test('a credit typed out letter by letter does not make a good file look off', () => {
  const credit: Span[] = Array.from({ length: 130 }, (_, i) => ({ start: 300 + i * 0.1, end: 300.08 + i * 0.1 }));
  const withCredit = [...arabic, ...credit].sort((a, b) => a.start - b.start);
  assert.equal(assess(withCredit, english).kind, 'ok');
  assert.equal(assess(credit, english).kind, 'short');
});

test('retiming never carries lines past the ones after them', () => {
  // 36 lines split unlike the English ones there, whose rhythm happens to be
  // that of the lines a minute on: moving them there would leave the lines
  // after them behind.
  for (let seed = 1; seed <= 10; seed++) {
    const e = film(700, seed);
    const twin = e.slice(330, 366).map((s) => ({ start: s.start - 61.5, end: s.end - 61.5 }));
    const [from, to] = [twin[0].start, twin[35].end];
    const mixed = [...translated(e).filter((s) => s.end < from || s.start > to), ...twin].sort((x, y) => x.start - y.start);
    const out = retimed(mixed, assess(mixed, e).plan);
    out.forEach((s, i) => assert.ok(!i || s.start > out[i - 1].start - 1, `film ${seed}, line ${i}: ${out[i - 1]?.start} then ${s.start}`));
  }
});

test('an ending too far off to follow is not called fine', () => {
  for (let seed = 1; seed <= 10; seed++) {
    const e = film(700, seed);
    const from = e[Math.floor(e.length * 0.8)].start;
    const a = translated(e, seed + 50).map((s) => (s.start > from ? { start: s.start - 200, end: s.end - 200 } : s));
    assert.notEqual(assess(a, e).kind, 'ok', `film ${seed}`);
  }
});

test('a real episode timed a little loosely in one stretch is fine', () => {
  // Only the times of the two subtitles, no words.
  const real = JSON.parse(readFileSync(new URL('./loose.json', import.meta.url), 'utf8')) as Record<'arabic' | 'english', [number, number][]>;
  const spans = (rows: [number, number][]) => rows.map(([start, end]) => ({ start, end }));
  assert.equal(assess(spans(real.arabic), spans(real.english)).kind, 'ok');
});

test('the last tenth of a long film being far off is not called fine', () => {
  for (let seed = 1; seed <= 10; seed++) {
    const e = film(1300, seed);
    const from = e[Math.floor(e.length * 0.88)].start;
    const a = translated(e, seed + 50).map((s) => (s.start > from ? { start: s.start - 200, end: s.end - 200 } : s));
    assert.notEqual(assess(a, e).kind, 'ok', `film ${seed}`);
  }
});

test('Arabic lines where the English has none do not count against the file', () => {
  const quiet = english.filter((s) => s.start < english[200].start || s.start > english[330].start);
  assert.equal(assess(arabic, quiet).kind, 'ok');
});

test('a typed-out credit right where the gap changes stays in order', () => {
  for (let seed = 1; seed <= 30; seed++) {
    const e = film(700, seed);
    const a = translated(e, seed + 50);
    const at = a.findIndex((s, i) => i > 300 && a[i + 1].start - s.end > 4);
    // After the join the file is 12 s late; the credit sits in the join.
    const broken = a.map((s, i) => (i > at ? { start: s.start + 12, end: s.end + 12 } : s));
    const credit: Span[] = Array.from({ length: 100 }, (_, i) => ({ start: a[at].end + 0.1 + i * 0.12, end: a[at].end + 0.2 + i * 0.12 }));
    const file = [...broken, ...credit].sort((x, y) => x.start - y.start);
    const found = assess(file, e);
    const out = retimed(file, found.plan);
    assert.equal(found.kind, 'steps', `film ${seed}`);
    assert.ok(keepsOrder(file, out), `film ${seed}`);
    assert.ok(out.every((s) => s.end > s.start && s.start >= 0));
  }
});

test('keepsOrder sees a line carried back, and forgives a file that was never in order', () => {
  const at = (...t: number[]) => t.map((start) => ({ start, end: start + 1 }));
  assert.equal(keepsOrder(at(1, 2, 3), at(1, 5, 4)), false);
  assert.equal(keepsOrder(at(1, 5, 4), at(2, 6, 5)), true);
});
