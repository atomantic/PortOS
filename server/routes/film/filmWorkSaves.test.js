// What a save of a film sends to open pages, and what a page is sent when it asks for the settings of one version (#28455).
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rm } from 'node:fs/promises';
import { makePathsProxy, lazyTempDataRoot } from '../../lib/mockPathsDataRoot.js';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { socketEventContract } from '../../lib/socketEventContracts.js';

vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-saves-') }));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: vi.fn(async () => []) }));
const emitToOperators = vi.hoisted(() => vi.fn());
vi.mock('../../services/socketIo.js', async (importOriginal) => ({ ...(await importOriginal()), emitToOperators }));

const { default: writersRoomRoutes } = await import('../writersRoom.js');
const { setupDomainBridges } = await import('../../services/socket/domainBridges.js');
const { setupSimpleBridges } = await import('../../services/socket/simpleBridges.js');
const { emitRecordInvalidated } = await import('../../services/sharing/recordEvents.js');
const { ensureWorkMediaCollection, getWork } = await import('../../services/writersRoom/local.js');
const { saveManifest } = await import('../../services/writersRoom/workManifest.js');
const { onceDraftTextArrives, editActiveDraftBody } = await import('../../services/writersRoom/drafts.js');

const app = express();
app.use(express.json());
app.use('/api/writers-room', writersRoomRoutes);
app.use(errorMiddleware);
setupDomainBridges({ broadcast: vi.fn() }, { invalidateMindVisibility: vi.fn() });
setupSimpleBridges();

afterAll(() => rm(lazyTempDataRoot('portos-film-saves-'), { recursive: true, force: true }));

const SCRIPT = 'EXT. PIER\n[[SHOT A1 8s | Wide]]\nFog rolls in.';
const sent = () => emitToOperators.mock.calls.filter(([channel]) => channel === 'writers-room:work-changed').map(([, payload]) => payload);

let id;
let draftId;
let url;
const send = (method, path, body, origin) => {
  const call = request(app)[method](`${url}${path}`);
  return (origin ? call.set('X-PortOS-Origin', origin) : call).send(body);
};
const ok = async (call) => {
  const reply = await call;
  expect(reply.status, JSON.stringify(reply.body)).toBeLessThan(300);
  return reply.body;
};
const hashOf = async () => (await getWork(id)).drafts.find((draft) => draft.id === draftId).contentHash;

beforeEach(async () => {
  const work = await ok(request(app).post('/api/writers-room/works').send({ title: 'Example Reel', kind: 'screenplay' }));
  ({ id, activeDraftVersionId: draftId } = work);
  url = `/api/writers-room/works/${id}`;
  await ok(send('put', '/draft', { body: SCRIPT }));
  emitToOperators.mockClear();
});

describe('the events of one save', () => {
  const slot = (part, body) => [part, async (origin) => send('put', `/versions/${draftId}/${part}`, await body(), origin)];
  const SAVES = [
    slot('finishing', () => ({ baseRevision: null, shots: { A1: { mirror: true } } })),
    slot('soundtrack', () => ({ baseRevision: null, tracks: [] })),
    slot('previz', async () => ({ baseRevision: null, baseContentHash: await hashOf(), previz: { cast: [], shots: {} } })),
    ['body', async (origin) => send('put', '/draft', { body: `${SCRIPT}\nEnd.` }, origin)],
  ];

  it.each(SAVES)('sends one event for a save of %s, with the name of the tab that saved', async (part, save) => {
    await ok(save('tab-a'));
    expect(sent()).toEqual([{ workId: id, draftId, part, origin: 'tab-a' }]);
    const { properties } = socketEventContract('writers-room:work-changed', 'server-to-client').payloadSchema;
    expect(Object.keys(properties)).toEqual(expect.arrayContaining(Object.keys(sent()[0])));
  });

  it.each(SAVES)('names no tab for a save of %s by a caller that sends none, or a name that is not one', async (part, save) => {
    await ok(save());
    await ok(send('put', '/draft', { body: 'Another text.' }, 'not a name'));
    expect(sent()).toEqual([{ workId: id, draftId, part }, { workId: id, draftId, part: 'body' }]);
  });

  it('names no tab when an agent changes one shot', async () => {
    await ok(send('patch', `/versions/${draftId}/finishing`, { shots: { A1: { mirror: true } } }, 'tab-a'));
    expect(sent()).toEqual([{ workId: id, draftId, part: 'finishing' }]);
  });

  it('sends one event for a title, a new version and a switch', async () => {
    await ok(send('patch', '', { title: 'Renamed' }));
    const { activeDraftVersionId: second } = await ok(send('post', '/versions', {}));
    await ok(send('patch', `/versions/${draftId}`));
    expect(sent()).toEqual([
      { workId: id, draftId: null, part: 'meta' }, { workId: id, draftId: second, part: 'body' }, { workId: id, draftId, part: 'body' },
    ]);
  });

  it('names no tab for a take that the server files because the tab saved the text it waited for', async () => {
    const filed = new Promise((resolve, reject) => {
      onceDraftTextArrives(draftId, 'take', () => editActiveDraftBody(id, draftId, (body) => `${body}\n[[TAKE late.mp4]]`).then(resolve, reject));
    });
    await ok(send('put', '/draft', { body: `${SCRIPT}\nEnd.` }, 'tab-a'));
    await filed;
    expect(sent()).toEqual([{ workId: id, draftId, part: 'body', origin: 'tab-a' }, { workId: id, draftId, part: 'body' }]);
  });

  it('still asks for everything when another machine or a save without an event of its own changed the work', async () => {
    emitRecordInvalidated('writersRoomWork', id);
    await ensureWorkMediaCollection(id);
    await saveManifest(id, await getWork(id));
    expect(sent()).toEqual(Array(3).fill({ workId: id, draftId: null, part: 'all' }));
  });
});

describe('the settings of one version', () => {
  const SETTINGS = ['soundtrack', 'finishing', 'previz', 'audioCue'];
  let second;
  beforeEach(async () => {
    second = (await ok(send('post', '/versions', {}))).activeDraftVersionId;
    const third = (await ok(send('post', '/versions', {}))).activeDraftVersionId;
    const manifest = await getWork(id);
    manifest.drafts = manifest.drafts.map((draft, index) => ({ ...draft, ...Object.fromEntries(SETTINGS.map((part) => [part, { revision: `${part}-${index}` }])) }));
    // A version without settings of its own, which must not look like one whose settings were left out.
    for (const part of SETTINGS) delete manifest.drafts[2][part];
    await saveManifest(id, { ...manifest, activeDraftVersionId: third });
  });
  const read = (query = '') => ok(send('get', query));
  const without = ({ soundtrack: _soundtrack, finishing: _finishing, previz: _previz, audioCue: _audioCue, ...draft }) => ({ ...draft, slotsOmitted: true });

  it('answers as before without `slotsFor`, and for a query it does not know', async () => {
    const whole = { ...await getWork(id), activeDraftBody: SCRIPT };
    expect(whole.drafts[0].finishing).toEqual({ revision: 'finishing-0' });
    expect(await read()).toEqual(whole);
    expect(await read('?view=full')).toEqual(whole);
  });

  it('keeps those of the named version and of the active one, and leaves out the others', async () => {
    const whole = await read();
    const [first, middle, active] = whole.drafts;
    expect(active).not.toHaveProperty('finishing');
    // The Film page asks this way, so the answer also says which of the film's files are not here.
    expect(await read(`?slotsFor=${second}`)).toEqual({ ...whole, missingFiles: [], drafts: [without(first), middle, active] });
    expect(await read('?slotsFor=active')).toEqual({ ...whole, missingFiles: [], drafts: [without(first), without(middle), active] });
    // Only the answer is different.
    expect(await read()).toEqual(whole);
  });

  it('sends the settings of the version that a switch opens', async () => {
    const [first, middle, active] = (await read()).drafts;
    const switched = await ok(send('patch', `/versions/${draftId}?slotsFor=${draftId}`));
    expect(switched).toMatchObject({ activeDraftVersionId: draftId, activeDraftBody: SCRIPT });
    expect(switched.drafts).toEqual([first, without(middle), without(active)]);
    expect((await ok(send('patch', `/versions/${second}`))).drafts).toEqual([first, middle, active]);
  });

  it('refuses a `slotsFor` that is no single name', async () => {
    expect((await send('get', '?slotsFor=a&slotsFor=b')).status).toBe(400);
    expect((await send('patch', `/versions/${draftId}?slotsFor=`)).status).toBe(400);
    expect((await getWork(id)).activeDraftVersionId).not.toBe(draftId);
  });
});
