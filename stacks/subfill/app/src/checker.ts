// Finds Arabic subtitles that do not keep time with their video, and fixes one
// when the owner presses Fix. Never on its own.
//
// The check reads: each Arabic file against the English one beside it
// (timing.ts), then a few minutes of sound for the ones that look off
// (sound.ts), because now and then the English file is the wrong one. A file is
// checked again only when it, the English one or the video changes.
//
// A fix changes files subfill did not write, so:
//   - a copy of every Arabic file beside the video is made and read back first,
//     under backups/subfill-timing in the media folder, and never deleted;
//   - retiming changes the times and no other byte;
//   - what comes out must pass the same check, or nothing is changed;
//   - a fix that does not work out, or is cut off, is put back; when Bazarr was
//     asked for another subtitle, again once its jobs are done, because they
//     write beside the video whenever they get to it;
//   - a file a put-back replaces is moved in with the copies, never lost;
//   - Undo puts the copy back, unless the file has changed since.
import { createHash } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, stat, unlink, utimes } from 'node:fs/promises';
import path from 'node:path';
import type { Bazarr, Candidate, Target } from './bazarr.ts';
import { Unavailable } from './errors.ts';
import type { LibraryStore } from './library.ts';
import { listen, whichFits, type Listen } from './sound.ts';
import { inMedia } from './subtitles.ts';
import type { Store } from './store.ts';
import { assess, keepsOrder, NEEDS_ANOTHER, retimed, RETIMED, rewriteTimes, spansOf, type Assessment, type Span } from './timing.ts';
import { FIXABLE, type Check, type Fix, type Kept, type TimingStore } from './timingStore.ts';
import { MARKER } from './worker.ts';

export type CheckerConfig = {
  mediaRoot: string;
  // The code of the language checked ("ar"), and the ones to check it against.
  target: string;
  sourceLanguages: string[];
  // How many other subtitles one Fix may fetch: providers count downloads.
  maxTries?: number;
  // Between looks at Bazarr's job list, and when to stop waiting for a job.
  pollMs?: number;
  jobTimeoutMs?: number;
};

type Bazarrs = Pick<Bazarr, 'search' | 'download' | 'jobs' | 'rescan' | 'rules' | 'lastAutomatic'>;

const LARGEST = 5 << 20;
// A fetched subtitle must fit at least this much of the video, with no more
// than this many seconds of scenes left without Arabic.
const FITS_COVERAGE = 0.8;
const FITS_MISSING = 180;
const HOUR = 3600_000;
const DAY = 24 * HOUR;

const hashOf = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const missingFile = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT';

async function isThere(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch (err) {
    if (missingFile(err)) return false;
    throw err;
  }
}

async function readOrNull(p: string): Promise<Buffer | null> {
  try {
    return await readFile(p);
  } catch (err) {
    if (missingFile(err)) return null;
    throw err;
  }
}

let parts = 0;

// Writes through a temporary file on the same disk, so the name always holds
// either all of the old file or all of the new one.
async function writeWhole(p: string, body: Buffer, mtime?: number): Promise<void> {
  const mode = await stat(p).then((s) => s.mode & 0o777, () => 0o644);
  // A short name of its own: the subtitle's may already be as long as one can be.
  const part = path.join(path.dirname(p), `.subfill-${++parts}.part`);
  try {
    const f = await open(part, 'w', mode);
    try {
      await f.writeFile(body);
      await f.sync();
    } finally {
      await f.close();
    }
    if (mtime !== undefined) await utimes(part, new Date(), new Date(mtime));
    await rename(part, p);
  } catch (err) {
    await unlink(part).catch(() => undefined);
    throw err;
  }
}

// What is wrong, with retiming that would not come out right told apart: such
// a file needs another subtitle as much as one from another cut does.
export function diagnose(arabic: Span[], english: Span[]): Assessment {
  const found = assess(arabic, english);
  if (RETIMED.includes(found.kind)) {
    const moved = retimed(arabic, found.plan);
    if (!keepsOrder(arabic, moved) || assess(moved, english).kind !== 'ok') return { ...found, kind: 'mismatch' };
  }
  return found;
}

const CUTS: [RegExp, string][] = [
  [/\b(extended|unrated|uncut|director'?s|final[. ]cut|ultimate)\b/i, 'long'],
  [/\b(theatrical)\b/i, 'short'],
];

// The order to try them in: Bazarr's score, but one naming the video's own cut
// first, and one naming the other cut last.
export function rank(candidates: Candidate[], video: string): Candidate[] {
  const cutOf = (text: string) => CUTS.find(([re]) => re.test(text.replace(/_/g, ' ')))?.[1] ?? null;
  const own = cutOf(path.basename(video));
  const weight = (c: Candidate) => {
    const cuts = c.releases.map(cutOf).filter(Boolean);
    if (!own) return 0;
    return cuts.includes(own) ? 1 : cuts.length ? -1 : 0;
  };
  return [...candidates].sort((a, b) => weight(b) - weight(a) || b.score - a.score);
}

// The same subtitle from one search to the next.
const refOf = (c: Candidate) => [c.provider, c.url, ...c.releases].join('|');

const dayOf = (ms: number) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' });

// Most of its letters are Arabic: a provider now and then files another
// language under it.
function isArabic(text: string): boolean {
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  return letters > 0 && (text.match(/\p{Script=Arabic}/gu)?.length ?? 0) / letters > 0.5;
}

// The original cannot be put back, now or later.
class Damaged extends Error {}

// Bazarr may still write beside the video after this.
class StillBusy extends Error {}

export class Checker {
  private readonly store: Store;
  private readonly timing: TimingStore;
  private readonly library: LibraryStore;
  private readonly bazarr: Bazarrs;
  private readonly cfg: Required<CheckerConfig>;
  private readonly hear: Listen;
  private stopping = false;
  private wake: (() => void) | null = null;
  private poked = false;
  private askAgainAt = 0;
  private undoing: Promise<unknown> = Promise.resolve();
  private due = false;

  constructor(opts: { store: Store; timing: TimingStore; library: LibraryStore; bazarr: Bazarrs; config: CheckerConfig; hear?: Listen }) {
    this.store = opts.store;
    this.timing = opts.timing;
    this.library = opts.library;
    this.bazarr = opts.bazarr;
    this.cfg = { maxTries: 5, pollMs: 2000, jobTimeoutMs: 15 * 60_000, ...opts.config };
    this.hear = opts.hear ?? listen;
  }

  // Files are stamped by size and modified time; hard-linking a video for a
  // backup changes neither.
  private async sign(...paths: string[]): Promise<string | null> {
    try {
      return (await Promise.all(paths.map((p) => stat(p)))).map((s) => `${s.size}:${Math.round(s.mtimeMs)}`).join('|');
    } catch (err) {
      if (missingFile(err)) return null;
      throw err;
    }
  }

  private async spans(p: string): Promise<Span[]> {
    if ((await stat(p)).size > LARGEST) return [];
    return spansOf(await readFile(p, 'latin1'));
  }

  // Looks at every Arabic subtitle in the library copy that is new or changed.
  // Between files, a waiting Fix goes first.
  async pass(): Promise<void> {
    const fresh = this.library.freshness();
    if (!fresh.at) return;
    const entries = this.library.withTarget();
    const paths = new Set<string>();
    let unchecked = 0;
    for (const e of entries) {
      const files = (code: string) =>
        e.subtitles
          .filter((s) => s.code2 === code && s.path && !s.forced && s.path.toLowerCase().endsWith('.srt') && !s.path.endsWith(`.${MARKER}.srt`))
          .sort((a, b) => Number(a.hi) - Number(b.hi))
          .map((s) => s.path!)
          .filter((p) => inMedia(this.cfg.mediaRoot, p));
      const arabic = files(this.cfg.target);
      const english = this.cfg.sourceLanguages.flatMap(files)[0];
      if (!arabic.length) continue;
      if (!english || !inMedia(this.cfg.mediaRoot, e.path)) {
        unchecked += arabic.length;
        continue;
      }
      for (const p of arabic) {
        if (paths.has(p)) continue;
        paths.add(p);
        if (this.stopping) return;
        while (await this.fixNext());
        try {
          if (await this.check(p, english, e)) await sleep(5);
        } catch (err) {
          // One unreadable file never stops the rest.
          console.error(`timing check: ${path.basename(p)}: ${(err as Error).message}`);
        }
      }
    }
    // A failed read of Bazarr keeps the last copy, which may be missing what
    // arrived since, but never names a file that was not there.
    if (!fresh.error && entries.length) this.timing.forgetAllBut(paths);
    this.timing.setTotals({ arabic: paths.size + unchecked, unchecked });
  }

  // Returns whether there was work to do.
  private async check(p: string, english: string, e: { key: string; title: string; path: string }): Promise<boolean> {
    const sig = await this.sign(p, english, e.path);
    // Not there right now: the last finding stands until Bazarr drops the file.
    if (!sig) return false;
    const known = this.timing.byPath(p);
    if (known && known.sig === sig && known.english_path === english) return false;
    const found = diagnose(await this.spans(p), await this.spans(english));
    const state = found.kind === 'ok' ? 'ok' : found.kind === 'short' ? 'short' : 'suspect';
    this.timing.record({ path: p, key: e.key, title: e.title, video_path: e.path, english_path: english, sig, state, found, note: null });
    return true;
  }

  // Asks the sound about one suspect. False when there is none, or the sound
  // cannot be read on this machine at all.
  async soundNext(): Promise<boolean> {
    const c = this.timing.nextSuspect();
    if (!c) return false;
    try {
      const r = await whichFits(c.video_path, await this.spans(c.path), await this.spans(c.english_path), this.hear);
      this.timing.move(c.id, ['suspect'], r.verdict === 'english' ? 'bad' : r.verdict === 'arabic' ? 'english_off' : 'unsure', null);
    } catch (err) {
      if (err instanceof Unavailable) {
        console.error('timing check:', err.message);
        return false;
      }
      // Not an answer: it says nothing about which subtitle is wrong. The disk
      // may be away for a moment, so soon a few times, then once a day.
      this.timing.retryLater(c.id, Date.now() + (c.tries < 3 ? HOUR : DAY));
      console.error(`timing check: ${path.basename(c.path)}: ${(err as Error).message}; trying again later`);
    }
    return true;
  }

  // The owner pressed Fix. Returns a problem, or null.
  requestFix(id: number): string | null {
    const c = this.timing.get(id);
    if (!c) return 'no such subtitle in the timing list';
    if (c.state !== 'fixing' && this.timing.workingOn(c.video_path)) return 'another fix on this video is still finishing; try again in a few minutes';
    if (!this.timing.move(id, FIXABLE, 'queued', null)) return c.state === 'queued' || c.state === 'fixing' ? 'it is already being fixed' : 'there is nothing to fix there any more';
    this.store.log(c.key, 'you chose: fix the Arabic timing');
    this.poke();
    return null;
  }

  // The owner confirmed Fix all for `count` files matching the search. Refused
  // when it would now take another number than the one they were shown.
  requestFixAll(count: number, q: string): string | null {
    const now = this.timing.fixAllCounts(q).total;
    // A second press of the same button: the first one queued them.
    if (!now && this.timing.counts().queued) return null;
    if (!now) return 'there is nothing left there to fix';
    if (now !== count) return `the list changed while you were looking: it would now fix ${now} subtitles, not ${count}. Press Fix all again`;
    this.timing.queueAll(q);
    console.log(`timing: you chose Fix all: ${now} subtitle(s)`);
    this.poke();
    return null;
  }

  // Takes the fixes not started yet out of the queue. The one under way ends.
  stopFixes(): string | null {
    const n = this.timing.unqueueAll();
    if (!n) return 'no fix is waiting';
    console.log(`timing: you chose Stop: ${n} waiting fix(es) taken back`);
    return null;
  }

  async fixNext(): Promise<boolean> {
    // An Undo pressed first finishes first.
    for (let u: Promise<unknown> | null = null; u !== this.undoing; ) await (u = this.undoing);
    const c = this.stopping ? undefined : this.timing.nextFix();
    if (!c || !this.timing.move(c.id, ['queued'], 'fixing')) return false;
    try {
      const what = await this.fix(c);
      this.store.log(c.key, `fixed the Arabic timing: ${what}`);
    } catch (err) {
      const message = (err as Error).message;
      this.store.log(c.key, `did not fix the Arabic timing: ${message}`);
      // One not put back yet keeps its row, so it cannot be fixed again on top.
      const held = this.timing.workingOn(c.video_path);
      this.timing.move(c.id, ['fixing'], held ? 'fixing' : (c.was ?? 'bad'), held ? `Not fixed: ${message}. Making sure the original stays in place` : `Not fixed: ${message}`);
      return true;
    }
    try {
      // As it is on disk now, so the next pass need not look again.
      const sig = await this.sign(c.path, c.english_path, c.video_path);
      const found = diagnose(await this.spans(c.path), await this.spans(c.english_path));
      if (!sig || found.kind !== 'ok') throw new Error('a file changed right after the fix');
      this.timing.move(c.id, ['fixing'], 'ok', null);
      this.timing.record({ ...c, sig, state: 'ok', found, note: null });
    } catch {
      this.timing.forget(c.path);
      this.due = true;
    }
    return true;
  }

  private async fix(c: Check): Promise<string> {
    if (!inMedia(this.cfg.mediaRoot, c.path)) throw new Error('the subtitle is outside the media folder');
    const sig = await this.sign(c.path, c.english_path, c.video_path);
    // The disk away is not a change: the finding stands.
    if (!sig) throw new Error('its files cannot be found right now; press Fix again once they are back');
    if (sig !== c.sig) {
      this.timing.forget(c.path);
      this.due = true;
      throw new Error('one of the files changed since it was checked; it will be checked again');
    }
    const before = await readFile(c.path);
    const english = await this.spans(c.english_path);
    const arabic = spansOf(before.toString('latin1'));
    const found = diagnose(arabic, english);
    const fix = this.timing.startFix(c);
    let kept: Kept[] = [];
    try {
      kept = await this.keep(fix, c.path);
      if (kept[0].hash !== hashOf(before)) throw new Error('the subtitle changed while it was being fixed');
      let body: Buffer;
      let what: string;
      if (RETIMED.includes(found.kind)) {
        body = Buffer.from(rewriteTimes(before.toString('latin1'), retimed(arabic, found.plan)), 'latin1');
        what = `moved its lines to fit the video${await this.mayBeReplaced(c)}`;
      } else if (NEEDS_ANOTHER.includes(found.kind)) {
        ({ body, what } = await this.another(c, fix, kept, english));
      } else {
        throw new Error('it keeps time now; nothing needs fixing');
      }
      await writeWhole(c.path, body);
      const landed = await readFile(c.path);
      if (hashOf(landed) !== hashOf(body)) throw new Error('the new file did not read back as written');
      this.timing.endFix(fix.id, 'working', 'fixed', what, hashOf(body));
      return what;
    } catch (err) {
      const message = (err as Error).message;
      this.timing.setWhat(fix.id, message);
      // Left 'working' when it cannot be put back now, or Bazarr may still
      // write: settle() sees to it.
      try {
        await this.putBack(fix, kept);
        if (!(err instanceof StillBusy)) this.timing.endFix(fix.id, 'working', 'failed', message);
      } catch (problem) {
        console.error(`timing fix ${fix.id} could not be put back yet: ${(problem as Error).message}`);
      }
      throw err;
    }
  }

  // This file first, then the other Arabic ones beside the same video,
  // subfill's own left out. They go by the video's name, as Bazarr saves them;
  // this one may be called something else ("<video>.srt").
  private async arabicBeside(p: string, video: string): Promise<string[]> {
    const start = `${path.basename(video, path.extname(video))}.${this.cfg.target}.`;
    const dir = path.dirname(p);
    const names = await readdir(dir);
    const others = names.filter((n) => n.startsWith(start) && /^([a-z]+\.)?srt$/i.test(n.slice(start.length)) && !n.endsWith(`.${MARKER}.srt`) && n !== path.basename(p));
    return [...(names.includes(path.basename(p)) ? [p] : []), ...others.map((n) => path.join(dir, n))];
  }

  private folderOf(fix: Fix): string {
    return path.join(this.cfg.mediaRoot, 'backups', 'subfill-timing', `${new Date(fix.at).toISOString().slice(0, 19).replace(/[:]/g, '')}-${fix.id}`);
  }

  // Copies every Arabic file beside the video, and reads the copies back.
  private async keep(fix: Fix, p: string): Promise<Kept[]> {
    const folder = this.folderOf(fix);
    await mkdir(folder, { recursive: true });
    const kept: Kept[] = [];
    for (const file of await this.arabicBeside(p, fix.video_path)) {
      const mtime = Math.round((await stat(file)).mtimeMs);
      const body = await readFile(file);
      const backup = path.join(folder, path.basename(file));
      await writeWhole(backup, body);
      if (hashOf(await readFile(backup)) !== hashOf(body)) throw new Error('the backup did not read back as written');
      kept.push({ path: file, backup, hash: hashOf(body), mtime });
    }
    if (kept[0]?.path !== p) throw new Error('the subtitle is no longer there');
    this.timing.setKept(fix.id, kept);
    return kept;
  }

  // Leaves the Arabic files beside the video as they were before the fix.
  // Whatever is there instead is moved in with the copies, not deleted: it may
  // be a subtitle that arrived meanwhile.
  private async putBack(fix: Fix, kept: Kept[]): Promise<void> {
    if (!kept.length) return;
    // Under its own full name, in a folder of its own.
    const aside = async (p: string) => {
      const folder = path.join(this.folderOf(fix), `replaced-${Date.now()}-${++parts}`);
      await mkdir(folder, { recursive: true });
      return path.join(folder, path.basename(p));
    };
    let damaged: Damaged | null = null;
    for (const k of kept) {
      const now = await readOrNull(k.path);
      if (now && hashOf(now) === k.hash) continue;
      const body = await readFile(k.backup);
      if (hashOf(body) !== k.hash) {
        damaged = new Damaged(`the backup of ${path.basename(k.path)} is damaged, so it was left as it is`);
        continue;
      }
      if (now) await writeWhole(await aside(k.path), now);
      await writeWhole(k.path, body, k.mtime);
    }
    for (const extra of await this.arabicBeside(fix.path, fix.video_path)) {
      if (!kept.some((k) => k.path === extra)) await rename(extra, await aside(extra));
    }
    if (damaged) throw damaged;
  }

  // Finishes the fixes that could not be put back for good when they ended, or
  // were cut off by a restart. Each stays under way until Bazarr is quiet.
  async settle(): Promise<void> {
    for (const fix of this.timing.fixes('working', 1000).fixes) {
      const row = this.timing.byPath(fix.path);
      const end = (why: string) => {
        this.timing.endFix(fix.id, 'working', 'failed', why);
        this.store.log(fix.key, `the timing fix did not finish: ${why}`);
      };
      try {
        // The film or its whole show was deleted. The copies are on the same
        // disk: without them too, the disk is away, and that is not the same.
        if (fix.kept.length && !(await isThere(path.dirname(fix.path)))) {
          if (!(await isThere(fix.kept[0].backup))) continue;
          end('the video is gone');
          this.timing.forget(fix.path);
          continue;
        }
        if (fix.sent && !(await this.quiet(fix.video_path))) continue;
        await this.putBack(fix, fix.kept);
      } catch (err) {
        if (err instanceof Damaged) {
          end(err.message);
          if (row) this.timing.move(row.id, ['fixing'], row.was ?? 'bad', `Not fixed: ${err.message}`);
          continue;
        }
        console.error(`timing fix ${fix.id} could not be put back yet: ${(err as Error).message}`);
        continue;
      }
      const why = fix.what ?? 'subfill restarted in the middle; press Fix to try again';
      end(`${why}. The original is in place`);
      if (row) this.timing.move(row.id, ['fixing'], row.was ?? 'bad', `Not fixed: ${why}`);
    }
  }

  // Two looks in a row at Bazarr's jobs with none that may write beside this
  // video. Not being able to look is not quiet.
  private async quiet(video: string): Promise<boolean> {
    const stem = path.basename(video, path.extname(video));
    for (let look = 0; look < 2; look++) {
      await sleep(this.cfg.pollMs);
      const jobs = await this.bazarr.jobs().catch(() => null);
      if (!jobs || jobs.some((j) => ['pending', 'running'].includes(j.status) && (/manually download/i.test(j.name) || j.name.includes(stem)))) return false;
    }
    return true;
  }

  // Has Bazarr fetch other Arabic subtitles, best first, until one fits. Bazarr
  // saves each beside the video, so the files are put back after every try and
  // the one that fits is returned for the caller to write.
  private async another(c: Check, fix: Fix, kept: Kept[], english: Span[]): Promise<{ body: Buffer; what: string }> {
    const target = targetOf(c, this.library);
    await this.refuseIfSwapped(target);
    const found = await this.bazarr.search(target, this.cfg.target);
    if (!found.length) throw new Error('no other Arabic subtitle was found for it');
    if (found.some((x) => x.originalFormat)) {
      throw new Error("Bazarr's language profile keeps subtitles in their original format, which may not be .srt. Turn that off in Bazarr, then press Fix again");
    }
    // What an earlier press found not to fit is not fetched again for the same
    // video file, and what failed to download comes last.
    const video = `${c.video_path}|${await this.sign(c.video_path)}`;
    const before = this.timing.tried(video);
    const fresh = rank(found, c.video_path).filter((x) => before.get(refOf(x)) !== 'no fit');
    const candidates = [...fresh.filter((x) => !before.has(refOf(x))), ...fresh.filter((x) => before.has(refOf(x)))].slice(0, this.cfg.maxTries);
    if (!candidates.length) throw new Error(`all ${found.length} other Arabic subtitles Bazarr finds have been tried, and none fits this video`);
    let tried = 0;
    try {
      for (const candidate of candidates) {
        if (this.stopping) throw new Error('subfill was stopped');
        this.timing.markSent(fix.id);
        const got = await this.fetch(target, candidate, c, kept);
        await this.putBack(fix, kept);
        if (!got) {
          this.timing.recordTried(video, refOf(candidate), 'failed');
          continue;
        }
        tried++;
        const body = fitted(got, english);
        if (!body) this.timing.recordTried(video, refOf(candidate), 'no fit');
        else return { body, what: `replaced it with another subtitle from ${candidate.provider} that fits` };
      }
    } finally {
      // Bazarr listed the files it wrote; they are gone from there again.
      await this.bazarr.rescan(target).catch(() => undefined);
    }
    throw new Error(tried ? `tried ${tried} other Arabic subtitle${tried === 1 ? '' : 's'}, and none fits this video${fresh.length > candidates.length ? '. Press Fix again to try others' : ''}` : 'none of the other Arabic subtitles could be downloaded');
  }

  // The day until which Bazarr may still swap what it downloaded by itself for a
  // higher scored one; null when it will not.
  private async swapsUntil(target: Target, days: number): Promise<number | null> {
    const at = days ? await this.bazarr.lastAutomatic(target, this.cfg.target) : null;
    return at !== null && at + days * DAY > Date.now() ? at + days * DAY : null;
  }

  // Nothing is fetched while Bazarr would later put one that does not fit in the
  // place of the one that does: it goes by score, and the ones tried and turned
  // down are often the higher scored.
  private async refuseIfSwapped(target: Target): Promise<void> {
    const rules = await this.bazarr.rules();
    if (rules.savesElsewhere) throw new Error('Bazarr saves subtitles in another folder or without the language in their name, so what it fetches could not be found again. Change that in Bazarr\'s Settings > Subtitles, then press Fix again');
    if (rules.upgradesManual) {
      throw new Error('Bazarr would later replace the new subtitle with one that does not fit. In Bazarr, turn off Settings > Subtitles > "Upgrade Manually Downloaded or Translated Subtitles", then press Fix again');
    }
    const until = await this.swapsUntil(target, rules.upgradeDays);
    if (until) throw new Error(`Bazarr downloaded the Arabic for this itself and may still replace it with a higher scored one until ${dayOf(until)}, whether it fits or not. Press Fix again after that`);
  }

  // The same for a retimed file, which is worth having all the same: said, not
  // refused. A file Bazarr puts there instead is checked like any new one.
  private async mayBeReplaced(c: Check): Promise<string> {
    const unknown = '. Bazarr could not be asked whether it may replace it later';
    // One that does not answer would hold up each of hundreds of fixes.
    if (Date.now() < this.askAgainAt) return unknown;
    try {
      const { upgradeDays } = await this.bazarr.rules();
      const until = await this.swapsUntil(targetOf(c, this.library), upgradeDays);
      return until ? `. Bazarr may still replace it with a higher scored one until ${dayOf(until)}` : '';
    } catch (err) {
      console.error(`timing fix: ${(err as Error).message}`);
      this.askAgainAt = Date.now() + 5 * 60_000;
      return unknown;
    }
  }

  // One download, waited out: Bazarr runs it as a job, and may then start
  // another that retimes the file. What it wrote, or null if it wrote nothing.
  private async fetch(target: Target, candidate: Candidate, c: Check, kept: Kept[]): Promise<Buffer | null> {
    // An error here does not say it was not queued, so the jobs are watched
    // all the same.
    await this.bazarr.download(target, candidate).catch((err: Error) => console.error(`timing fix: ${err.message}`));
    const until = Date.now() + this.cfg.jobTimeoutMs;
    while (!(await this.quiet(c.video_path))) {
      if (this.stopping) throw new StillBusy('subfill was stopped');
      if (Date.now() > until) throw new StillBusy('Bazarr took too long to download another subtitle');
    }
    for (const p of await this.arabicBeside(c.path, c.video_path)) {
      const body = await readOrNull(p);
      if (body && body.length <= LARGEST && hashOf(body) !== kept.find((k) => k.path === p)?.hash) return body;
    }
    return null;
  }

  // Puts the original back. Returns a problem, or null.
  undo(id: number): Promise<string | null> {
    const done = this.undoing.then(() => this.undoNow(id));
    this.undoing = done.catch(() => undefined);
    return done;
  }

  private async undoNow(id: number): Promise<string | null> {
    const fix = this.timing.fix(id);
    if (!fix || fix.state !== 'fixed') return 'there is no fix to undo there';
    if (this.timing.busyWith(fix.video_path) || this.timing.workingOn(fix.video_path)) return 'a subtitle of this video is being fixed right now; try again when it is done';
    const kept = fix.kept[0];
    const now = await readOrNull(fix.path);
    if (!now || hashOf(now) !== fix.after_hash) return 'the subtitle has changed since it was fixed, so undoing would lose the newer one';
    const body = await readOrNull(kept.backup);
    if (!body || hashOf(body) !== kept.hash) return 'the backup is missing or damaged, so nothing was changed';
    try {
      await writeWhole(fix.path, body, kept.mtime);
    } catch (err) {
      return `could not put the original back: ${(err as Error).message}`;
    }
    this.timing.endFix(id, 'fixed', 'undone', fix.what ?? '');
    this.store.log(fix.key, 'you chose: undo the timing fix; the original is back');
    this.timing.forget(fix.path);
    this.libraryRead();
    return null;
  }

  // At start: a row left 'fixing' whose fix is over is looked at afresh; the
  // others are settle()'s, which the loop runs before anything else.
  recover(): void {
    for (const c of this.timing.list(['fixing'], 1000).checks) {
      if (!this.timing.workingOn(c.video_path)) this.timing.forget(c.path);
    }
    this.due = true;
  }

  poke(): void {
    this.poked = true;
    this.wake?.();
  }

  // The library copy was read again: look at what is new in it.
  libraryRead(): void {
    this.due = true;
    this.poke();
  }

  async run(): Promise<void> {
    this.recover();
    while (!this.stopping) {
      this.poked = false;
      try {
        if (this.timing.fixes('working', 0).total) await this.settle();
        if (await this.fixNext()) continue;
        if (this.due) {
          this.due = false;
          await this.pass();
          continue;
        }
        if (await this.soundNext()) continue;
      } catch (err) {
        if (this.stopping) return;
        console.error('timing check stopped partway:', (err as Error).message);
      }
      // Poked while it was finishing up: look again instead of sleeping on it.
      if (this.poked) continue;
      await new Promise<void>((r) => {
        const t = setTimeout(r, 60_000);
        this.wake = () => (clearTimeout(t), r());
      });
      this.wake = null;
    }
  }

  stop(): void {
    this.stopping = true;
    this.poke();
  }
}

// The file to use, retimed if that is what it takes, when it clearly fits.
export function fitted(body: Buffer, english: Span[]): Buffer | null {
  if (!isArabic(body.toString('utf8'))) return null;
  const text = body.toString('latin1');
  const arabic = spansOf(text);
  const found = diagnose(arabic, english);
  const good = (a: Assessment) => a.kind === 'ok' && a.coverage >= FITS_COVERAGE && a.missing <= FITS_MISSING;
  if (good(found)) return body;
  if (!RETIMED.includes(found.kind)) return null;
  const moved = retimed(arabic, found.plan);
  return keepsOrder(arabic, moved) && good(assess(moved, english)) ? Buffer.from(rewriteTimes(text, moved), 'latin1') : null;
}

function targetOf(c: Check, library: LibraryStore): Target {
  const [kind, id] = c.key.split(':');
  const seriesId = library.entry(c.key)?.showId ?? null;
  if (kind === 'episode' && seriesId === null) throw new Error('its show is no longer in Bazarr');
  return { kind: kind as Target['kind'], id: Number(id), seriesId };
}
