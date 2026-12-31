// The timing check on made-up films: each way a subtitle goes wrong is told
// apart, one that is fine is left alone, and retiming puts it right.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agreement, assess, missingScenes, retimed, rewriteTimes, spansOf, type Kind, type Span } from '../src/timing.ts';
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
  assert.equal(agreement([], []), 0);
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
  assert.ok(crossed[2].start > crossed[1].start && crossed[2].end > crossed[2].start && crossed[1].end > crossed[1].start);
});
