import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makePathsProxy, lazyTempDataRoot } from '../../lib/mockPathsDataRoot.js';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { atomicWrite, PATHS, readJSONFile, sha256File } from '../../lib/fileUtils.js';

const ROOT = 'portos-film-reference-';
const state = vi.hoisted(() => ({
  listTools: vi.fn(), call: vi.fn(), uploadVideo: vi.fn(), uploadImages: vi.fn(), download: vi.fn(), enqueue: vi.fn(), seconds: 6, chips: [], continuity: [],
}));
vi.mock('../../lib/paths.js', async (original) => makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('portos-film-reference-') }));
vi.mock('../../lib/fileUtils.js', async (original) => {
  const actual = await original();
  return makePathsProxy({ ...actual, sha256File: vi.fn(actual.sha256File) },
    { dataRoot: () => lazyTempDataRoot('portos-film-reference-') });
});
vi.mock('../../services/writersRoom/film/referenceTake.js', async (original) => {
  const actual = await original();
  return { ...actual, referenceTestBasis: vi.fn(actual.referenceTestBasis) };
});
vi.mock('../../lib/ffmpeg.js', async (original) => ({ ...await original(), probeVideoDuration: async () => state.seconds }));
vi.mock('../../lib/safeUrlFetch.js', async (original) => ({ ...await original(), fetchPublicBinary: state.download }));
vi.mock('../../services/catalog/catalogDB.js', async (original) => ({ ...await original(), listIngredientsForRef: async () => [] }));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: async () => [] }));
// Two seated passengers and the cabin, each with its linked guide.
vi.mock('../../services/writersRoom/characters.js', async (original) => ({
  ...await original(), listCharacters: async () => [
    { id: 'c1', name: 'Mara', referenceSheetImageRef: 'mara-sheet.png' }, { id: 'c2', name: 'Tobias', imageRefs: ['tobias-photo.png'] },
  ],
}));
vi.mock('../../services/writersRoom/places.js', async (original) => ({
  ...await original(), listPlaces: async () => [{ id: 'p1', name: 'Cabin', slugline: 'INT. CABIN - DAY', imageRefs: ['cabin.png'] }],
}));
vi.mock('../../services/continuityAudit/renderInputs.js', async (original) => ({ ...await original(), continuityForRender: async (...args) => { state.continuity.push(args); return { chips: state.chips }; } }));
vi.mock('../../services/mediaJobQueue/index.js', async (original) => ({ ...await original(), enqueueJob: state.enqueue, listJobs: () => [] }));
vi.mock('../../services/runwayCreative/auth.js', () => ({ getRunwayCreativeAccessToken: async () => 'test-token', runwayCreativeStatus: async () => ({ connected: true }) }));
vi.mock('../../services/runwayCreative/client.js', async (original) => ({
  ...await original(), openCreativeMcp: async () => ({ listTools: state.listTools, call: state.call, close: async () => {} }),
}));
vi.mock('../../services/runwayCreative/referenceUpload.js', () => ({ uploadCreativeReference: state.uploadVideo, uploadCreativeImages: state.uploadImages }));

const { default: writersRoomRoutes } = await import('../writersRoom.js');
const { referenceTestBasis } = await import('../../services/writersRoom/film/referenceTake.js');
const { applyPulledDraftBody, contentHash } = await import('../../services/writersRoom/local.js');
const { mergeWorksFromSync } = await import('../../services/writersRoom/sync.js');
const app = express();
app.use(express.json());
app.use('/api/writers-room', writersRoomRoutes);
app.use(errorMiddleware);
afterAll(() => rm(lazyTempDataRoot(ROOT), { recursive: true, force: true }));

// A two-row cabin: the rehearsal is a greybox take, and the reverse after the cut has its own still.
const SCRIPT = [
  'INT. CABIN - DAY',
  '[[SHOT ROW1 5s | Two rows, camera at the bulkhead]]', '[[TAKE wide.png | Approved wide | approved]]', '[[TAKE rehearsal.mp4 | Blocking pass]]', '[[TAKE rehearsal.mov | Old pass]]',
  'Mara turns from the front row to face Tobias in the second row.',
  '[[SHOT ROW2 4s | Reverse from the second row]]', '[[TAKE reverse.png | Approved reverse | approved]]', 'Tobias looks up at her.',
].join('\n');
const FACT = { id: 'seat', label: 'Seat marks', text: 'Mara holds seat 1A and Tobias seat 2A.', referenceImages: ['seats.png'], invariants: [], fromSeconds: null };

const string = { type: 'string' };
const closed = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, required });
const videoSchema = () => closed({
  model: string, promptText: { ...string, maxLength: 4000 }, rationale: string, duration: { type: 'integer', minimum: 2, maximum: 15 }, ratio: string,
  generateAudio: { type: 'boolean' },
  referenceVideo: closed({ url: string, durationSeconds: { type: 'number', minimum: 2, maximum: 15 } }, ['url', 'durationSeconds']),
  referenceImages: { type: 'array', maxItems: 4, items: closed({ uri: string, tag: { ...string, minLength: 3, maxLength: 16 } }, ['uri', 'tag']) },
}, ['model', 'promptText', 'rationale']);
const tools = ({ generate = videoSchema(), estimate = videoSchema() } = {}) => [
  { name: 'generate_video', inputSchema: generate },
  { name: 'estimate_cost', inputSchema: { ...estimate, required: ['model'] } },
  { name: 'list_models', inputSchema: closed({ modality: string, query: string }) },
  { name: 'get_model', inputSchema: closed({ model: string }) },
  { name: 'get_task', inputSchema: closed({ id: string }) },
  { name: 'init_upload', inputSchema: closed({ filename: string, fileSize: { type: 'integer' }, mimeType: string, rationale: string }) },
  { name: 'complete_upload', inputSchema: closed({ uploadId: string, filename: string, mimeType: string, rationale: string,
    parts: { type: 'array', items: closed({ partNumber: { type: 'integer' }, etag: string }) } }) },
];
const fresh = { availabilityFreshness: 'fresh', availabilityKnown: true };
const row = { id: 'wan-3-prime', name: 'WAN 3 Prime', modality: 'video', tool: 'generate_video', operations: ['generate'], inputs: ['text', 'image', 'video'], availability: 'available' };
const model = { ...row, settings: {
  duration: { min: 2, max: 15 }, ratio: { values: ['16:9', '9:16'] }, generateAudio: true, referenceImages: { max: 4 },
  referenceVideo: true, referenceVideos: { max: 3 },
} };
const editOnly = { ...row, id: 'edit-only', name: 'Edit only', operations: ['edit'] };
const plain = { ...row, id: 'plain', name: 'Plain', inputs: ['text', 'image'] };

function runway({ credits = 60, exactCredits = credits, generate = { taskId: 'runway-task-1' }, task } = {}) {
  state.call.mockImplementation(async (name, args) => {
    if (name === 'list_models') return { structuredContent: { ...fresh, models: [row, editOnly, plain] } };
    if (name === 'get_model') return { structuredContent: { ...fresh, model } };
    if (name === 'estimate_cost') {
      const value = args.referenceVideo.url.includes('staged') ? exactCredits : credits;
      if (value === null) throw Object.assign(new Error('Runway rejected the request'), { code: 'RUNWAY_CREATIVE_ERROR', status: 502 });
      return { structuredContent: { credits: value } };
    }
    if (name === 'get_task') return { structuredContent: task ?? { taskId: args.id, status: 'RUNNING' } };
    if (generate instanceof Error) throw generate;
    return { structuredContent: generate };
  });
}
const callsTo = (name) => state.call.mock.calls.filter(([tool]) => tool === name).map(([, args]) => args);
const untouched = () => { expect(callsTo('generate_video')).toEqual([]); expect(state.uploadVideo).not.toHaveBeenCalled(); expect(state.uploadImages).not.toHaveBeenCalled(); };

async function film(script = SCRIPT) {
  const { id } = (await request(app).post('/api/writers-room/works').send({ title: 'Example Flight', kind: 'screenplay' })).body;
  await request(app).put(`/api/writers-room/works/${id}/draft`).send({ body: script });
  const base = `/api/writers-room/works/${id}/film/shots/ROW1/refine/reference`;
  const options = (await request(app).get(`${base}?source=rehearsal.mp4`)).body;
  const body = {
    ...options.draft, source: 'rehearsal.mp4', model: row.id, prompt: 'Two rows of passengers in daylight.', duration: 5, ratio: '16:9',
    images: [{ filename: 'mara-sheet.png' }, { filename: 'tobias-photo.png' }, { filename: 'cabin.png' }],
  };
  return { id, base, options, body, post: (path, data) => request(app).post(`${base}${path}`).send(data) };
}
const approved = (body, preview) => ({ ...body, expectedRevision: preview.revision, expectedCredits: preview.cost.credits });
const savedBody = async (id) => (await request(app).get(`/api/writers-room/works/${id}`)).body.activeDraftBody;

const PNG = Buffer.from('89504e470d0a1a0a0000000d', 'hex');
beforeEach(async () => {
  vi.resetAllMocks();
  state.seconds = 6;
  state.chips = [FACT];
  state.continuity.length = 0;
  state.listTools.mockResolvedValue(tools());
  runway();
  state.uploadVideo.mockResolvedValue({ url: 'https://media.runwayml.com/staged.mp4', durationSeconds: 6 });
  state.uploadImages.mockImplementation(async (_client, files) => files.map((_, index) => `https://media.runwayml.com/staged-${index + 1}.png`));
  state.download.mockResolvedValue({ buffer: Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(16)]) });
  for (const dir of [PATHS.images, PATHS.videos, PATHS.imageRefs]) await mkdir(dir, { recursive: true });
  for (const name of ['wide', 'reverse', 'mara-sheet', 'seats', 'extra']) await writeFile(join(PATHS.images, `${name}.png`), Buffer.concat([PNG, Buffer.from(name)]));
  for (const name of ['tobias-photo', 'cabin', 'unlinked']) await writeFile(join(PATHS.imageRefs, `${name}.png`), Buffer.concat([PNG, Buffer.from(name)]));
  for (const name of ['rehearsal.mp4', 'rehearsal.mov']) await writeFile(join(PATHS.videos, name), name);
});

describe('Film motion-reference take', () => {
  it('offers the source format to the model when the output is cropped', async () => {
    const { id, base, options } = await film();
    const saved = await request(app).put(`/api/writers-room/works/${id}/versions/${options.draft.draftVersionId}/finishing`)
      .send({ baseRevision: null, frame: { aspect: '4:3', height: 720, sourceAspect: '16:9', fit: 'crop' } });
    expect(saved.status).toBe(200);
    expect((await request(app).get(`${base}?source=rehearsal.mp4`)).body.frameAspect).toBe('16:9');
    untouched();
  });

  it('offers the rehearsal, linked guides and stills across the cut, and only models that can be quoted for both inputs', async () => {
    const { options, post } = await film();
    expect(options).toMatchObject({ connected: true, seconds: 5, frameAspect: '16:9', runs: [], facts: [{ label: 'Seat marks' }] });
    expect(options.motionTakes.map((take) => [take.filename, take.blocked === null])).toEqual([['rehearsal.mp4', true], ['rehearsal.mov', false]]);
    expect(options.guides.map(({ filename, role, name }) => [filename, role, name])).toEqual([
      ['mara-sheet.png', 'cast', 'Mara'], ['tobias-photo.png', 'cast', 'Tobias'], ['cabin.png', 'set', 'Cabin'], ['seats.png', 'continuity', 'Seat marks'],
      ['wide.png', 'still', 'this shot'], ['reverse.png', 'still', 'shot ROW2'],
    ]);
    expect(JSON.stringify(options)).not.toContain(PATHS.images);
    expect(state.call).not.toHaveBeenCalled();

    const live = (await post('/models', {})).body;
    expect(live.models).toEqual([expect.objectContaining({ id: row.id, video: expect.objectContaining({ min: 2, max: 15 }), images: expect.objectContaining({ max: 4, tagged: true }), ratios: ['16:9', '9:16'] })]);
    // The plural field Runway advertises but does not price is never the reason a model is offered.
    const unquoted = videoSchema();
    delete unquoted.properties.referenceVideo;
    state.listTools.mockResolvedValue(tools({ estimate: unquoted }));
    expect((await post('/models', {})).body).toMatchObject({ models: [], unavailable: [{ id: row.id, reason: expect.stringContaining('cannot quote') }] });
    untouched();
  });

  it('lists a 3D rehearsal first, although it is not in the cut', async () => {
    const { options } = await film(SCRIPT.replace('[[TAKE rehearsal.mov', '[[TAKE block.mp4 | 3D rehearsal 1 #rehearsal | rejected]]\n[[TAKE rehearsal.mov'));
    expect(options.motionTakes.map((take) => [take.filename, take.label])[0]).toEqual(['block.mp4', '3D rehearsal 1']);
    expect(options.motionTakes).toHaveLength(3);
  });

  it('hands the shot its continuity from the preloaded Film context instead of reloading the work', async () => {
    const { options } = await film();
    const [[scope, render]] = state.continuity;
    expect(scope).toEqual({ kind: 'film', id: expect.any(String), draftId: options.draft.draftVersionId, shotId: 'ROW1' });
    expect(render.context).toEqual({
      universeId: null, draftId: options.draft.draftVersionId, activeDraftId: options.draft.draftVersionId,
      shots: [
        expect.objectContaining({ sceneId: 'ROW1', stable: true }), expect.objectContaining({ sceneId: 'ROW2', stable: true }),
      ],
    });
  });

  it('previews roles, facts, omissions, prompt and credits without sharing the script or uploading', async () => {
    const { body, post } = await film();
    const { status, body: preview } = await post('/preview', { ...body, images: [{ filename: 'mara-sheet.png' }, { filename: 'extra.png', role: 'still', name: 'the window light' }] });
    expect(status, JSON.stringify(preview)).toBe(200);
    expect(preview).toMatchObject({ dryRun: true, use: 'motion-reference', source: { filename: 'rehearsal.mp4', durationSec: 6 }, cost: { credits: 60 }, blockers: [], settings: { duration: 5, ratio: '16:9', audio: false } });
    expect(preview.attachments.map(({ role, name, filename }) => [role, name, filename])).toEqual([
      ['motion', 'Reference video', 'rehearsal.mp4'], ['cast', '@mara', 'mara-sheet.png'], ['still', '@the_window_li', 'extra.png'],
    ]);
    expect(preview.omissions.map((item) => [item.kind, item.name])).toEqual([['cast', 'Tobias'], ['set', 'Cabin'], ['continuity', 'Seat marks']]);
    expect(preview.promptAdditions.map((item) => item.label)).toEqual(['What each reference is for', 'Seat marks']);
    expect(preview.effectivePrompt).toBe([body.prompt, ...preview.promptAdditions.map((item) => item.text)].join('\n\n'));
    expect(preview.effectivePrompt).toContain('@mara shows the face, hair and wardrobe of Mara.');
    untouched();
    expect(JSON.stringify(state.call.mock.calls)).not.toMatch(/Mara|passengers|rehearsal\.mp4/);
  });

  it('sends one reference video with tagged images, then files the clip as an alternate take', async () => {
    const { id, base, body, post } = await film();
    const preview = (await post('/preview', body)).body;
    const sent = await post('', approved(body, preview));
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    const [paid, ...again] = callsTo('generate_video');
    expect(again).toEqual([]);
    expect(paid).toEqual({
      model: row.id, promptText: preview.effectivePrompt, rationale: expect.any(String), duration: 5, ratio: '16:9', generateAudio: false,
      referenceVideo: { url: 'https://media.runwayml.com/staged.mp4', durationSeconds: 6 },
      referenceImages: [{ uri: 'https://media.runwayml.com/staged-1.png', tag: 'mara' }, { uri: 'https://media.runwayml.com/staged-2.png', tag: 'tobias' }, { uri: 'https://media.runwayml.com/staged-3.png', tag: 'cabin' }],
    });
    expect(callsTo('estimate_cost').at(-1)).toEqual(paid);
    const { run } = sent.body;
    expect(run).toMatchObject({ status: 'running', credits: 60, inputs: { motion: { filename: 'rehearsal.mp4' }, images: [{ filename: 'mara-sheet.png', role: 'cast', tag: 'mara' }, {}, {}] } });
    expect(await savedBody(id)).toBe(SCRIPT);

    const duplicate = await post('', approved(body, preview));
    expect([duplicate.status, duplicate.body.code]).toEqual([409, 'FILM_REFERENCE_DUPLICATE']);
    expect((await post(`/runs/${run.id}`, { action: 'check' })).body.status).toBe('running');
    runway({ task: { taskId: run.taskId, kind: 'video', status: 'SUCCEEDED', url: 'https://media.runwayml.com/result.mp4' } });
    const [filed] = await Promise.all([1, 2].map(() => post(`/runs/${run.id}`, { action: 'check' })));
    expect(filed.body, JSON.stringify(filed.body)).toMatchObject({ status: 'filed' });
    expect(state.download).toHaveBeenCalledOnce();
    // Every earlier line is untouched: the default still, the rehearsal and the other shot stay as they were.
    expect(await savedBody(id)).toBe(SCRIPT.replace('| Old pass]]', `| Old pass]]\n[[TAKE ${filed.body.filename} | Clip 3 · Motion reference · wan-3-prime]]`));
    const history = JSON.parse(await readFile(join(PATHS.data, 'video-history.json'), 'utf8'));
    expect(history[0]).toMatchObject({ motionReferenceFile: 'rehearsal.mp4', referenceImageFilenames: ['mara-sheet.png', 'tobias-photo.png', 'cabin.png'], modelId: 'runway-creative:wan-3-prime' });
    expect((await request(app).get(`${base}?source=rehearsal.mp4`)).body.runs).toHaveLength(1);
    expect((await post(`/runs/${run.id}`, { action: 'dismiss' })).status).toBe(409);
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  // #25940: peer sync merges the draft's row before its text is downloaded.
  it('imports a finished clip while the latest script text is still on its way, and files it when that text is here', async () => {
    const { id, body, post } = await film();
    const { run } = (await post('', approved(body, (await post('/preview', body)).body))).body;
    const url = `/api/writers-room/works/${id}`;
    const { activeDraftBody: _body, ...work } = (await request(app).get(url)).body;
    const newer = SCRIPT.replace('Tobias looks up at her.', 'Tobias looks away.');
    await mergeWorksFromSync([{ ...work, updatedAt: new Date(Date.parse(work.updatedAt) + 1).toISOString(), drafts: [{ ...work.drafts[0], contentHash: contentHash(newer) }] }]);
    const opened = (await request(app).get(url)).body;
    expect(opened).toMatchObject({ activeDraftBody: SCRIPT, activeDraftTextPending: true });
    const refused = await request(app).put(`${url}/draft`).send({ body: `${SCRIPT}\nMine.`, baseDraft: { id: work.activeDraftVersionId, contentHash: opened.drafts[0].contentHash } });
    expect([refused.status, refused.body.code]).toEqual([409, 'DRAFT_TEXT_PENDING']);

    runway({ task: { taskId: run.taskId, kind: 'video', status: 'SUCCEEDED', url: 'https://media.runwayml.com/result.mp4' } });
    const imported = (await post(`/runs/${run.id}`, { action: 'check' })).body;
    expect(imported).toMatchObject({ status: 'imported', message: expect.stringContaining('Media History') });
    expect(await savedBody(id)).toBe(SCRIPT);

    await applyPulledDraftBody({ workId: id, draftId: work.activeDraftVersionId, sha256: contentHash(newer) }, Buffer.from(newer), { via: 'peer-sync', peerId: 'peer-a' });
    await vi.waitFor(async () => expect(await savedBody(id)).toBe(newer.replace('| Old pass]]', `| Old pass]]\n[[TAKE ${imported.filename} | Clip 3 · Motion reference · wan-3-prime]]`)));
    await vi.waitFor(async () => expect((await post(`/runs/${run.id}`, { action: 'check' })).body).toMatchObject({ status: 'filed', message: null }));
    expect(state.download).toHaveBeenCalledOnce();
  });

  it('refuses a changed input, script or fact before anything is uploaded', async () => {
    const { id, body, post } = await film();
    const preview = (await post('/preview', body)).body;
    await writeFile(join(PATHS.images, 'mara-sheet.png'), Buffer.concat([PNG, Buffer.from('recast')]));
    const recast = await post('', approved(body, preview));
    expect([recast.status, recast.body.code]).toEqual([409, 'FILM_REFERENCE_STALE']);
    const again = (await post('/preview', body)).body;
    state.chips = [{ ...FACT, text: 'Mara holds seat 1B.' }];
    expect((await post('', approved(body, again))).body.code).toBe('FILM_REFERENCE_STALE');
    await request(app).put(`/api/writers-room/works/${id}/draft`).send({ body: `${SCRIPT}\nA bell rings.` });
    expect((await post('', approved(body, again))).body.code).toBe('FILM_STILLS_STALE');
    untouched();
  });

  it('names an unsupported combination instead of dropping an input', async () => {
    const { body, post } = await film();
    const refusal = async (change) => { const res = await post('/preview', { ...body, ...change }); return [res.status, res.body.error]; };
    expect(await refusal({ images: ['mara-sheet', 'wide', 'reverse', 'seats', 'extra'].map((name) => ({ filename: `${name}.png` })) })).toEqual([400, expect.stringContaining('0–4 reference images beside a motion reference; 5 are selected')]);
    expect(await refusal({ duration: 20 })).toEqual([400, expect.stringContaining('does not offer 20 seconds')]);
    expect(await refusal({ model: 'edit-only' })).toEqual([400, expect.stringContaining('no longer offers this model for a motion reference')]);
    expect(await refusal({ source: 'rehearsal.mov' })).toEqual([422, expect.stringContaining('MP4')]);
    // A reference folder file that is not linked to this film is not reachable by name.
    expect(await refusal({ images: [{ filename: 'unlinked.png' }] })).toEqual([409, expect.stringContaining('unlinked.png')]);
    state.seconds = 40;
    expect(await refusal({})).toEqual([400, expect.stringContaining('this take is 40 seconds')]);
    state.seconds = 6;
    const single = videoSchema();
    delete single.properties.referenceImages;
    state.listTools.mockResolvedValue(tools({ generate: single }));
    expect(await refusal({})).toEqual([400, expect.stringContaining('does not accept reference images beside a motion reference')]);
    untouched();
  });

  it('never charges on a missing or different quote, and never resends an unconfirmed request', async () => {
    const { base, body, post } = await film();
    runway({ credits: null });
    const unquoted = (await post('/preview', body)).body;
    expect(unquoted).toMatchObject({ cost: { credits: null }, blockers: [{ code: 'FILM_REFERENCE_QUOTE_UNAVAILABLE' }] });
    runway();
    const preview = (await post('/preview', body)).body;
    expect((await post('', { ...approved(body, preview), expectedCredits: 10 })).body.code).toBe('FILM_REFERENCE_QUOTE_CHANGED');
    untouched();
    for (const exactCredits of [90, null]) {
      runway({ exactCredits });
      const changed = await post('', approved(body, preview));
      expect([changed.status, changed.body.code]).toEqual([409, 'RUNWAY_CREATIVE_QUOTE_CHANGED']);
    }
    expect(callsTo('generate_video')).toEqual([]);

    runway({ generate: new Error('socket closed') });
    expect((await post('', approved(body, preview))).status).toBe(500);
    runway();
    const blocked = await post('', approved(body, preview));
    expect(blocked.body.code).toBe('FILM_REFERENCE_UNCONFIRMED');
    expect(callsTo('generate_video')).toHaveLength(1);
    const { runs } = (await request(app).get(`${base}?source=rehearsal.mp4`)).body;
    expect(runs.map((run) => run.status)).toEqual(['failed', 'failed', 'unknown']);
    await post(`/runs/${runs[2].id}`, { action: 'dismiss' });
    expect((await post('', approved(body, preview))).status).toBe(202);
  });

  it('records why Runway refused the call or failed the clip on the run', async () => {
    const { base, body, post } = await film();
    const reason = 'Moderation refusal: Likeness flagged';
    const runs = async () => (await request(app).get(`${base}?source=rehearsal.mp4`)).body.runs;
    runway();
    const preview = (await post('/preview', body)).body;
    const { run } = (await post('', approved(body, preview))).body;
    runway({ task: { taskId: run.taskId, status: 'FAILED', failure: 'Likeness flagged', failureCode: 'SAFETY' } });
    expect((await post(`/runs/${run.id}`, { action: 'check' })).body).toMatchObject({ status: 'failed', failure: { kind: 'moderation' } });
    expect((await runs())[0].message).toContain(reason);

    await post(`/runs/${run.id}`, { action: 'dismiss' });
    runway({ generate: Object.assign(new Error(`Runway rejected the request. ${reason}`), { code: 'RUNWAY_CREATIVE_ERROR', status: 502 }) });
    expect((await post('', approved(body, preview))).body.error).toContain(reason);
    expect((await runs()).at(-1)).toMatchObject({ status: 'unknown', message: expect.stringContaining(reason) });
  });

  it('makes a shot test stale when an input it was judged on changes', async () => {
    const { id, body, post } = await film();
    const { draftVersionId, expectedContentHash, ...reference } = body;
    const tests = `/api/writers-room/works/${id}/film/shot-tests`;
    const test = { draftVersionId, expectedContentHash, shotId: 'ROW1', condition: 'Both rows stay occupied and Mara turns to face Tobias.', reference };
    const plan = (await request(app).post(`${tests}/preview`).send(test)).body;
    expect(plan).toMatchObject({ route: 'clip', lane: 'runway-creative', model: row.id, credits: 60, estimateUsd: null, blockers: [] });
    expect((await request(app).post(tests).send(test)).body.code).toBe('FILM_REFERENCE_APPROVAL');
    untouched();
    const preview = (await post('/preview', body)).body;
    const queued = await request(app).post(tests).send({ ...test, reference: { ...reference, expectedRevision: preview.revision, expectedCredits: 60 } });
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    expect(queued.body).toMatchObject({ lane: 'runway-creative', inputs: { motion: { filename: 'rehearsal.mp4' } }, run: { status: 'running' } });
    await request(app).post(`${tests}/${queued.body.id}/record`).send({ coverage: 'clip', media: 'rehearsal.mp4', observations: [] });
    const changedPrompt = { ...reference, prompt: 'Two rows of passengers in afternoon light.' };
    const other = await request(app).post(`${tests}/preview`).send({ ...test, reference: changedPrompt });
    expect(other.status, JSON.stringify(other.body)).toBe(200);
    const path = join(PATHS.data, 'film-shot-tests', `${id}.json`);
    const saved = await readJSONFile(path);
    const [recorded] = saved.tests;
    await atomicWrite(path, { ...saved, tests: [
      recorded,
      { ...recorded, id: 'duplicate', request: Object.fromEntries(Object.entries(recorded.request).reverse()) },
      { ...recorded, id: 'different-prompt', request: { ...recorded.request, reference: changedPrompt }, basis: other.body.basis },
    ] });

    const list = () => request(app).get(`${tests}?draftVersionId=${draftVersionId}&expectedContentHash=${expectedContentHash}`);
    const current = async () => (await list()).body.tests[0].current;
    vi.clearAllMocks();
    const unchanged = await list();
    expect(unchanged.status, JSON.stringify(unchanged.body)).toBe(200);
    expect(unchanged.body.tests.map(item => item.current)).toEqual([true, true, true]);
    expect(referenceTestBasis).toHaveBeenCalledTimes(2);
    expect(sha256File.mock.calls.map(([file]) => file).sort()).toEqual([
      join(PATHS.videos, 'rehearsal.mp4'), join(PATHS.images, 'mara-sheet.png'),
      join(PATHS.imageRefs, 'tobias-photo.png'), join(PATHS.imageRefs, 'cabin.png'),
    ].sort());
    await writeFile(join(PATHS.images, 'extra.png'), 'an unrelated still');
    expect(await current()).toBe(true);
    const original = await readFile(join(PATHS.imageRefs, 'tobias-photo.png'));
    await writeFile(join(PATHS.imageRefs, 'tobias-photo.png'), 'a different person');
    expect(await current()).toBe(false);
    await writeFile(join(PATHS.imageRefs, 'tobias-photo.png'), original);
    expect(await current()).toBe(true);
    await writeFile(join(PATHS.videos, 'rehearsal.mp4'), 'a new blocking pass');
    expect(await current()).toBe(false);
  });

  it('leaves the single-source edit and its models as they were', async () => {
    const { id, body } = await film();
    const refine = `/api/writers-room/works/${id}/film/shots/ROW1/refine`;
    const edit = await request(app).post(`${refine}/preview`).send({ draftVersionId: body.draftVersionId, expectedContentHash: body.expectedContentHash, source: 'rehearsal.mp4', backend: 'runway-creative', prompt: 'Relight.' });
    expect(edit.status).toBe(400);
    const { CLIP_REFINEMENT_BACKENDS } = await import('../../lib/video/clipRefinementRequest.js');
    expect(CLIP_REFINEMENT_BACKENDS).toEqual(['gemini', 'fal', 'fal-kling-o3']);
  });
});
