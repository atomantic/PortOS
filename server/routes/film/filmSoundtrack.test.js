import { describe, expect, it, vi, afterAll } from 'vitest';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { makePathsProxy, lazyTempDataRoot } from '../../lib/mockPathsDataRoot.js';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';

vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-soundtrack-') }));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: vi.fn(async () => []) }));

const { default: writersRoomRoutes } = await import('../writersRoom.js');
const { default: tracksRoutes } = await import('../tracks.js');
const { PATHS } = await import('../../lib/fileUtils.js');
const { selectTrackTake } = await import('../../lib/film/soundtrack/takes.js');

const app = express();
app.use(express.json());
app.use('/api/writers-room', writersRoomRoutes);
app.use('/api/tracks', tracksRoutes);
app.use(errorMiddleware);

afterAll(() => rm(lazyTempDataRoot('portos-soundtrack-'), { recursive: true, force: true }));

const upload = (name) => {
  const boundary = 'soundtrack-boundary';
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="track"; filename="${name}"\r\nContent-Type: audio/wav\r\n\r\n`),
    Buffer.from('RIFF....WAVEfmt '),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return request(app).post('/api/tracks/library/upload')
    .set('content-type', `multipart/form-data; boundary=${boundary}`)
    .send(body);
};

describe('Film soundtrack bindings', () => {
  it('imports audio, binds it per draft version and keeps it through save, new version and version switching', async () => {
    const imported = await upload('score.wav');
    expect(imported.status).toBe(201);
    const { filename } = imported.body;

    const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example', kind: 'screenplay' })).body;
    const first = work.activeDraftVersionId;
    const read = async () => (await request(app).get(`/api/writers-room/works/${work.id}`)).body;
    const active = (data) => data.drafts.find((draft) => draft.id === data.activeDraftVersionId);
    const bind = (draftId, tracks, baseRevision) => request(app)
      .put(`/api/writers-room/works/${work.id}/versions/${draftId}/soundtrack`)
      .send({ tracks, baseRevision });

    // A script-only draft carries no soundtrack key at all.
    expect(active(await read())).not.toHaveProperty('soundtrack');

    const score = { role: 'score', filename, label: 'score.wav' };
    const bound = await bind(first, [score], null);
    expect(bound.status).toBe(200);
    expect(bound.body.tracks).toEqual([{ ...score, offsetSec: 0, gain: 1, muted: false }]);

    await request(app).put(`/api/writers-room/works/${work.id}/draft`).send({ body: 'EXT. BAY\nA boat.' });
    expect(active(await read()).soundtrack).toEqual(bound.body);

    await request(app).post(`/api/writers-room/works/${work.id}/versions`).send({});
    const second = (await read()).activeDraftVersionId;
    expect(active(await read()).soundtrack).toEqual(bound.body);
    const changed = await bind(second, [{ ...score, muted: true }], bound.body.revision);
    expect(changed.status).toBe(200);

    await request(app).patch(`/api/writers-room/works/${work.id}/versions/${first}`);
    expect(active(await read()).soundtrack.tracks[0].muted).toBe(false);

    // A stale editor cannot overwrite, and a missing file cannot be newly bound.
    expect((await bind(second, [], bound.body.revision)).body.code).toBe('SOUNDTRACK_CONFLICT');
    const absent = { role: 'dialogue', filename: 'absent.wav' };
    expect((await bind(first, [score, absent], bound.body.revision)).body.code).toBe('SOUNDTRACK_AUDIO_NOT_FOUND');
    // A file that has since gone missing stays bound so the rest remains editable.
    await rm(join(PATHS.music, filename));
    expect((await bind(first, [{ ...score, gain: 0.5 }], bound.body.revision)).status).toBe(200);
  });

  it('keeps every take of a cue through reload and refuses one whose audio is absent (#25167)', async () => {
    const [scratch, read] = [(await upload('scratch.wav')).body.filename, (await upload('read.wav')).body.filename];
    const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example takes', kind: 'screenplay' })).body;
    const url = `/api/writers-room/works/${work.id}/versions/${work.activeDraftVersionId}/soundtrack`;
    const stored = async () => (await request(app).get(`/api/writers-room/works/${work.id}`)).body.drafts[0].soundtrack;
    const generation = { provider: 'Local voice', model: 'piper:example', input: 'Hello there.' };
    const cue = { role: 'voiceover', id: 'cue-1', filename: read, label: 'Read', origin: 'generated', durationSec: 1.5, generation,
      offsetSec: 2, gain: 0.5, muted: false, takes: [{ filename: scratch, label: 'Scratch', origin: 'microphone', durationSec: 2.5 }] };
    const saved = await request(app).put(url).send({ tracks: [cue], baseRevision: null });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect((await stored()).tracks).toEqual([cue]);
    const switched = selectTrackTake(cue, cue.takes[0]);
    const restored = await request(app).put(url).send({ tracks: [switched], baseRevision: saved.body.revision });
    expect(restored.status).toBe(200);
    expect((await stored()).tracks[0]).toMatchObject({ filename: scratch, offsetSec: 2, gain: 0.5, takes: [{ filename: read, generation }] });

    const send = (takes) => request(app).put(url).send({ tracks: [{ ...switched, takes }], baseRevision: restored.body.revision });
    expect((await send([{ filename: 'absent.wav', label: '' }])).body.code).toBe('SOUNDTRACK_AUDIO_NOT_FOUND');
    expect((await send([{ filename: scratch, label: '' }])).status).toBe(400);
    expect((await send([{ filename: read, label: '', apiKey: 'example' }])).status).toBe(400);
    expect((await stored()).tracks[0].filename).toBe(scratch);
  });

  it('saves boosts up to the timeline limit for speech only', async () => {
    const { filename } = (await upload('quiet.wav')).body;
    const work = (await request(app).post('/api/writers-room/works').send({ title: 'Spoken', kind: 'screenplay' })).body;
    const save = (role, gain) => request(app).put(`/api/writers-room/works/${work.id}/versions/${work.activeDraftVersionId}/soundtrack`)
      .send({ tracks: [{ role, filename, gain, ...(role === 'voiceover' ? { id: 'line' } : {}) }], baseRevision: null });
    for (const role of ['master', 'score', 'effects']) expect((await save(role, 1.1)).status).toBe(400);
    expect((await save('voiceover', 4.01)).status).toBe(400);
    expect((await save('voiceover', -1)).status).toBe(400);
    expect((await save('dialogue', 4)).body.tracks[0].gain).toBe(4);
  });

  it('refuses a master alongside stems and a path-like filename', async () => {
    const send = (tracks) => request(app)
      .put('/api/writers-room/works/wr-work-x/versions/wr-draft-x/soundtrack')
      .send({ tracks, baseRevision: null });
    expect((await send([{ role: 'master', filename: 'a.wav' }, { role: 'score', filename: 'b.wav' }])).status).toBe(400);
    expect((await send([{ role: 'master', filename: '../../a.wav' }])).status).toBe(400);
  });
});
