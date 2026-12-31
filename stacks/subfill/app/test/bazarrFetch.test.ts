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

const row = { language: 'ar', forced: 'False', hearing_impaired: 'True', original_format: 'False', provider: 'subdl', subtitle: 'abc/1+2', score: 74, release_info: ['Film.UNRATED'] };

test('a search keeps full Arabic subtitles only', async () => {
  const { api, calls } = bazarr({
    '/api/providers/movies': { data: [row, { ...row, language: 'en' }, { ...row, forced: 'True' }, { ...row, language: 'ar:hi', subtitle: 'two' }] },
    '/api/providers/episodes': { data: [] },
  });
  const found = await api.search({ kind: 'movie', id: 5, seriesId: null }, 'ar');
  assert.deepEqual(found.map((c) => c.id), ['abc/1+2', 'two']);
  assert.deepEqual(found[0], { id: 'abc/1+2', provider: 'subdl', hi: true, originalFormat: false, score: 74, releases: ['Film.UNRATED'] });
  await api.search({ kind: 'episode', id: 9, seriesId: 3 }, 'ar');
  assert.deepEqual(calls, ['GET /api/providers/movies?radarrid=5', 'GET /api/providers/episodes?episodeid=9']);
});

test('a download and a rescan name the right film or episode', async () => {
  const { api, calls } = bazarr({});
  const c = { id: 'abc/1+2', provider: 'subdl', hi: true, originalFormat: false, score: 74, releases: [] };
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
  await assert.rejects(bazarr({}, 500).api.download({ kind: 'movie', id: 5, seriesId: null }, { id: 'a', provider: 'p', hi: false, originalFormat: false, score: 1, releases: [] }), /500/);
  await assert.rejects(bazarr({}, 500).api.jobs(), /500/);
});

test('whether Bazarr swaps subtitles fetched by hand needs both settings on, and an answer', async () => {
  const ask = (general: unknown) => bazarr({ '/api/system/settings': { general } }).api.upgradesManual();
  assert.equal(await ask({ upgrade_subs: true, upgrade_manual: true }), true);
  assert.equal(await ask({ upgrade_subs: true, upgrade_manual: false }), false);
  assert.equal(await ask({ upgrade_subs: false, upgrade_manual: true }), false);
  await assert.rejects(ask(undefined), /no settings/);
});
