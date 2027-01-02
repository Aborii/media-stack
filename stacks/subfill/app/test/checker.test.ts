// The checker on files in a temp folder: what it lists, what Fix does to the
// file and beside it, what Undo puts back, and what is left after a crash.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { Candidate, Job, Rules, Subtitle } from '../src/bazarr.ts';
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

// `name` is the Arabic file's own name, when it is not Film.ar.srt.
type Beside = { ar: Span[] | string; hi?: string; en?: Span[] | null; name?: string };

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
  settings: Rules = { upgradeDays: 30, upgradesManual: false, savesElsewhere: false };
  async rules() {
    return this.settings;
  }
  automatic: number | null = null;
  async lastAutomatic() {
    return this.automatic;
  }
  offer(id: string, body: string | null, name = 'Film.ar.srt', releases: string[] = []) {
    this.found.push({ id, provider: 'subs.example', url: `https://subs.example/${id}`, hi: false, originalFormat: false, score: 90 - this.found.length, releases });
    this.files.set(id, body === null ? null : { name, body });
  }
}

function setup(beside: Beside, hear: Listen = soundOf(english)) {
  const root = mediaDir();
  const dir = path.join(root, 'movies', 'Film');
  mkdirSync(dir, { recursive: true });
  const at = (name: string) => path.join(dir, name);
  writeFileSync(at('Film.mkv'), 'video');
  const own = at(beside.name ?? 'Film.ar.srt');
  writeFileSync(own, typeof beside.ar === 'string' ? beside.ar : srt(beside.ar));
  const subs: Subtitle[] = [{ code2: 'ar', path: own, forced: false, hi: false }];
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
    return timing.byPath(own)!;
  };
  const read = (name: string) => readFileSync(at(name), 'utf8');
  // Presses Fix on a finding and runs it to its end.
  const fix = async (c: { id: number }, by = checker) => {
    assert.equal(by.requestFix(c.id), null);
    await by.fixNext();
  };
  return { fix, root, dir, at, store, library, entry, timing, bazarr, checker, make, look, read };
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

test('sound that settles nothing leaves it as not sure', async () => {
  assert.equal((await setup({ ar: late }, soundOf([])).look()).state, 'unsure');
});

test('sound or files that could not be read are no answer: tried again later, then settled', async () => {
  let away = true;
  const s = setup({ ar: late }, async (...a) => (away ? Promise.reject(new Error('Input/output error')) : soundOf(english)(...a)));
  const c = await s.look();
  assert.deepEqual([c.state, c.tries, s.timing.unheard()], ['suspect', 1, 1]);
  assert.match(s.checker.requestFix(c.id)!, /nothing to fix/);
  // Not before its time, and not in a loop.
  assert.equal(await s.checker.soundNext(), false);
  s.store.db.prepare('UPDATE timing_checks SET retry_at = 0').run();
  away = false;
  // The disk away takes the files too.
  const kept = s.read('Film.en.srt');
  unlinkSync(s.at('Film.en.srt'));
  assert.equal(await s.checker.soundNext(), true);
  assert.equal(s.timing.byPath(c.path)!.state, 'suspect');
  writeFileSync(s.at('Film.en.srt'), kept);
  s.store.db.prepare('UPDATE timing_checks SET retry_at = 0').run();
  await s.checker.soundNext();
  assert.equal(s.timing.byPath(c.path)!.state, 'bad');
  // ffmpeg missing says nothing about any file: it does not count as a try.
  const none = await setup({ ar: late }, async () => Promise.reject(new Unavailable('no ffmpeg'))).look();
  assert.deepEqual([none.state, none.tries], ['suspect', 0]);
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
  assert.deepEqual([row.state, row.note], ['bad', 'Not fixed: tried 5 other Arabic subtitles, and none fits this video. Press Fix again to try others']);
  assert.equal(s.checker.requestFix(c.id), null);
});

const BUSY: Job = { id: 9, name: 'Syncing /data/movies/Film/Film.ar.srt', status: 'running' };

test('a Bazarr that is down leaves the original in place', async () => {
  const s = setup({ ar: other });
  const before = s.read('Film.ar.srt');
  const c = await s.look();
  s.bazarr.search = async () => Promise.reject(new Error('Bazarr unreachable'));
  await s.fix(c);
  assert.match(s.timing.byPath(c.path)!.note!, /unreachable/);
  assert.equal(s.read('Film.ar.srt'), before);
});

for (const [how, breaks] of [
  ['runs past the time allowed', (b: FakeBazarr) => (b.jobs = async () => [BUSY])],
  ['stops answering partway', (b: FakeBazarr) => (b.jobs = async () => Promise.reject(new Error('down')))],
] as const) {
  test(`when Bazarr ${how}, what it writes later does not stay`, async () => {
    const s = setup({ ar: other });
    const before = s.read('Film.ar.srt');
    const c = await s.look();
    s.bazarr.offer('slow', srt(arabic));
    s.bazarr.onDownload = () => void breaks(s.bazarr);
    await s.fix(c);
    assert.equal(s.read('Film.ar.srt'), before);
    // Still Bazarr's turn: the row is kept from being fixed or settled.
    assert.match(s.timing.byPath(c.path)!.note!, /Making sure the original stays in place/);
    await s.checker.settle();
    assert.match(s.checker.requestFix(c.id)!, /already being fixed/);
    // The job lands long after the fix ended.
    writeFileSync(s.at('Film.ar.srt'), 'late from Bazarr');
    writeFileSync(s.at('Film.ar.hi.srt'), 'late from Bazarr');
    s.bazarr.jobs = async () => [{ ...BUSY, status: 'completed' }];
    await s.checker.settle();
    assert.equal(s.read('Film.ar.srt'), before);
    assert.equal(existsSync(s.at('Film.ar.hi.srt')), false);
    const row = s.timing.byPath(c.path)!;
    assert.equal(row.state, 'bad');
    assert.match(row.note!, /Not fixed: Bazarr took too long/);
    assert.equal(s.timing.fixes('working', 5).total, 0);
  });
}

test('a restart during a download is settled once Bazarr is done, not before', async () => {
  const s = setup({ ar: other });
  const before = s.read('Film.ar.srt');
  const c = await s.look();
  s.bazarr.offer('any', srt(arabic));
  s.checker.requestFix(c.id);
  // The process dies here: nothing after this line of the fix ever runs.
  await new Promise<void>((dead) => {
    s.bazarr.onDownload = () => {
      s.bazarr.jobs = () => (dead(), new Promise(() => undefined));
    };
    void s.checker.fixNext();
  });
  const next = s.make();
  next.recover();
  s.bazarr.jobs = async () => [BUSY];
  await next.settle();
  assert.equal(s.timing.byPath(c.path)!.state, 'fixing');
  writeFileSync(s.at('Film.ar.srt'), 'left by Bazarr');
  writeFileSync(s.at('Film.ar.hi.srt'), 'left by Bazarr too');
  s.bazarr.jobs = async () => [];
  await next.settle();
  assert.equal(s.read('Film.ar.srt'), before);
  assert.equal(existsSync(s.at('Film.ar.hi.srt')), false);
  const row = s.timing.byPath(c.path)!;
  assert.equal(row.state, 'bad');
  assert.match(row.note!, /restarted/);
  assert.equal(s.timing.fixes('working', 5).total, 0);
});

test('a restart between the last write and the row leaves the file to be checked afresh', async () => {
  const s = setup({ ar: late });
  const c = await s.look();
  s.timing.move(c.id, ['bad'], 'queued');
  s.timing.move(c.id, ['queued'], 'fixing');
  const next = s.make();
  next.recover();
  assert.equal(s.timing.byPath(c.path), undefined);
  await next.pass();
  assert.equal(s.timing.byPath(c.path)!.state, 'suspect');
});

test('a file that a put-back replaces is kept with the copies', async () => {
  const s = setup({ ar: other });
  const c = await s.look();
  s.bazarr.offer('wrong', srt(translated(film(500, 90))));
  await s.fix(c);
  const backups = path.join(s.root, 'backups', 'subfill-timing');
  const names = (readdirSync(backups, { recursive: true }) as string[]).filter((n) => n.endsWith('.srt'));
  assert.equal(names.length, 2);
  assert.ok(names.some((n) => /\/replaced-[^/]+\/Film\.ar\.srt$/.test(n)));
});

test('an Arabic file named like the video is replaced in place, a good .ar.srt beside it untouched', async () => {
  const s = setup({ ar: other, name: 'Film.srt' });
  writeFileSync(s.at('Film.ar.srt'), 'a good one Bazarr has not listed yet');
  const c = await s.look();
  s.bazarr.offer('fits', srt(arabic));
  await s.fix(c);
  assert.equal(s.read('Film.srt'), srt(arabic));
  assert.equal(s.read('Film.ar.srt'), 'a good one Bazarr has not listed yet');
});

test('an Arabic file named like the video leaves nothing behind when none fits', async () => {
  const s = setup({ ar: other, name: 'Film.srt' });
  const c = await s.look();
  s.bazarr.offer('wrong', srt(translated(film(500, 90))));
  await s.fix(c);
  assert.equal(s.read('Film.srt'), srt(other));
  assert.deepEqual(readdirSync(s.dir).sort(), ['Film.en.srt', 'Film.mkv', 'Film.srt']);
  assert.match(s.timing.byPath(c.path)!.note!, /tried 1 other/);
});

test('nothing is fetched while Bazarr would later swap the result for a higher score', async () => {
  const s = setup({ ar: other });
  s.bazarr.settings = { ...s.bazarr.settings, upgradesManual: true };
  s.bazarr.offer('fits', srt(arabic));
  const c = await s.look();
  await s.fix(c);
  assert.deepEqual(s.bazarr.fetched, []);
  assert.match(s.timing.byPath(c.path)!.note!, /Upgrade Manually Downloaded or Translated Subtitles/);
});

test('Undo waits its turn while another subtitle of the video is being fixed', async () => {
  const s = setup({ ar: late, hi: srt(other) });
  await s.look();
  await s.fix(s.timing.byPath(s.at('Film.ar.srt'))!);
  const fixed = s.read('Film.ar.srt');
  const [first] = s.timing.fixes('fixed', 5).fixes;
  let answer: string | null = null;
  s.bazarr.offer('fits', srt(arabic), 'Film.ar.hi.srt');
  s.bazarr.onDownload = () => void s.checker.undo(first.id).then((a) => (answer = a));
  await s.fix(s.timing.byPath(s.at('Film.ar.hi.srt'))!);
  assert.match(answer!, /being fixed right now/);
  assert.equal(s.read('Film.ar.srt'), fixed);
  assert.equal(s.read('Film.ar.hi.srt'), srt(arabic));
  assert.equal(await s.checker.undo(first.id), null);
});

test('Undo pressed twice at once puts the original back once', async () => {
  const s = setup({ ar: late });
  await s.fix(await s.look());
  const [fix] = s.timing.fixes('fixed', 5).fixes;
  const answers = await Promise.all([s.checker.undo(fix.id), s.checker.undo(fix.id)]);
  assert.equal(answers[0], null);
  assert.match(answers[1]!, /no fix to undo/);
  assert.equal(s.read('Film.ar.srt'), srt(late));
});

test('a fix that worked is not called failed because a file went away right after', async () => {
  const s = setup({ ar: other });
  const c = await s.look();
  s.bazarr.offer('fits', srt(arabic));
  s.bazarr.onDownload = () => unlinkSync(s.at('Film.en.srt'));
  await s.fix(c);
  assert.equal(s.read('Film.ar.srt'), srt(arabic));
  assert.equal(s.timing.byPath(c.path), undefined);
  assert.equal(s.timing.fixes('fixed', 5).total, 1);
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
  assert.equal(s.checker.requestFix(s.timing.list(['bad'], 1).checks[0].id), null);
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
  const c = (id: string, score: number, ...releases: string[]): Candidate => ({ id, provider: 'p', url: id, hi: false, originalFormat: false, score, releases });
  const all = [c('theatrical', 99, 'Film.2007.Theatrical.1080p'), c('plain', 80, 'Film.2007'), c('unrated', 50, 'Film.2007.UNRATED.BluRay')];
  assert.deepEqual(rank(all, '/m/Film.2007.Extended.mkv').map((x) => x.id), ['unrated', 'plain', 'theatrical']);
  assert.deepEqual(rank(all, '/m/Film.2007.mkv').map((x) => x.id), ['theatrical', 'plain', 'unrated']);
});

test('a subtitle that is right but in another language does not fit', () => {
  assert.equal(fitted(Buffer.from(srt(arabic, () => 'Hello')), english), null);
  assert.ok(fitted(Buffer.from(srt(arabic)), english));
});

// A fix left waiting for a Bazarr that is still busy.
async function waiting(hi?: string) {
  const s = setup({ ar: other, hi });
  const c = await s.look();
  s.bazarr.offer('slow', srt(arabic));
  s.bazarr.onDownload = () => void (s.bazarr.jobs = async () => [BUSY]);
  assert.equal(s.checker.requestFix(c.id), null);
  return { ...s, c };
}

test('a second subtitle of the video waits for the first fix to settle, then runs', async () => {
  const s = await waiting(srt(late));
  const second = s.timing.byPath(s.at('Film.ar.hi.srt'))!;
  assert.equal(s.checker.requestFix(second.id), null);
  await s.checker.fixNext();
  assert.equal(await s.checker.fixNext(), false);
  assert.equal(s.timing.byPath(second.path)!.state, 'queued');
  s.bazarr.jobs = async () => [];
  await s.checker.settle();
  assert.equal(await s.checker.fixNext(), true);
  assert.deepEqual([s.timing.byPath(s.c.path)!.state, s.timing.byPath(second.path)!.state], ['bad', 'ok']);
});

test('a waiting fix ends when its film or whole show is deleted, but not when the disk is away', async () => {
  const s = await waiting();
  await s.checker.fixNext();
  renameSync(s.root, `${s.root}-away`);
  mkdirSync(s.root);
  await s.checker.settle();
  assert.equal(s.timing.fixes('working', 5).total, 1);
  rmdirSync(s.root);
  renameSync(`${s.root}-away`, s.root);
  rmSync(path.dirname(s.dir), { recursive: true });
  await s.checker.settle();
  assert.equal(s.timing.fixes('working', 5).total, 0);
  assert.equal(s.timing.byPath(s.c.path), undefined);
});

test('a waiting fix whose copy is damaged ends, and says so', async () => {
  const s = await waiting();
  await s.checker.fixNext();
  writeFileSync(s.timing.fixes('working', 5).fixes[0].kept[0].backup, 'damaged');
  writeFileSync(s.at('Film.ar.srt'), 'late from Bazarr');
  s.bazarr.jobs = async () => [];
  await s.checker.settle();
  assert.equal(s.timing.fixes('working', 5).total, 0);
  const row = s.timing.byPath(s.c.path)!;
  assert.equal(row.state, 'bad');
  assert.match(row.note!, /backup of Film\.ar\.srt is damaged/);
});

test('a damaged copy does not keep the other file from being put back', async () => {
  const s = await waiting('a second Arabic file, which is fine');
  await s.checker.fixNext();
  writeFileSync(s.timing.fixes('working', 5).fixes[0].kept[0].backup, 'damaged');
  for (const f of ['Film.ar.srt', 'Film.ar.hi.srt']) writeFileSync(s.at(f), 'late from Bazarr');
  s.bazarr.jobs = async () => [];
  await s.checker.settle();
  assert.equal(s.read('Film.ar.hi.srt'), 'a second Arabic file, which is fine');
});

test('nothing is fetched while Bazarr may still swap its own recent download, and Fix says until when', async () => {
  const s = setup({ ar: other });
  s.bazarr.offer('fits', srt(arabic));
  const c = await s.look();
  s.bazarr.automatic = Date.now() - 5 * 86400_000;
  await s.fix(c);
  assert.deepEqual(s.bazarr.fetched, []);
  const day = new Date(Date.now() + 25 * 86400_000).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' });
  assert.ok(s.timing.byPath(c.path)!.note!.includes(`until ${day}`));
  s.bazarr.automatic = Date.now() - 31 * 86400_000;
  await s.fix(c);
  assert.equal(s.read('Film.ar.srt'), srt(arabic));
});

test('retiming goes ahead while Bazarr may swap the file, and says so', async () => {
  const what = async (set: (b: FakeBazarr) => void) => {
    const s = setup({ ar: late });
    set(s.bazarr);
    await s.fix(await s.look());
    return s.timing.fixes('fixed', 5).fixes[0].what!;
  };
  assert.match(await what((b) => (b.automatic = Date.now())), /Bazarr may still replace it .* until/);
  assert.match(await what((b) => (b.rules = async () => Promise.reject(new Error('down')))), /could not be asked/);
  assert.equal(await what(() => undefined), 'moved its lines to fit the video');
});

test('pressing Fix again tries others, not the ones that did not fit', async () => {
  const s = setup({ ar: other });
  const c = await s.look();
  s.bazarr.offer('broken', null);
  for (let i = 0; i < 5; i++) s.bazarr.offer(`wrong${i}`, srt(translated(film(500, 90 + i))));
  s.bazarr.offer('fits', srt(arabic));
  await s.fix(c);
  assert.deepEqual(s.bazarr.fetched, ['broken', 'wrong0', 'wrong1', 'wrong2', 'wrong3']);
  assert.match(s.timing.byPath(c.path)!.note!, /Press Fix again to try others/);
  s.bazarr.fetched = [];
  await s.fix(c);
  assert.deepEqual(s.bazarr.fetched, ['wrong4', 'fits']);
  assert.equal(s.read('Film.ar.srt'), srt(arabic));
});

test('once every one was tried it says so, until the video file changes', async () => {
  const s = setup({ ar: other });
  const c = await s.look();
  s.bazarr.offer('wrong', srt(translated(film(500, 90))));
  await s.fix(c);
  await s.fix(c);
  assert.deepEqual(s.bazarr.fetched, ['wrong']);
  assert.match(s.timing.byPath(c.path)!.note!, /all 1 other Arabic subtitles Bazarr finds have been tried/);
  writeFileSync(s.at('Film.mkv'), 'another video');
  await s.fix(await s.look());
  assert.deepEqual(s.bazarr.fetched, ['wrong', 'wrong']);
});

test('nothing is fetched when Bazarr would save it where it is not looked for', async () => {
  for (const set of [
    (b: FakeBazarr) => (b.settings = { ...b.settings, savesElsewhere: true }),
    (b: FakeBazarr) => (b.found[0].originalFormat = true),
  ]) {
    const s = setup({ ar: other });
    s.bazarr.offer('fits', srt(arabic));
    set(s.bazarr);
    const c = await s.look();
    await s.fix(c);
    assert.deepEqual(s.bazarr.fetched, []);
    assert.match(s.timing.byPath(c.path)!.note!, /then press Fix again/);
  }
});

test('a file name as long as one can be is fixed, put back and undone like any other', async () => {
  const name = `${'x'.repeat(255 - '.ar.srt'.length)}.ar.srt`;
  const s = setup({ ar: other, name });
  const c = await s.look();
  s.bazarr.offer('wrong', srt(translated(film(500, 90))), name);
  await s.fix(c);
  assert.equal(s.read(name), srt(other));
  assert.match(s.timing.byPath(c.path)!.note!, /none fits/);
  const t = setup({ ar: late, name });
  await t.fix(await t.look());
  const [fix] = t.timing.fixes('fixed', 5).fixes;
  assert.ok(fix);
  assert.equal(await t.checker.undo(fix.id), null);
  assert.equal(t.read(name), srt(late));
});

// A library of several films, each with its Arabic broken in its own way.
function many(films: Record<string, Span[]>) {
  const s = setup({ ar: arabic });
  const entries = Object.entries(films).map(([title, ar], i) => {
    const dir = path.join(s.root, 'movies', title);
    mkdirSync(dir, { recursive: true });
    const at = (ext: string) => path.join(dir, `${title}.${ext}`);
    writeFileSync(at('mkv'), 'video');
    writeFileSync(at('ar.srt'), srt(ar));
    writeFileSync(at('en.srt'), srt(english, (n) => `Line ${n}`));
    const subtitles = ['ar', 'en'].map((code2) => ({ code2, path: at(`${code2}.srt`), forced: false, hi: false }));
    return { ...s.entry, key: `movie:${i + 10}`, id: i + 10, title, path: at('mkv'), subtitles };
  });
  s.library.replace({ series: [], entries }, 'ar');
  const text = (title: string) => readFileSync(path.join(s.root, 'movies', title, `${title}.ar.srt`), 'utf8');
  const state = (title: string) => s.timing.byPath(path.join(s.root, 'movies', title, `${title}.ar.srt`))!.state;
  return { ...s, text, state };
}

const slow = move(arabic, (t) => (t * 23.976) / 25);

test('Fix all fixes what moving lines puts right, and nothing else', async () => {
  const s = many({ Late: late, Slow: slow, Other: other, Fine: arabic });
  await s.look();
  s.store.db.prepare("UPDATE timing_checks SET state = 'unsure' WHERE title = 'Slow'").run();
  assert.deepEqual(s.timing.fixAllCounts(), { total: 1, kinds: [['shift', 1]], undone: 0 });
  s.store.db.prepare("UPDATE timing_checks SET state = 'bad' WHERE title = 'Slow'").run();
  assert.equal(s.timing.fixAllCounts().total, 2);
  assert.equal(s.checker.requestFixAll(2, ''), null);
  // A double click: the second press is no failure, and changes nothing.
  assert.equal(s.checker.requestFixAll(2, ''), null);
  assert.equal(s.timing.counts().queued, 2);
  while (await s.checker.fixNext());
  assert.match(s.checker.requestFixAll(2, '')!, /nothing left/);
  assert.deepEqual(['Late', 'Slow', 'Other', 'Fine'].map(s.state), ['ok', 'ok', 'bad', 'ok']);
  assert.equal(s.text('Other'), srt(other));
  assert.equal(s.text('Fine'), srt(arabic));
  // Each has its own copy and its own Undo.
  const { fixes, total } = s.timing.fixes('fixed', 5);
  assert.equal(total, 2);
  for (const f of fixes) assert.equal(await s.checker.undo(f.id), null);
  assert.equal(s.text('Late'), srt(late));
  assert.equal(s.text('Slow'), srt(slow));
});

test('Fix all keeps to the search, and to the number that was confirmed', async () => {
  const s = many({ 'Show A': late, 'Show B': late, Film: late });
  await s.look();
  assert.equal(s.timing.fixAllCounts('show').total, 2);
  assert.match(s.checker.requestFixAll(1, 'show')!, /would now fix 2 subtitles, not 1/);
  assert.equal(s.timing.counts().queued, 0);
  assert.equal(s.checker.requestFixAll(2, 'show'), null);
  while (await s.checker.fixNext());
  assert.deepEqual(['Show A', 'Show B', 'Film'].map(s.state), ['ok', 'ok', 'bad']);
  assert.equal(s.text('Film'), srt(late));
});

test('Stop takes the waiting ones back untouched, where they were', async () => {
  const s = many({ A: late, B: late, C: late });
  await s.look();
  s.store.db.prepare("UPDATE timing_checks SET state = 'unsure' WHERE title = 'C'").run();
  assert.equal(s.checker.requestFixAll(2, ''), null);
  assert.equal(s.checker.requestFix(s.timing.list(['unsure'], 1).checks[0].id), null);
  await s.checker.fixNext();
  assert.equal(s.checker.stopFixes(), null);
  assert.match(s.checker.stopFixes()!, /no fix is waiting/);
  assert.equal(await s.checker.fixNext(), false);
  assert.deepEqual(['A', 'B', 'C'].map(s.state), ['ok', 'bad', 'unsure']);
  assert.equal(s.text('B'), srt(late));
  assert.equal(s.text('C'), srt(late));
});

test('files still waiting when subfill restarts go on after it', async () => {
  const s = many({ A: late, B: late });
  await s.look();
  s.checker.requestFixAll(2, '');
  await s.checker.fixNext();
  const next = s.make();
  next.recover();
  while (await next.fixNext());
  assert.deepEqual(['A', 'B'].map(s.state), ['ok', 'ok']);
});

test('Fix all leaves a file whose fix was undone, until another file takes its place', async () => {
  const s = many({ A: late, B: late });
  await s.look();
  s.checker.requestFixAll(2, '');
  while (await s.checker.fixNext());
  const mine = s.timing.fixes('fixed', 5).fixes.find((f) => f.title === 'A')!;
  assert.equal(await s.checker.undo(mine.id), null);
  await s.look();
  assert.equal(s.state('A'), 'bad');
  assert.deepEqual(s.timing.fixAllCounts(), { total: 0, kinds: [], undone: 1 });
  assert.match(s.checker.requestFixAll(1, '')!, /nothing left/);
  // By itself it can still be fixed.
  await s.fix(s.timing.byPath(mine.path)!);
  assert.equal(s.state('A'), 'ok');
  assert.equal(await s.checker.undo(s.timing.fixes('fixed', 5, 'A').fixes[0].id), null);
  writeFileSync(mine.path, srt(move(arabic, (t) => t + 9)));
  await s.look();
  assert.equal(s.timing.fixAllCounts().total, 1);
});

test('the disk going away while fixes wait loses no finding', async () => {
  const s = many({ A: late, B: late });
  await s.look();
  s.checker.requestFixAll(2, '');
  renameSync(s.root, `${s.root}-away`);
  while (await s.checker.fixNext());
  renameSync(`${s.root}-away`, s.root);
  assert.deepEqual([s.timing.counts().bad, s.timing.fixes('fixed', 5).total], [2, 0]);
  assert.match(s.timing.list(['bad'], 1).checks[0].note!, /cannot be found right now/);
  assert.equal(s.checker.requestFixAll(2, ''), null);
  while (await s.checker.fixNext());
  assert.equal(s.timing.counts().ok, 2);
});

test('a Bazarr that does not answer is asked once, not for every file', async () => {
  const s = many({ A: late, B: late, C: late });
  await s.look();
  let asked = 0;
  s.bazarr.rules = async () => (asked++, Promise.reject(new Error('timed out')));
  s.checker.requestFixAll(3, '');
  while (await s.checker.fixNext());
  assert.equal(asked, 1);
  const { fixes } = s.timing.fixes('fixed', 5);
  assert.equal(fixes.length, 3);
  for (const f of fixes) assert.match(f.what!, /could not be asked/);
});

test('a search means what was typed, signs and all', async () => {
  const s = many({ '100% Wolf': late, Snake_Case: late, Film: late });
  await s.look();
  const found = (q: string) => s.timing.fixAllCounts(q).total;
  assert.deepEqual(['%', '_', '100%', 'e_c', '\\', 'FILM', ''].map(found), [1, 1, 1, 1, 0, 1, 3]);
});
