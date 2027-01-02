// What the timing check found, and every fix made because of it, in subfill's
// database.
//
// One row per Arabic subtitle file checked, with a state:
//   suspect      off against the English one; the sound has not been asked yet
//   bad          off, and the sound sides with the English: listed, with Fix
//   unsure       off, but the sound does not settle which one is wrong
//   english_off  the Arabic fits the sound; the English one is wrong
//   ok           keeps time
//   short        too few lines to tell
//   queued       the owner pressed Fix; it runs next
//   fixing       being fixed now
import type { DatabaseSync } from 'node:sqlite';
import { RETIMED, type Assessment, type Kind } from './timing.ts';

export const CHECK_STATES = ['suspect', 'bad', 'unsure', 'english_off', 'ok', 'short', 'queued', 'fixing'] as const;
export type CheckState = (typeof CHECK_STATES)[number];
// The states whose rows offer Fix.
export const FIXABLE: readonly CheckState[] = ['bad', 'unsure'];

export type Check = {
  id: number;
  path: string;
  key: string;
  title: string;
  video_path: string;
  english_path: string;
  // The three files' sizes and times when they were checked: any change means
  // the row no longer speaks for them.
  sig: string;
  state: CheckState;
  found: Assessment;
  // How a fix went, when one was tried and did not work out.
  note: string | null;
  checked_at: number;
  // When a suspect whose sound could not be read is tried again, and how often
  // it has been tried.
  retry_at: number;
  tries: number;
  // The state Fix was pressed in, to go back to if the fix does not work out.
  was: CheckState | null;
};

// A fix, from before the first byte is changed:
//   working  under way, or cut off: the next start puts the original back
//   fixed    in place; Undo puts the original back
//   undone   the owner put the original back
//   failed   nothing was changed in the end
export type FixState = 'working' | 'fixed' | 'undone' | 'failed';

// A file as it was before a fix: where its copy is, its hash, and its modified
// time, so one put back reads as the file that was checked.
export type Kept = { path: string; backup: string; hash: string; mtime: number };

export type Fix = {
  id: number;
  path: string;
  key: string;
  title: string;
  video_path: string;
  // Bazarr was asked for another subtitle, so a job of its own may still write
  // beside the video after the fix has ended.
  sent: number;
  // Every Arabic file beside the video, the fixed one first: fetching another
  // subtitle may write over any of them.
  kept: Kept[];
  after_hash: string | null;
  state: FixState;
  what: string | null;
  at: number;
};

// What "Fix all" takes: the files sure to be off that moving their lines puts
// right. One that needs another subtitle, or is not sure, is pressed by itself.
const MOVABLE = `state = 'bad' AND json_extract(found, '$.kind') IN (${RETIMED.map((k) => `'${k}'`).join(', ')})`;
// The owner undid a fix of this very file (by its modified time, which Undo puts
// back): they did not like it, so Fix all does not do it again.
const UNDONE = `EXISTS (SELECT 1 FROM timing_fixes f WHERE f.state = 'undone' AND f.path = timing_checks.path
  AND substr(sig, 1, instr(sig, '|') - 1) LIKE '%:' || CAST(json_extract(f.kept, '$[0].mtime') AS INTEGER))`;
// A title holding the words searched for, as they are typed.
const TITLED = `title LIKE ? ESCAPE '\\'`;
const like = (q: string) => `%${q.replace(/[\\%_]/g, '\\$&')}%`;
const FIX_ALL = `${MOVABLE} AND NOT ${UNDONE} AND ${TITLED}`;

type CheckRow = Omit<Check, 'found'> & { found: string };
type FixRow = Omit<Fix, 'kept'> & { kept: string };

export type Totals = { arabic: number; unchecked: number; at: number };

export class TimingStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(db: DatabaseSync, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
    db.exec(`
      CREATE TABLE IF NOT EXISTS timing_checks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT NOT NULL UNIQUE,
        key TEXT NOT NULL,
        title TEXT NOT NULL,
        video_path TEXT NOT NULL,
        english_path TEXT NOT NULL,
        sig TEXT NOT NULL,
        state TEXT NOT NULL,
        found TEXT NOT NULL,
        note TEXT,
        checked_at INTEGER NOT NULL,
        retry_at INTEGER NOT NULL DEFAULT 0,
        tries INTEGER NOT NULL DEFAULT 0,
        was TEXT
      );
      CREATE INDEX IF NOT EXISTS timing_checks_state ON timing_checks (state);
      CREATE TABLE IF NOT EXISTS timing_fixes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT NOT NULL,
        key TEXT NOT NULL,
        title TEXT NOT NULL,
        video_path TEXT NOT NULL,
        sent INTEGER NOT NULL DEFAULT 0,
        kept TEXT NOT NULL,
        after_hash TEXT,
        state TEXT NOT NULL,
        what TEXT,
        at INTEGER NOT NULL
      );
      -- Subtitles fetched for a video by "find another" that did not do: "no
      -- fit", or "failed" to download. For that video file only.
      CREATE TABLE IF NOT EXISTS timing_tried (
        video TEXT NOT NULL,
        ref TEXT NOT NULL,
        result TEXT NOT NULL,
        PRIMARY KEY (video, ref)
      );
      CREATE INDEX IF NOT EXISTS timing_fixes_state ON timing_fixes (state, at);
    `);
  }

  // Records a finding, unless the owner's Fix got to the row first.
  record(c: Omit<Check, 'id' | 'checked_at' | 'was' | 'retry_at' | 'tries'>): void {
    this.db
      .prepare(
        `INSERT INTO timing_checks (path, key, title, video_path, english_path, sig, state, found, note, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET key = excluded.key, title = excluded.title, video_path = excluded.video_path, english_path = excluded.english_path,
           sig = excluded.sig, state = excluded.state, found = excluded.found, note = excluded.note, checked_at = excluded.checked_at, retry_at = 0, tries = 0
         WHERE timing_checks.state NOT IN ('queued', 'fixing')`,
      )
      .run(c.path, c.key, c.title, c.video_path, c.english_path, c.sig, c.state, JSON.stringify(c.found), c.note, this.now());
  }

  get(id: number): Check | undefined {
    return toCheck(this.db.prepare('SELECT * FROM timing_checks WHERE id = ?').get(id) as CheckRow | undefined);
  }

  byPath(path: string): Check | undefined {
    return toCheck(this.db.prepare('SELECT * FROM timing_checks WHERE path = ?').get(path) as CheckRow | undefined);
  }

  // The next suspect to ask the sound about: the longest waiting whose time has
  // come.
  nextSuspect(): Check | undefined {
    return toCheck(
      this.db.prepare("SELECT * FROM timing_checks WHERE state = 'suspect' AND retry_at <= ? ORDER BY checked_at, id LIMIT 1").get(this.now()) as CheckRow | undefined,
    );
  }

  retryLater(id: number, at: number): void {
    this.db.prepare("UPDATE timing_checks SET retry_at = ?, tries = tries + 1 WHERE id = ? AND state = 'suspect'").run(at, id);
  }

  // Suspects whose sound could not be read when last tried.
  unheard(): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM timing_checks WHERE state = 'suspect' AND tries > 0").get() as { n: number }).n);
  }

  tried(video: string): Map<string, string> {
    const rows = this.db.prepare('SELECT ref, result FROM timing_tried WHERE video = ?').all(video) as { ref: string; result: string }[];
    return new Map(rows.map((r) => [r.ref, r.result]));
  }

  recordTried(video: string, ref: string, result: 'no fit' | 'failed'): void {
    this.db.prepare('INSERT INTO timing_tried (video, ref, result) VALUES (?, ?, ?) ON CONFLICT(video, ref) DO UPDATE SET result = excluded.result').run(video, ref, result);
  }

  // The next subtitle to fix: the longest waiting, once no other fix on the same
  // video is still finishing.
  nextFix(): Check | undefined {
    return toCheck(
      this.db
        .prepare(
          `SELECT * FROM timing_checks WHERE state = 'queued'
           AND NOT EXISTS (SELECT 1 FROM timing_fixes f WHERE f.state = 'working' AND f.video_path = timing_checks.video_path) ORDER BY checked_at, id LIMIT 1`,
        )
        .get() as CheckRow | undefined,
    );
  }

  // Moves a row only if it is still in one of `from`: a second press of Fix, or
  // a check finishing late, changes nothing.
  move(id: number, from: readonly CheckState[], to: CheckState, note?: string | null): boolean {
    const r = this.db
      .prepare(
        `UPDATE timing_checks SET was = CASE ? WHEN 'queued' THEN state ELSE was END, state = ?, checked_at = ?${note === undefined ? '' : ', note = ?'}
         WHERE id = ? AND state IN (${from.map(() => '?').join(', ')})`,
      )
      .run(...[to, to, this.now(), ...(note === undefined ? [] : [note]), id, ...from]);
    return Number(r.changes) === 1;
  }

  // Forgets files no longer in the library. Never one being fixed.
  forgetAllBut(paths: Set<string>): void {
    const rows = this.db.prepare(`SELECT id, path FROM timing_checks WHERE state NOT IN ('queued', 'fixing')`).all() as { id: number; path: string }[];
    const drop = this.db.prepare('DELETE FROM timing_checks WHERE id = ?');
    for (const r of rows) if (!paths.has(r.path)) drop.run(r.id);
  }

  forget(path: string): void {
    this.db.prepare('DELETE FROM timing_checks WHERE path = ?').run(path);
  }

  counts(): Record<CheckState, number> {
    const out = Object.fromEntries(CHECK_STATES.map((s) => [s, 0])) as Record<CheckState, number>;
    for (const r of this.db.prepare('SELECT state, COUNT(*) AS n FROM timing_checks GROUP BY state').all() as { state: CheckState; n: number }[]) {
      out[r.state] = Number(r.n);
    }
    return out;
  }

  // Rows in these states, by title: a show's episodes stay together.
  list(states: readonly CheckState[], limit: number, q = ''): { checks: Check[]; total: number } {
    const where = `state IN (${states.map(() => '?').join(', ')}) AND ${TITLED}`;
    const args = [...states, like(q)];
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM timing_checks WHERE ${where}`).get(...args) as { n: number }).n);
    const rows = this.db
      .prepare(`SELECT * FROM timing_checks WHERE ${where} ORDER BY state IN ('fixing', 'queued') DESC, title COLLATE NOCASE, path LIMIT ?`)
      .all(...args, limit) as CheckRow[];
    return { checks: rows.map((r) => toCheck(r)!), total };
  }

  // The files "Fix all" would take, by what is wrong with them, and how many it
  // leaves because an earlier fix was undone.
  fixAllCounts(q = ''): { total: number; kinds: [Kind, number][]; undone: number } {
    const rows = this.db.prepare(`SELECT json_extract(found, '$.kind') AS kind, COUNT(*) AS n FROM timing_checks WHERE ${FIX_ALL} GROUP BY kind ORDER BY n DESC`).all(like(q)) as {
      kind: Kind;
      n: number;
    }[];
    const undone = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM timing_checks WHERE ${MOVABLE} AND ${UNDONE} AND ${TITLED}`).get(like(q)) as { n: number }).n);
    return { total: rows.reduce((sum, r) => sum + Number(r.n), 0), kinds: rows.map((r) => [r.kind, Number(r.n)]), undone };
  }

  // Queues them all, as pressing Fix on each would. Returns how many.
  queueAll(q = ''): number {
    return Number(this.db.prepare(`UPDATE timing_checks SET was = state, state = 'queued', note = NULL, checked_at = ? WHERE ${FIX_ALL}`).run(this.now(), like(q)).changes);
  }

  // Takes every fix not started yet back out of the queue. Returns how many.
  unqueueAll(): number {
    return Number(this.db.prepare("UPDATE timing_checks SET state = COALESCE(was, 'bad'), checked_at = ? WHERE state = 'queued'").run(this.now()).changes);
  }

  startFix(c: Check): Fix {
    const r = this.db
      .prepare(`INSERT INTO timing_fixes (path, key, title, video_path, kept, state, at) VALUES (?, ?, ?, ?, '[]', 'working', ?)`)
      .run(c.path, c.key, c.title, c.video_path, this.now());
    return this.fix(Number(r.lastInsertRowid))!;
  }

  setKept(id: number, kept: Kept[]): void {
    this.db.prepare('UPDATE timing_fixes SET kept = ? WHERE id = ?').run(JSON.stringify(kept), id);
  }

  markSent(id: number): void {
    this.db.prepare('UPDATE timing_fixes SET sent = 1 WHERE id = ?').run(id);
  }

  // Why a fix still under way did not work out, for when it has been put back.
  setWhat(id: number, what: string): void {
    this.db.prepare('UPDATE timing_fixes SET what = ? WHERE id = ?').run(what, id);
  }

  // A fix under way, or not yet put back, on any subtitle of this video.
  workingOn(videoPath: string): boolean {
    return this.db.prepare("SELECT 1 FROM timing_fixes WHERE state = 'working' AND video_path = ?").get(videoPath) !== undefined;
  }

  // Subtitles waiting for a fix or in one, of this video.
  busyWith(videoPath: string): boolean {
    return this.db.prepare("SELECT 1 FROM timing_checks WHERE state IN ('queued', 'fixing') AND video_path = ?").get(videoPath) !== undefined;
  }

  // Files in time that leave this many seconds of scenes without Arabic.
  partial(seconds: number): number {
    return Number(
      (this.db.prepare("SELECT COUNT(*) AS n FROM timing_checks WHERE state = 'ok' AND json_extract(found, '$.missing') > ?").get(seconds) as { n: number }).n,
    );
  }

  endFix(id: number, from: FixState, to: FixState, what: string, afterHash: string | null = null): boolean {
    const r = this.db
      .prepare('UPDATE timing_fixes SET state = ?, what = ?, after_hash = COALESCE(?, after_hash), at = ? WHERE id = ? AND state = ?')
      .run(to, what, afterHash, this.now(), id, from);
    return Number(r.changes) === 1;
  }

  fix(id: number): Fix | undefined {
    return toFix(this.db.prepare('SELECT * FROM timing_fixes WHERE id = ?').get(id) as FixRow | undefined);
  }

  // Fixes in a state, newest first.
  fixes(state: FixState, limit: number, q = ''): { fixes: Fix[]; total: number } {
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM timing_fixes WHERE state = ? AND ${TITLED}`).get(state, like(q)) as { n: number }).n);
    const rows = this.db.prepare(`SELECT * FROM timing_fixes WHERE state = ? AND ${TITLED} ORDER BY at DESC, id DESC LIMIT ?`).all(state, like(q), limit) as FixRow[];
    return { fixes: rows.map((r) => toFix(r)!), total };
  }

  setTotals(t: Omit<Totals, 'at'>): void {
    this.db
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('timing_totals', JSON.stringify({ ...t, at: this.now() }));
  }

  // The library as the last full check saw it; null before the first one.
  totals(): Totals | null {
    const r = this.db.prepare("SELECT value FROM meta WHERE key = 'timing_totals'").get() as { value: string } | undefined;
    return r ? (JSON.parse(r.value) as Totals) : null;
  }
}

function toCheck(r: CheckRow | undefined): Check | undefined {
  return r && { ...r, found: JSON.parse(r.found) as Assessment };
}

function toFix(r: FixRow | undefined): Fix | undefined {
  return r && { ...r, kept: JSON.parse(r.kept) as Kept[] };
}
