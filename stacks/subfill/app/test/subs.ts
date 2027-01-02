// Made-up subtitles with the rhythm of real ones: a seeded random film, and
// an Arabic translation of it whose lines split a little differently.
import type { Span } from '../src/timing.ts';

export function random(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
}

export function film(lines: number, seed = 1, from = 60): Span[] {
  const r = random(seed);
  const out: Span[] = [];
  let t = from;
  for (let i = 0; i < lines; i++) {
    t += 0.3 + r() * r() * 9;
    const end = t + 0.8 + r() * 2.5;
    out.push({ start: t, end });
    t = end;
  }
  return out;
}

export function translated(english: Span[], seed = 7): Span[] {
  const r = random(seed);
  return english.filter(() => r() > 0.15).map((s) => ({ start: s.start + (r() - 0.5) * 0.2, end: s.end + (r() - 0.5) * 0.4 }));
}

export const move = (spans: Span[], f: (t: number) => number): Span[] => spans.map((s) => ({ start: f(s.start), end: f(s.end) }));

function stamp(t: number): string {
  const ms = Math.round(t * 1000);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600_000))}:${p(Math.floor(ms / 60_000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
}

export function srt(spans: Span[], text = (i: number) => `سطر رقم ${i}`): string {
  return `${spans.map((s, i) => `${i + 1}\r\n${stamp(s.start)} --> ${stamp(s.end)}\r\n${text(i + 1)}`).join('\r\n\r\n')}\r\n`;
}
