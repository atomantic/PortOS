import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import express from '../lib/http/index.js';
import { errorEvents, errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-preference-votes-') }));
afterAll(cleanupTempDataRoots);

import playgroundRoutes from '../routes/localLlm/playgroundRoutes.js';

const emit = vi.fn();
const app = express();
app.use(express.json());
app.set('io', { to: () => ({ emit }), emit });
app.use('/api/local-llm', playgroundRoutes);
app.use(errorMiddleware);
// The process subscribes at boot; an unheard 'error' event would throw inside the handler.
errorEvents.on('error', () => {});

const URL = '/api/local-llm/preference-votes';
const dir = () => join(lazyTempDataRoot('portos-preference-votes-'), 'local-llm');
const file = () => join(dir(), 'preference-votes.json');
const alpha = { backend: 'ollama', modelId: 'example-alpha' };
const beta = { backend: 'lmstudio', modelId: 'example-beta' };
const vote = (outcome, winner, extra = {}) => ({ outcome, models: [alpha, beta], winner: winner ?? null, ...extra });
const post = (body) => request(app).post(URL).send(body);
const tally = (summary) => Object.fromEntries(summary.models.map((m) => [m.modelId, `${m.wins}/${m.comparisons}`]));

beforeEach(async () => { await rm(dir(), { recursive: true, force: true }); emit.mockClear(); });

describe('blind preference votes', () => {
  it('keeps both of two simultaneous votes, and they survive a re-read', async () => {
    const responses = await Promise.all([post(vote('winner', alpha)), post(vote('winner', beta))]);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    const read = await request(app).get(URL);
    expect(read.body.totalVotes).toBe(2);
    expect(tally(read.body)).toEqual({ 'example-alpha': '1/2', 'example-beta': '1/2' });
  });

  it('counts a tie and none-are-good as comparisons without a win, and ranks from five', async () => {
    await post(vote('tie'));
    await post(vote('none'));
    for (let i = 0; i < 2; i++) await post(vote('winner', beta));
    let summary = (await request(app).get(URL)).body;
    expect(tally(summary)).toEqual({ 'example-beta': '2/4', 'example-alpha': '0/4' });
    expect(summary.models.every((m) => !m.ranked)).toBe(true);
    summary = (await post(vote('winner', beta))).body;
    expect(summary.models[0]).toMatchObject({ modelId: 'example-beta', wins: 3, comparisons: 5, ranked: true });
    expect(emit).toHaveBeenCalledWith('localLlm:preference-votes:changed', {});
  });

  it('stores no prompt or answer, and refuses a second vote on the same run', async () => {
    const models = [{ ...alpha, runId: 'run-1' }, { ...beta, runId: 'run-2' }];
    const [first, second] = await Promise.all([post(vote('tie', null, { models })), post(vote('tie', null, { models }))]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const [stored] = JSON.parse(await readFile(file(), 'utf8')).votes;
    expect(Object.keys(stored).sort()).toEqual(['at', 'id', 'models', 'outcome', 'winner']);
    expect((await post(vote('tie', null, { prompt: 'secret' }))).status).toBe(400);
  });

  it.each([
    ['a winner outside the compared models', vote('winner', { backend: 'ollama', modelId: 'other' })],
    ['one model twice', vote('tie', null, { models: [alpha, alpha] })],
    ['a single model', vote('tie', null, { models: [alpha] })],
    ['a winner on a tie', vote('tie', alpha)],
  ])('rejects %s', async (_name, body) => {
    expect((await post(body)).status).toBe(400);
    expect((await request(app).get(URL)).body.totalVotes).toBe(0);
  });

  it('undoes one vote by id (a repeat takes nothing more) and clears the rest', async () => {
    const first = (await post(vote('tie'))).body;
    expect(first.minComparisonsToRank).toBe(5);
    expect(first.latestVote).toMatchObject({
      id: first.latestId,
      outcome: 'tie',
      winner: null,
      models: [alpha, beta],
    });
    expect(typeof first.latestVote.at).toBe('string');

    const second = (await post(vote('winner', alpha))).body;
    expect(second.latestVote).toMatchObject({
      id: second.latestId,
      outcome: 'winner',
      winner: alpha,
      models: [alpha, beta],
    });

    const afterUndo = (await request(app).delete(`${URL}/${second.latestId}`)).body;
    expect(afterUndo.totalVotes).toBe(1);
    expect(afterUndo.latestId).toBe(first.latestId);
    expect(afterUndo.latestVote).toMatchObject({ id: first.latestId, outcome: 'tie', winner: null, models: [alpha, beta] });
    expect((await request(app).delete(`${URL}/${second.latestId}`)).status).toBe(404);
    expect((await request(app).delete(URL)).body).toEqual({
      models: [],
      totalVotes: 0,
      latestId: null,
      minComparisonsToRank: 5,
      latestVote: null,
    });
  });

  it('never reads a damaged file as empty, and sets it aside before the next vote', async () => {
    await mkdir(dir(), { recursive: true });
    await writeFile(file(), '{"votes": [');
    expect((await request(app).get(URL)).status).toBe(503);
    expect((await request(app).delete(URL)).status).toBe(503);
    expect(await readFile(file(), 'utf8')).toBe('{"votes": [');
    expect((await post(vote('tie'))).body.totalVotes).toBe(1);
    const parked = (await readdir(dir())).find((name) => name.startsWith('preference-votes.json.corrupt-'));
    expect(await readFile(join(dir(), parked), 'utf8')).toBe('{"votes": [');
  });

  it('refuses to write over a file that cannot be read', async () => {
    await mkdir(file(), { recursive: true }); // a directory where the file should be
    expect((await post(vote('tie'))).status).toBe(503);
    expect(await readdir(file())).toEqual([]);
  });
});
