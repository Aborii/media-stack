// The calls behind "Fix: find another": what is asked of Bazarr, and how its
// answers are read. The shapes are those of Bazarr 1.5's API.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Bazarr } from '../src/bazarr.ts';
import { json } from './helpers.ts';

function bazarr(answers: Record<string, unknown>, status = 200): { api: Bazarr; calls: string[] } {
  const calls: string[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? 'GET'} ${url.pathname}?${url.searchParams}`);
    return init?.method ? new Response(null, { status: status === 200 ? 204 : status }) : json(answers[url.pathname], status);
  }) as typeof fetch;
  return { api: new Bazarr({ url: 'http://bazarr:6767', apiKey: 'key', fetcher }), calls };
}

const row = { language: 'ar', forced: 'False', hearing_impaired: 'True', original_format: 'False', provider: 'subdl', url: 'https://subs.example/1', subtitle: 'abc/1+2', score: 74, release_info: ['Film.UNRATED'] };

test('a search keeps full Arabic subtitles only', async () => {
  const { api, calls } = bazarr({
    '/api/providers/movies': { data: [row, { ...row, language: 'en' }, { ...row, forced: 'True' }, { ...row, language: 'ar:hi', subtitle: 'two' }] },
    '/api/providers/episodes': { data: [] },
  });
  const found = await api.search({ kind: 'movie', id: 5, seriesId: null }, 'ar');
  assert.deepEqual(found.map((c) => c.id), ['abc/1+2', 'two']);
  assert.deepEqual(found[0], { id: 'abc/1+2', provider: 'subdl', url: 'https://subs.example/1', hi: true, originalFormat: false, score: 74, releases: ['Film.UNRATED'] });
  await api.search({ kind: 'episode', id: 9, seriesId: 3 }, 'ar');
  assert.deepEqual(calls, ['GET /api/providers/movies?radarrid=5', 'GET /api/providers/episodes?episodeid=9']);
});

test('a download and a rescan name the right film or episode', async () => {
  const { api, calls } = bazarr({});
  const c = { id: 'abc/1+2', provider: 'subdl', url: '', hi: true, originalFormat: false, score: 74, releases: [] };
  await api.download({ kind: 'movie', id: 5, seriesId: null }, c);
  await api.download({ kind: 'episode', id: 9, seriesId: 3 }, c);
  await api.rescan({ kind: 'movie', id: 5, seriesId: null });
  await api.rescan({ kind: 'episode', id: 9, seriesId: 3 });
  const rest = 'hi=True&forced=False&original_format=False&provider=subdl&subtitle=abc%2F1%2B2';
  assert.deepEqual(calls, [
    `POST /api/providers/movies?radarrid=5&${rest}`,
    `POST /api/providers/episodes?seriesid=3&episodeid=9&${rest}`,
    'PATCH /api/movies?radarrid=5&action=scan-disk',
    'PATCH /api/series?seriesid=3&action=scan-disk',
  ]);
});

test('jobs are read, and a refusal is an error, not an empty answer', async () => {
  const { api } = bazarr({ '/api/system/jobs': { data: [{ job_id: 7, job_name: 'Syncing x', status: 'running' }] } });
  assert.deepEqual(await api.jobs(), [{ id: 7, name: 'Syncing x', status: 'running' }]);
  await assert.rejects(bazarr({}, 500).api.download({ kind: 'movie', id: 5, seriesId: null }, { id: 'a', provider: 'p', url: '', hi: false, originalFormat: false, score: 1, releases: [] }), /500/);
  await assert.rejects(bazarr({}, 500).api.jobs(), /500/);
});

test("the settings that decide a fetched subtitle's fate are read, and must be there", async () => {
  const ask = (general: unknown) => bazarr({ '/api/system/settings': { general } }).api.rules();
  const base = { upgrade_subs: true, upgrade_manual: true, days_to_upgrade_subs: 30, single_language: false, subfolder: 'current' };
  assert.deepEqual(await ask(base), { upgradeDays: 30, upgradesManual: true, savesElsewhere: false });
  assert.deepEqual(await ask({ ...base, upgrade_manual: false }), { upgradeDays: 30, upgradesManual: false, savesElsewhere: false });
  assert.deepEqual(await ask({ ...base, upgrade_subs: false }), { upgradeDays: 0, upgradesManual: false, savesElsewhere: false });
  assert.equal((await ask({ ...base, single_language: true })).savesElsewhere, true);
  assert.equal((await ask({ ...base, subfolder: 'relative' })).savesElsewhere, true);
  await assert.rejects(ask(undefined), /no settings/);
});

test('the last automatic download is the newest one in that language, by hand left out', async () => {
  const h = (action: number, parsed_timestamp: string, code2 = 'ar') => ({ action, parsed_timestamp, language: { code2 } });
  const ask = (...data: unknown[]) => bazarr({ '/api/movies/history': { data }, '/api/episodes/history': { data } }).api;
  const film = { kind: 'movie', id: 5, seriesId: null } as const;
  const rows = [h(2, '12/30/26 10:00:00'), h(1, '12/29/26 10:00:00', 'en'), h(3, '11/11/26 17:33:26'), h(1, '11/10/26 02:40:41')];
  assert.equal(await ask(...rows).lastAutomatic(film, 'ar'), new Date(2026, 10, 11, 17, 33, 26).getTime());
  assert.equal(await ask(rows[0]).lastAutomatic({ kind: 'episode', id: 9, seriesId: 3 }, 'ar'), null);
  await assert.rejects(ask(h(1, 'yesterday')).lastAutomatic(film, 'ar'), /cannot be read/);
});
