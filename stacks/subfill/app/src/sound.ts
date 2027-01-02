// Which of two subtitles fits what is heard. The English one says how far off
// the Arabic is, but it may be the wrong one itself, so before a file is
// called off, a few minutes of the video's sound settle it: people speak while
// a subtitle that fits is up, and less so while it is not.
//
// Only short pieces of the sound are read, so a long film costs seconds and
// not a full read of the disk. Nothing is written.
import { spawn } from 'node:child_process';
import { Unavailable } from './errors.ts';
import type { Span } from './timing.ts';

const RATE = 8000;
// Loudness is measured this many times a second.
export const FRAMES = 20;
export const PIECE_SECONDS = 150;
const PIECES = 6;
// How much better one subtitle must fit than the other to say which is right,
// in standard deviations of the loudness.
const CLEAR = 0.12;

export type Heard = { at: number; loud: Float32Array };
export type Listen = (video: string, at: number, seconds: number) => Promise<Float32Array>;
export type SoundVerdict = 'english' | 'arabic' | 'unclear';

// Loudness of the voice band, frame by frame, from raw 16-bit samples.
export function loudness(pcm: Buffer): Float32Array {
  const size = RATE / FRAMES;
  const out = new Float32Array(Math.floor(pcm.length / 2 / size));
  for (let f = 0; f < out.length; f++) {
    let sum = 0;
    for (let i = f * size; i < (f + 1) * size; i++) {
      const v = pcm.readInt16LE(i * 2);
      sum += v * v;
    }
    out[f] = Math.log10(sum / size + 100);
  }
  return out;
}

export const listen: Listen = (video, at, seconds) =>
  new Promise((resolve, reject) => {
    // nice: this is never urgent, and films play from the same machine.
    const args = ['-n', '19', 'ffmpeg', '-v', 'error', '-nostdin', '-threads', '1', '-ss', String(at), '-t', String(seconds), '-i', video];
    args.push('-map', '0:a:0', '-ac', '1', '-ar', String(RATE), '-af', 'highpass=f=250,lowpass=f=3400', '-f', 's16le', '-');
    const child = spawn('nice', args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 3 * 60_000, killSignal: 'SIGKILL' });
    const chunks: Buffer[] = [];
    let problem = '';
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.stderr.on('data', (c: Buffer) => (problem = (problem + c.toString()).slice(-500)));
    child.on('error', (err) => reject(new Unavailable(`the sound cannot be read: ${err.message}`)));
    child.on('close', (code) => {
      if (code === 0) resolve(loudness(Buffer.concat(chunks)));
      else reject(new Error(`could not read the sound: ${problem.trim().split('\n').pop() || `ffmpeg stopped (${code})`}`));
    });
  });

// Where to listen: pieces spread over the video, each where the two subtitles
// disagree most about when someone speaks.
export function choosePieces(arabic: Span[], english: Span[]): number[] {
  const end = Math.max(...arabic.map((s) => s.end), ...english.map((s) => s.end));
  const mask = (spans: Span[]) => {
    const m = new Uint8Array(Math.ceil(end) + 2);
    for (const s of spans) m.fill(1, Math.round(s.start), Math.max(Math.round(s.start) + 1, Math.round(s.end)));
    return m;
  };
  const a = mask(arabic);
  const e = mask(english);
  const slot = end / PIECES;
  const out: number[] = [];
  for (let p = 0; p < PIECES; p++) {
    let best = -1;
    let at = p * slot;
    for (let t = Math.ceil(p * slot); t + PIECE_SECONDS <= Math.min(end, (p + 1) * slot + PIECE_SECONDS / 2); t += 30) {
      let differ = 0;
      for (let i = t; i < t + PIECE_SECONDS; i++) if (a[i] !== e[i]) differ++;
      if (differ > best) {
        best = differ;
        at = t;
      }
    }
    if (best > 0) out.push(at);
  }
  return out;
}

// How much louder it is while the subtitle is up than while it is not, in
// standard deviations. null when it is up all the time, or never.
export function fits(heard: Heard, spans: Span[]): number | null {
  const n = heard.loud.length;
  const up = new Uint8Array(n);
  for (const s of spans) {
    const from = Math.round((s.start - heard.at) * FRAMES);
    const to = Math.round((s.end - heard.at) * FRAMES);
    if (to > 0 && from < n) up.fill(1, Math.max(0, from), Math.min(n, to));
  }
  let [inSum, inN, sum, squares] = [0, 0, 0, 0];
  for (let i = 0; i < n; i++) {
    sum += heard.loud[i];
    squares += heard.loud[i] ** 2;
    if (up[i]) {
      inSum += heard.loud[i];
      inN++;
    }
  }
  const outN = n - inN;
  if (inN < n * 0.05 || outN < n * 0.05) return null;
  const sd = Math.sqrt(Math.max(0, squares / n - (sum / n) ** 2));
  return sd > 0.01 ? (inSum / inN - (sum - inSum) / outN) / sd : null;
}

export function judge(heard: Heard[], arabic: Span[], english: Span[]): { verdict: SoundVerdict; arabic: number; english: number } {
  let [a, e, n] = [0, 0, 0];
  for (const h of heard) {
    const fa = fits(h, arabic);
    const fe = fits(h, english);
    if (fa === null || fe === null) continue;
    a += fa;
    e += fe;
    n++;
  }
  if (n < 2) return { verdict: 'unclear', arabic: 0, english: 0 };
  a /= n;
  e /= n;
  const verdict = e - a >= CLEAR && e > CLEAR ? 'english' : a - e >= CLEAR && a > CLEAR ? 'arabic' : 'unclear';
  return { verdict, arabic: a, english: e };
}

export async function whichFits(video: string, arabic: Span[], english: Span[], hear: Listen = listen): Promise<ReturnType<typeof judge>> {
  const heard: Heard[] = [];
  for (const at of choosePieces(arabic, english)) heard.push({ at, loud: await hear(video, at, PIECE_SECONDS) });
  return judge(heard, arabic, english);
}
