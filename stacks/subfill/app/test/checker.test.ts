// The checker on files in a temp folder: what it lists, what Fix does to the
// file and beside it, what Undo puts back, and what is left after a crash.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { Candidate, Job, Subtitle } from '../src/bazarr.ts';
import { Checker, fitted, rank } from '../src/checker.ts';
import { Unavailable } from '../src/errors.ts';
import { LibraryStore } from '../src/library.ts';
import type { Listen } from '../src/sound.ts';
import { Store } from '../src/store.ts';
import type { Span } from '../src/timing.ts';
import { TimingStore } from '../src/timingStore.ts';
import { mediaDir } from './helpers.ts';
import { soundOf } from './sound.test.ts';
import { film, move, srt, translated } from './subs.ts';

const english = film(500, 3);
const arabic = translated(english);
const late = move(arabic, (t) => t + 5);
const other = translated(film(500, 77));

type Beside = { ar: Span[] | string; hi?: string; en?: Span[] | null };

class FakeBazarr {
  found: Candidate[] = [];
  // What each candidate id writes, and under which name; null writes nothing.
  files = new Map<string, { name: string; body: string } | null>();
  fetched: string[] = [];
  rescans = 0;
  list: Job[] = [{ id: 4, name: 'Syncing something else', status: 'running' }];
  onDownload: (id: string) => void = () => undefined;
  dir = '';
  async search() {
    return this.found;
  }
  async download(_t: unknown, c: Candidate) {
    this.fetched.push(c.id);
    this.list.push({ id: this.list.length + 4, name: 'Manually downloading Subtitles', status: 'running' });
    this.onDownload(c.id);
  }
  // The job finishes at the second look, and only then is the file there.
  private looks = 0;
  async jobs() {
    const mine = this.list.find((j) => j.name.startsWith('Manually') && j.status === 'running');
    if (mine && ++this.looks % 2 === 0) {
      mine.status = 'completed';
      const f = this.files.get(this.fetched[this.fetched.length - 1]);
      if (f) writeFileSync(path.join(this.dir, f.name), f.body);
    }
    return this.list.map((j) => ({ ...j }));
  }
  async rescan() {
    this.rescans++;
  }
  offer(id: string, body: string | null, name = 'Film.ar.srt', releases: string[] = []) {
    this.found.push({ id, provider: 'subs.example', hi: false, originalFormat: false, score: 90 - this.found.length, releases });
    this.files.set(id, body === null ? null : { name, body });
  }
}

function setup(beside: Beside, hear: Listen = soundOf(english)) {
  const root = mediaDir();
  const dir = path.join(root, 'movies', 'Film');
  mkdirSync(dir, { recursive: true });
  const at = (name: string) => path.join(dir, name);
  writeFileSync(at('Film.mkv'), 'video');
  writeFileSync(at('Film.ar.srt'), typeof beside.ar === 'string' ? beside.ar : srt(beside.ar));
  const subs: Subtitle[] = [{ code2: 'ar', path: at('Film.ar.srt'), forced: false, hi: false }];
  if (beside.en !== null) {
    writeFileSync(at('Film.en.srt'), srt(beside.en ?? english, (i) => `Line ${i}`));
    subs.push({ code2: 'en', path: at('Film.en.srt'), forced: false, hi: false });
  }
  if (beside.hi) {
    writeFileSync(at('Film.ar.hi.srt'), beside.hi);
    subs.push({ code2: 'ar', path: at('Film.ar.hi.srt'), forced: false, hi: true });
  }
  const store = new Store(':memory:');
  const library = new LibraryStore(store.db);
  const entry = { key: 'movie:5', kind: 'movie' as const, id: 5, seriesId: null, season: null, episode: null, title: 'Film (2007)', path: at('Film.mkv'), subtitles: subs, missing: [] };
  library.replace({ series: [], entries: [entry] }, 'ar');
  const timing = new TimingStore(store.db);
  const bazarr = new FakeBazarr();
  bazarr.dir = dir;
  const make = () => new Checker({ store, timing, library, bazarr, hear, config: { mediaRoot: root, target: 'ar', sourceLanguages: ['en'], pollMs: 1, jobTimeoutMs: 300 } });
  const checker = make();
  const look = async () => {
    await checker.pass();
    while (await checker.soundNext());
    return timing.byPath(at('Film.ar.srt'))!;
  };
  const read = (name: string) => readFileSync(at(name), 'utf8');
  return { root, dir, at, store, library, entry, timing, bazarr, checker, make, look, read };
}

test('a subtitle that keeps time is not listed, and the sound is never read for it', async () => {
  const s = setup({ ar: arabic }, async () => assert.fail('the sound was read'));
  assert.equal((await s.look()).state, 'ok');
  assert.match(s.checker.requestFix(1)!, /nothing to fix/);
});

test('one that is late is listed, and nothing is changed until Fix is pressed', async () => {
  const s = setup({ ar: late });
  const before = s.read('Film.ar.srt');
  const c = await s.look();
  assert.equal(c.state, 'bad');
  assert.equal(c.found.kind, 'shift');
  assert.equal(c.title, 'Film (2007)');
  assert.equal(await s.checker.fixNext(), false);
  assert.equal(s.read('Film.ar.srt'), before);
  assert.deepEqual(readdirSync(s.dir).sort(), ['Film.ar.srt', 'Film.en.srt', 'Film.mkv']);
  assert.equal(existsSync(path.join(s.root, 'backups')), false);
});

test('when the sound fits the Arabic, the English is the wrong one and Fix is refused', async () => {
  const s = setup({ ar: arabic, en: move(english, (t) => t + 5) });
  const c = await s.look();
  assert.equal(c.state, 'english_off');
  assert.match(s.checker.requestFix(c.id)!, /nothing to fix/);
});

test('sound that settles nothing, or cannot be read, leaves it as not sure', async () => {
  assert.equal((await setup({ ar: late }, soundOf([])).look()).state, 'unsure');
  const c = await setup({ ar: late }, async () => Promise.reject(new Error('no such stream'))).look();
  assert.deepEqual([c.state, c.note], ['unsure', 'no such stream']);
  // ffmpeg missing says nothing about the file: it waits.
  assert.equal((await setup({ ar: late }, async () => Promise.reject(new Unavailable('no ffmpeg'))).look()).state, 'suspect');
});

test('Fix moves the times, keeps the words, keeps a copy, and the file then keeps time', async () => {
  const s = setup({ ar: late });
  const before = s.read('Film.ar.srt');
  const c = await s.look();
  assert.equal(s.checker.requestFix(c.id), null);
  assert.match(s.checker.requestFix(c.id)!, /already being fixed/);
  assert.equal(await s.checker.fixNext(), true);
  assert.equal(await s.checker.fixNext(), false);
  const after = s.read('Film.ar.srt');
  const words = (t: string) => t.replace(/^.*-->.*$/gm, '');
  assert.notEqual(after, before);
  assert.equal(words(after), words(before));
  const [fix] = s.timing.fixes('fixed', 5).fixes;
  assert.equal(readFileSync(fix.kept[0].backup, 'utf8'), before);
  assert.ok(fix.kept[0].backup.startsWith(path.join(s.root, 'backups', 'subfill-timing')));
  assert.equal(s.timing.byPath(c.path)!.state, 'ok');
  assert.equal((await s.look()).state, 'ok');
  assert.equal(readdirSync(s.dir).some((f) => f.endsWith('.part')), false);

  // Undo puts back every byte, once, and the file is listed again.
  assert.equal(await s.checker.undo(fix.id), null);
  assert.equal(s.read('Film.ar.srt'), before);
  assert.match((await s.checker.undo(fix.id))!, /no fix to undo/);
  assert.equal((await s.look()).state, 'bad');
});

test('Undo refuses when the file has changed since, or the copy is damaged', async () => {
  const s = setup({ ar: late });
  s.checker.requestFix((await s.look()).id);
  await s.checker.fixNext();
  const [fix] = s.timing.fixes('fixed', 5).fixes;
  const fixed = s.read('Film.ar.srt');
  writeFileSync(s.at('Film.ar.srt'), 'a newer subtitle');
  assert.match((await s.checker.undo(fix.id))!, /changed since/);
  assert.equal(s.read('Film.ar.srt'), 'a newer subtitle');
  writeFileSync(s.at('Film.ar.srt'), fixed);
  writeFileSync(fix.kept[0].backup, 'damaged');
  assert.match((await s.checker.undo(fix.id))!, /damaged/);
  assert.equal(s.read('Film.ar.srt'), fixed);
});

test('Fix refuses a file that changed after it was checked, and checks it again', async () => {
  const s = setup({ ar: late });
  const c = await s.look();
  s.checker.requestFix(c.id);
  writeFileSync(s.at('Film.ar.srt'), srt(arabic));
  await s.checker.fixNext();
  assert.equal(s.read('Film.ar.srt'), srt(arabic));
  assert.equal(s.timing.fixes('fixed', 5).total, 0);
  assert.equal((await s.look()).state, 'ok');
});

test('one for another video is replaced by the first other subtitle that fits, retimed if needed', async () => {
  const s = setup({ ar: other, hi: 'a second Arabic file, which is fine' });
  const before = s.read('Film.ar.srt');
  const c = await s.look();
  assert.equal(c.found.kind, 'mismatch');
  s.bazarr.offer('wrong', srt(translated(film(500, 90))));
  s.bazarr.offer('nothing', null);
  s.bazarr.offer('english', srt(arabic, (i) => `Not Arabic ${i}`));
  // Bazarr may save over the other Arabic file too.
  s.bazarr.offer('fits', srt(late), 'Film.ar.hi.srt');
  s.bazarr.offer('never tried', srt(arabic));
  s.checker.requestFix(c.id);
  await s.checker.fixNext();
  assert.deepEqual(s.bazarr.fetched, ['wrong', 'nothing', 'english', 'fits']);
  assert.equal(s.timing.byPath(c.path)!.state, 'ok');
  assert.equal(s.read('Film.ar.hi.srt'), 'a second Arabic file, which is fine');
  assert.equal(s.bazarr.rescans, 1);
  const [fix] = s.timing.fixes('fixed', 5).fixes;
  assert.match(fix.what!, /subs\.example/);
  assert.equal(await s.checker.undo(fix.id), null);
  assert.equal(s.read('Film.ar.srt'), before);
});

test('when none fits, everything is as it was, and the row says so', async () => {
  const s = setup({ ar: other });
  const before = s.read('Film.ar.srt');
  const c = await s.look();
  for (let i = 0; i < 8; i++) s.bazarr.offer(`wrong${i}`, srt(translated(film(500, 90 + i))), i % 2 ? 'Film.ar.srt' : 'Film.ar.hi.srt');
  s.checker.requestFix(c.id);
  await s.checker.fixNext();
  assert.equal(s.bazarr.fetched.length, 5);
  assert.equal(s.read('Film.ar.srt'), before);
  assert.equal(existsSync(s.at('Film.ar.hi.srt')), false);
  const row = s.timing.byPath(c.path)!;
  assert.deepEqual([row.state, row.note], ['bad', 'Not fixed: tried 5 other Arabic subtitles, and none fits this video']);
  assert.equal(s.checker.requestFix(c.id), null);
});

test('a Bazarr that never finishes, or is down, leaves the original in place', async () => {
  const s = setup({ ar: other });
  const before = s.read('Film.ar.srt');
  const c = await s.look();
  s.bazarr.offer('slow', srt(arabic));
  s.bazarr.jobs = async () => [{ id: 9, name: 'Syncing Film.ar.srt', status: s.bazarr.fetched.length ? 'running' : 'completed' }, { id: 10 + s.bazarr.fetched.length, name: 'Syncing /x/Film.ar.srt', status: 'running' }];
  s.bazarr.onDownload = () => writeFileSync(s.at('Film.ar.srt'), 'half written');
  s.checker.requestFix(c.id);
  await s.checker.fixNext();
  assert.match(s.timing.byPath(c.path)!.note!, /took too long/);
  assert.equal(s.read('Film.ar.srt'), before);
  s.bazarr.search = async () => Promise.reject(new Error('Bazarr unreachable'));
  s.checker.requestFix(c.id);
  await s.checker.fixNext();
  assert.match(s.timing.byPath(c.path)!.note!, /unreachable/);
  assert.equal(s.read('Film.ar.srt'), before);
});

test('a fix cut off by a restart is put back at the next start, extra files moved aside', async () => {
  const s = setup({ ar: other });
  const before = s.read('Film.ar.srt');
  const c = await s.look();
  s.bazarr.offer('any', srt(arabic));
  s.checker.requestFix(c.id);
  // The process dies here: nothing after this line of the fix ever runs.
  await new Promise<void>((dead) => {
    s.bazarr.onDownload = () => {
      writeFileSync(s.at('Film.ar.srt'), 'left by Bazarr');
      writeFileSync(s.at('Film.ar.hi.srt'), 'left by Bazarr too');
      dead();
      s.bazarr.jobs = () => new Promise(() => undefined);
    };
    void s.checker.fixNext();
  });
  assert.equal(s.timing.byPath(c.path)!.state, 'fixing');
  await s.make().recover();
  assert.equal(s.read('Film.ar.srt'), before);
  assert.equal(existsSync(s.at('Film.ar.hi.srt')), false);
  const row = s.timing.byPath(c.path)!;
  assert.equal(row.state, 'bad');
  assert.match(row.note!, /restarted/);
  assert.equal(s.timing.fixes('working', 5).total, 0);
});

test('a fix that fails on one listed as not sure leaves it as not sure', async () => {
  const s = setup({ ar: other }, soundOf([]));
  const c = await s.look();
  assert.equal(c.state, 'unsure');
  s.checker.requestFix(c.id);
  await s.checker.fixNext();
  const row = s.timing.byPath(c.path)!;
  assert.deepEqual([row.state, row.note], ['unsure', 'Not fixed: no other Arabic subtitle was found for it']);
});

test('files with no English beside them are counted, not judged', async () => {
  const s = setup({ ar: late, en: null });
  await s.checker.pass();
  assert.equal(s.timing.byPath(s.at('Film.ar.srt')), undefined);
  assert.deepEqual([s.timing.totals()!.arabic, s.timing.totals()!.unchecked], [1, 1]);
});

test('findings are kept while Bazarr cannot be read, and forgotten once it drops the file', async () => {
  const s = setup({ ar: late });
  const c = await s.look();
  await s.library.refresh(async () => Promise.reject(new Error('down')), 'ar');
  await s.checker.pass();
  assert.ok(s.timing.byPath(c.path));
  // A disk that is away for a moment is not a file that is gone.
  unlinkSync(s.at('Film.mkv'));
  await s.checker.pass();
  assert.ok(s.timing.byPath(c.path));
  s.library.replace({ series: [], entries: [{ ...s.entry, subtitles: [{ code2: 'ar', path: s.at('New.ar.srt'), forced: false, hi: false }] }] }, 'ar');
  await s.checker.pass();
  assert.equal(s.timing.byPath(c.path), undefined);
});

test('a file outside the media folder is never read or fixed', async () => {
  const s = setup({ ar: late });
  const c = await s.look();
  const outside = path.join(mediaDir(), 'x.ar.srt');
  writeFileSync(outside, srt(late));
  s.store.db.prepare('UPDATE timing_checks SET path = ? WHERE id = ?').run(outside, c.id);
  s.checker.requestFix(c.id);
  await s.checker.fixNext();
  assert.equal(readFileSync(outside, 'utf8'), srt(late));
  assert.match(s.timing.byPath(outside)!.note!, /outside the media folder/);
});

test('the loop checks after a library read, runs a pressed Fix, and stops', async () => {
  const s = setup({ ar: late });
  const running = s.checker.run();
  const until = async (f: () => boolean) => {
    for (let i = 0; i < 500 && !f(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(f());
  };
  s.checker.libraryRead();
  await until(() => s.timing.counts().bad === 1);
  assert.equal(s.checker.requestFix(s.timing.next('bad')!.id), null);
  await until(() => s.timing.counts().ok === 1);
  s.checker.stop();
  await running;
});

test('the fixed file keeps its permissions', async () => {
  const s = setup({ ar: late });
  const mode = statSync(s.at('Film.ar.srt')).mode;
  s.checker.requestFix((await s.look()).id);
  await s.checker.fixNext();
  assert.equal(statSync(s.at('Film.ar.srt')).mode, mode);
});

test('subtitles naming the video\'s own cut are tried first, the other cut last', () => {
  const c = (id: string, score: number, ...releases: string[]): Candidate => ({ id, provider: 'p', hi: false, originalFormat: false, score, releases });
  const all = [c('theatrical', 99, 'Film.2007.Theatrical.1080p'), c('plain', 80, 'Film.2007'), c('unrated', 50, 'Film.2007.UNRATED.BluRay')];
  assert.deepEqual(rank(all, '/m/Film.2007.Extended.mkv').map((x) => x.id), ['unrated', 'plain', 'theatrical']);
  assert.deepEqual(rank(all, '/m/Film.2007.mkv').map((x) => x.id), ['theatrical', 'plain', 'unrated']);
});

test('a subtitle that is right but in another language does not fit', () => {
  assert.equal(fitted(Buffer.from(srt(arabic, () => 'Hello')), english), null);
  assert.ok(fitted(Buffer.from(srt(arabic)), english));
});
