// The sound check on made-up sound: loud while someone speaks, quiet otherwise.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { choosePieces, fits, FRAMES, judge, loudness, PIECE_SECONDS, whichFits, type Listen } from '../src/sound.ts';
import type { Span } from '../src/timing.ts';
import { film, move, random, translated } from './subs.ts';

const spoken = film(500, 3);

export function soundOf(speech: Span[], noise = 0.6): Listen {
  return async (_video, at, seconds) => {
    const r = random(at + 1);
    return Float32Array.from({ length: seconds * FRAMES }, (_, i) => {
      const t = at + i / FRAMES;
      return 3 + (speech.some((s) => s.start <= t && t < s.end) ? 1 : 0) + r() * noise;
    });
  };
}

test('the subtitle that fits the sound is told from the one that does not', async () => {
  const good = translated(spoken);
  const bad = move(good, (t) => t + 4);
  assert.equal((await whichFits('v', bad, spoken, soundOf(spoken))).verdict, 'english');
  // The other way round: the English file is the wrong one.
  assert.equal((await whichFits('v', good, move(spoken, (t) => t - 4), soundOf(spoken))).verdict, 'arabic');
});

test('sound that says nothing settles nothing', async () => {
  const bad = move(spoken, (t) => t + 4);
  assert.equal((await whichFits('v', bad, spoken, soundOf([]))).verdict, 'unclear');
  assert.equal((await whichFits('v', bad, spoken, async () => new Float32Array(0))).verdict, 'unclear');
  assert.equal(judge([], bad, spoken).verdict, 'unclear');
});

test('it listens to a few short pieces, inside the video, where the two disagree', () => {
  const pieces = choosePieces(move(spoken, (t) => t + 4), spoken);
  assert.ok(pieces.length >= 4 && pieces.length <= 6);
  for (const p of pieces) assert.ok(p >= 0 && p + PIECE_SECONDS <= spoken[spoken.length - 1].end + 5);
  assert.deepEqual(choosePieces(spoken, spoken), []);
});

test('a subtitle up all the time, or never, cannot be judged', () => {
  const loud = Float32Array.from({ length: 200 }, (_, i) => i % 7);
  assert.equal(fits({ at: 0, loud }, [{ start: 0, end: 10 }]), null);
  assert.equal(fits({ at: 0, loud }, []), null);
});

test('loudness follows the samples', () => {
  const pcm = Buffer.alloc(8000 * 2);
  for (let i = 4000; i < 8000; i++) pcm.writeInt16LE(i % 2 ? 8000 : -8000, i * 2);
  const l = loudness(pcm);
  assert.equal(l.length, FRAMES);
  assert.ok(l[FRAMES - 1] > l[0] + 4);
});
