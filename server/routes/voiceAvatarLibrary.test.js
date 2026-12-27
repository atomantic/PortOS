import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy, mockNoPeerSync } from '../lib/mockPathsDataRoot.js';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { request } from '../lib/testHelper.js';
import { hostControlApp, REMOTE_ADDRESS } from '../test/helpers/hostControlTestHarness.js';
import { defaultRequestBody } from '../lib/defaultRequestBody.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { isHostControlRoute } from '../lib/hostControlRoutes.js';
import { PATHS } from '../lib/fileUtils.js';
import { buildProceduralHumanoidGlb } from '../lib/humanoidAvatars/proceduralHumanoidGlb.js';
import { getVoiceRigModelUrl } from '../lib/voice/riggedAvatar.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-avatar-library-') }));
vi.mock('../services/sharing/peerSync.js', () => mockNoPeerSync());
vi.mock('../services/socketIo.js', () => ({ emitToOperators: vi.fn(), emitToOperatorsOn: vi.fn() }));

const { default: router } = await import('./voiceAvatar.js');
const { default: humanoidRouter } = await import('./humanoidAvatars.js');
const { getActiveAvatarFilename, loadAvatarPortrait, normalizeChannels } = await import('../services/voice/avatarLibrary.js');
const { AVATAR_CHANNEL_LABEL_MAX } = await import('../lib/voice/channels.js');
const { emitToOperators } = await import('../services/socketIo.js');
const { getSettings } = await import('../services/settings.js');
const { createHumanoidAvatar, deleteHumanoidAvatar, importMetaHumanAvatar, updateHumanoidAvatar } = await import('../services/humanoidAvatars/humanoidAvatarService.js');

const base = '/api/voice/avatar';
const app = express();
app.use(express.json());
app.use(defaultRequestBody);
app.use(base, router);
app.use('/api/humanoid-avatars', humanoidRouter);
app.use(errorMiddleware);
afterAll(cleanupTempDataRoots);

const png = (color) => sharp({ create: { width: 800, height: 600, channels: 3, background: color } }).png().toBuffer();

beforeEach(async () => {
  await rm(join(PATHS.data, 'media-collections'), { recursive: true, force: true });
  await rm(join(PATHS.data, 'settings.json'), { force: true });
  await mkdir(PATHS.images, { recursive: true });
});

it('keeps library writes behind host control while reads stay open', () => {
  expect(isHostControlRoute('GET', base + '/library')).toBe(false);
  expect(isHostControlRoute('POST', base + '/library')).toBe(true);
  expect(isHostControlRoute('DELETE', base + '/library/face.png')).toBe(true);
  expect(isHostControlRoute('PUT', base + '/channels')).toBe(true);
});

it('files gallery images into the fixed Avatars collection and assigns them to channels', async () => {
  const empty = await request(app).get(base + '/library');
  expect(empty.status).toBe(200);
  expect(empty.body).toMatchObject({ collectionId: 'avatars', collectionName: 'Avatars', avatars: [], active: 0 });
  expect(empty.body.channels).toHaveLength(6);
  expect(empty.body.channels.every((channel) => channel.avatar === null && channel.label === '')).toBe(true);

  expect((await request(app).post(base + '/library').send({ filename: 'missing.png' })).status).toBe(404);
  expect((await request(app).post(base + '/library').send({ filename: '../settings.json' })).status).toBe(400);

  await writeFile(join(PATHS.images, 'face.png'), await png('#336699'));
  const added = await request(app).post(base + '/library').send({ filename: 'face.png' });
  expect(added.status).toBe(200);
  expect(added.body.avatars.map((avatar) => avatar.filename)).toEqual(['face.png']);
  // Re-adding is idempotent.
  expect((await request(app).post(base + '/library').send({ filename: 'face.png' })).body.avatars).toHaveLength(1);

  const channels = added.body.channels.map((channel, index) => (index === 2 ? { label: 'Scout', avatar: 'face.png' } : channel));
  expect((await request(app).put(base + '/channels').send({ channels: channels.slice(0, 5) })).status).toBe(400);
  expect((await request(app).put(base + '/channels').send({ active: 6 })).status).toBe(400);
  expect((await request(app).put(base + '/channels').send({})).status).toBe(400);
  const saved = await request(app).put(base + '/channels').send({ channels, active: 2 });
  expect(saved.status).toBe(200);
  expect(saved.body.active).toBe(2);
  expect(saved.body.channels[2]).toEqual({ label: 'Scout', avatar: 'face.png', agent: {} });
  expect(await getActiveAvatarFilename()).toBe('face.png');

  const removed = await request(app).delete(base + '/library/face.png');
  expect(removed.status).toBe(200);
  expect(removed.body.avatars).toEqual([]);
  expect(removed.body.channels[2]).toEqual({ label: 'Scout', avatar: null, agent: {} });
  expect(await getActiveAvatarFilename()).toBeNull();
});

it('renders an assigned avatar as a 512px square JPEG and falls back to the default face', async () => {
  await writeFile(join(PATHS.images, 'wide.png'), await png('#aa3311'));
  const jpeg = await loadAvatarPortrait('wide.png');
  const meta = await sharp(jpeg).metadata();
  expect(meta).toMatchObject({ format: 'jpeg', width: 512, height: 512 });

  await writeFile(join(PATHS.images, 'broken.png'), 'not an image');
  expect(await loadAvatarPortrait('broken.png')).toBeNull();
  expect(await loadAvatarPortrait('not-synced-yet.png')).toBeNull();
  expect(await loadAvatarPortrait('../settings.json')).toBeNull();
});

it('preserves omitted fields on partial channel updates, emits library change events, and sanitizes stored channels', async () => {
  vi.clearAllMocks();
  await writeFile(join(PATHS.images, 'pilot.png'), await png('#224466'));
  const added = await request(app).post(base + '/library').send({ filename: 'pilot.png' });
  expect(emitToOperators).toHaveBeenCalledWith('voice:avatar:library:changed');

  const channels = added.body.channels.map((ch, idx) => (idx === 1 ? { label: 'Pilot', avatar: 'pilot.png' } : ch));
  await request(app).put(base + '/channels').send({ channels });
  const activeOnly = await request(app).put(base + '/channels').send({ active: 1 });
  expect(activeOnly.status).toBe(200);
  expect(activeOnly.body.active).toBe(1);
  expect(activeOnly.body.channels[1]).toEqual({ label: 'Pilot', avatar: 'pilot.png', agent: {} });

  // A channel's agent keeps only the overrides it was given; the rest inherit.
  const tuned = activeOnly.body.channels.map((ch, idx) => (idx === 1
    ? { ...ch, agent: { voiceId: 'qwen3:warm', provider: 'ollama', name: '  Scout ', traits: ['dry', 'dry', ''] } }
    : ch));
  const withAgent = await request(app).put(base + '/channels').send({ channels: tuned });
  expect(withAgent.status).toBe(200);
  expect(withAgent.body.channels[1].agent).toEqual({
    voiceId: 'qwen3-tts:warm', provider: 'ollama', model: 'auto', name: 'Scout', traits: ['dry'],
  });
  const badAgent = await request(app).put(base + '/channels').send({
    channels: tuned.map((ch, idx) => (idx === 1 ? { ...ch, agent: { temperature: 2 } } : ch)),
  });
  expect(badAgent.status).toBe(400);

  // Single-channel edits merge server-side, so overlapping edits to different fields both land.
  expect(isHostControlRoute('PATCH', base + '/channels/1')).toBe(true);
  await request(app).patch(base + '/channels/1').send({ agent: null });
  await Promise.all([
    request(app).patch(base + '/channels/1').send({ label: 'Ranger' }),
    request(app).patch(base + '/channels/1').send({ agent: { speechStyle: 'dry' } }),
  ]);
  const merged = await request(app).get(base + '/library');
  expect(merged.body.channels[1]).toEqual({ label: 'Ranger', avatar: 'pilot.png', agent: { speechStyle: 'dry' } });
  // Agent edits merge field by field: overlapping edits keep each other, null clears one, agent: null clears all.
  await Promise.all([
    request(app).patch(base + '/channels/1').send({ agent: { name: 'Scout' } }),
    request(app).patch(base + '/channels/1').send({ agent: { provider: 'ollama', model: 'm' } }),
  ]);
  const fieldWise = await request(app).patch(base + '/channels/1').send({ agent: { speechStyle: null } });
  expect(fieldWise.body.channels[1].agent).toEqual({ name: 'Scout', provider: 'ollama', model: 'm' });
  const cleared = await request(app).patch(base + '/channels/1').send({ agent: { provider: null } });
  expect(cleared.body.channels[1].agent).toEqual({ name: 'Scout' });
  expect((await request(app).patch(base + '/channels/1').send({ agent: null })).body.channels[1].agent).toEqual({});
  expect((await request(app).patch(base + '/channels/6').send({ label: 'x' })).status).toBe(400);
  expect((await request(app).patch(base + '/channels/1').send({})).status).toBe(400);

  const sanitized = normalizeChannels({
    active: 99,
    channels: [
      { label: '  ' + 'x'.repeat(80), avatar: '../escape.png' },
      null,
      { label: 'Valid', avatar: 'ok.png' },
    ],
  });
  expect(sanitized.active).toBe(0);
  expect(sanitized.channels).toHaveLength(6);
  expect(sanitized.channels[0]).toEqual({ label: 'x'.repeat(AVATAR_CHANNEL_LABEL_MAX), avatar: null, agent: {} });
  expect(sanitized.channels[1]).toEqual({ label: '', avatar: null, agent: {} });
  expect(sanitized.channels[2]).toEqual({ label: 'Valid', avatar: 'ok.png', agent: {} });
});

it('binds generated and Cast-filed GLBs to specific channels using their existing local assets', async () => {
  const { glb } = buildProceduralHumanoidGlb({});
  const modelDir = join(PATHS.data, 'humanoid-avatars', 'voice-fixture');
  await mkdir(modelDir, { recursive: true });
  await mkdir(PATHS.models, { recursive: true });
  await writeFile(join(modelDir, 'avatar.glb'), glb);
  await writeFile(join(PATHS.models, 'cast-voice-fixture.glb'), glb);

  const camera = { height: 0.42, target: [0, 1.6, 0] };
  const editorRig = { humanoidAvatarId: 'voice-fixture', sourceAvatar: null, camera };
  const castRig = { mediaKey: 'cast-voice-fixture.glb', sourceAvatar: 'fallback.png', camera };
  const setRig = (index, rig) => request(app).patch(`${base}/channels/${index}`).send({ renderer: 'rigged', rig });
  await request(app).patch(base + '/channels/2').send({ label: 'Scout', avatar: 'fallback.png' });

  expect((await setRig(1, editorRig)).status).toBe(200);
  expect((await setRig(2, castRig)).status).toBe(200);
  expect((await setRig(1, { ...editorRig, mediaKey: castRig.mediaKey })).status).toBe(400);
  expect((await setRig(1, { ...editorRig, humanoidAvatarId: '../voice-fixture' })).status).toBe(400);
  expect((await setRig(1, { ...editorRig, humanoidAvatarId: 'missing' })).status).toBe(404);

  // Even if a new build supplies framing later, legacy absolute camera
  // coordinates cannot be reprojected without the original base.
  await writeFile(join(modelDir, 'record.json'), JSON.stringify({
    id: 'voice-fixture', spec: { name: 'Guide' }, build: { backend: 'procedural', portraitCamera: { height: .56, target: [0, 2, 0] } },
  }));
  const library = await request(app).get(base + '/library');
  expect(library.body.active).toBe(0);
  expect(library.body.channels[1]).toMatchObject({ renderer: 'rigged', rig: editorRig });
  expect(library.body.channels[2]).toMatchObject({ label: 'Scout', avatar: 'fallback.png', renderer: 'rigged', rig: castRig });
  expect((await getSettings()).voiceAvatarChannels.channels[1].rig).toEqual(editorRig);
});

it('refreshes an assigned humanoid after edits and falls back on deletion without changing the agent', async () => {
  const { avatar } = await createHumanoidAvatar({ spec: { name: 'Scout' }, backend: 'procedural' });
  const rig = { humanoidAvatarId: avatar.id, sourceAvatar: null };
  const agent = { name: 'Operator', voiceId: 'piper:alba' };
  const assigned = await request(app).patch(base + '/channels/0').send({ rig, agent, renderer: 'rigged' });
  expect(assigned.status).toBe(200);
  expect(getVoiceRigModelUrl(assigned.body.channels[0].rig)).toBe(avatar.modelUrl);
  const readChannel = async () => (await request(app).get(base + '/library')).body.channels[0];
  const changed = 'voice:avatar:library:changed';

  vi.clearAllMocks();
  await updateHumanoidAvatar(avatar.id, { spec: { name: 'Guide' } });
  expect(emitToOperators).toHaveBeenCalledWith(changed);
  const renamed = await readChannel();
  expect(renamed.rig.humanoidName).toBe('Guide');
  expect(getVoiceRigModelUrl(renamed.rig)).toBe(avatar.modelUrl);

  vi.clearAllMocks();
  const { avatar: rebuilt } = await updateHumanoidAvatar(avatar.id, { spec: { body: { heightCm: 202 } } });
  expect(emitToOperators).toHaveBeenCalledWith(changed);
  expect(rebuilt.modelUrl).not.toBe(avatar.modelUrl);
  expect(getVoiceRigModelUrl((await readChannel()).rig)).toBe(rebuilt.modelUrl);

  // A full edit from a stale library view cannot pin a past build or name.
  const echoed = await request(app).put(base + '/channels').send({ channels: assigned.body.channels });
  expect(echoed.status).toBe(200);
  expect(echoed.body.channels[0].rig).toMatchObject({ humanoidName: 'Guide', revision: rebuilt.build.builtAt });
  expect((await getSettings()).voiceAvatarChannels.channels[0].rig).toEqual(rig);

  vi.clearAllMocks();
  await deleteHumanoidAvatar(avatar.id);
  expect(emitToOperators).toHaveBeenCalledWith(changed);
  const missing = await readChannel();
  expect(missing).toMatchObject({ agent, rig: { ...rig, unavailable: true } });
  expect(getVoiceRigModelUrl(missing.rig)).toBeNull();
});

it('keeps custom framing relative to the head through a taller rebuild, full channel edits and reset', async () => {
  const { avatar } = await createHumanoidAvatar({ spec: { body: { heightCm: 152 } }, backend: 'procedural' });
  const origin = avatar.build.portraitCamera;
  const rig = { humanoidAvatarId: avatar.id, sourceAvatar: null };
  const camera = { height: origin.height * .8, target: [origin.target[0] + .021, origin.target[1] - .036, origin.target[2]] };
  const assign = model => request(app).patch(base + '/channels/0').send({ renderer: 'rigged', rig: model });
  const stored = async () => (await getSettings()).voiceAvatarChannels.channels[0].rig;
  const assigned = await assign({ ...rig, camera });
  expect(assigned.status).toBe(200);
  expect(assigned.body.channels[0].rig.camera).toEqual(camera);
  expect(assigned.body.channels[0].rig).not.toHaveProperty('cameraBase');
  expect((await assign({ ...rig, camera, cameraBase: origin })).status).toBe(400);
  await request(app).patch(base + '/channels/0').send({ label: 'Guide' });
  expect(await stored()).toEqual({ ...rig, camera, cameraBase: origin });

  const { avatar: taller } = await updateHumanoidAvatar(avatar.id, { spec: { body: { heightCm: 205 } } });
  const current = taller.build.portraitCamera;
  const library = (await request(app).get(base + '/library')).body;
  const adjusted = library.channels[0].rig.camera;
  expect(current.target[1]).toBeGreaterThan(origin.target[1]);
  expect(adjusted.height / current.height).toBeCloseTo(.8);
  expect((adjusted.target[0] - current.target[0]) / current.height).toBeCloseTo(.021 / origin.height);
  expect((adjusted.target[1] - current.target[1]) / current.height).toBeCloseTo(-.036 / origin.height);
  for (const channels of [assigned.body.channels, library.channels]) {
    const saved = await request(app).put(base + '/channels').send({ channels });
    expect(saved.status).toBe(200);
    expect(saved.body.channels[0].rig.camera).toEqual(adjusted);
    expect(await stored()).toEqual({ ...rig, camera, cameraBase: origin });
  }
  expect((await assign(rig)).status).toBe(200);
  expect(await stored()).toEqual(rig);
});

it('refreshes a MetaHuman look in the call without storing it on the channel or changing the GLB revision', async () => {
  const model = buildProceduralHumanoidGlb({});
  const { avatar } = await importMetaHumanAvatar({
    filename: 'fixture.glb', dataBase64: Buffer.from(model.glb).toString('base64'),
  });
  const rig = { humanoidAvatarId: avatar.id, sourceAvatar: null };
  const assigned = await request(app).patch(base + '/channels/0').send({ renderer: 'rigged', rig });
  expect(assigned.status).toBe(200);
  expect(assigned.body.channels[0].rig).not.toHaveProperty('portraitLook');
  // This export has separate tongue and lip meshes. Frame the whole face.
  expect(assigned.body.channels[0].rig.portraitCamera).toEqual(model.portraitCamera);

  const edit = portraitLook => request(app).patch(`/api/humanoid-avatars/${avatar.id}`).send({ spec: { portraitLook } });
  for (const invalid of [
    { studio: 'false' }, { iris: 'red' }, { brows: -1 }, { finish: 1.1 }, { light: null },
    { fit: null }, { fit: [] }, { fit: { neckWidth: -1.1 } }, { fit: { hairVolume: 1.1 } },
    { fit: { jawWidth: '0' } }, { fit: { jaw_drop: .7 } },
  ]) {
    expect((await edit(invalid)).status).toBe(400);
  }
  vi.clearAllMocks();
  const fit = { jawWidth: -.1, neckWidth: .2, hairVolume: 1, hairLength: -.4, collarHeight: .25, lapelWidth: -.5, weave: -1 };
  const saved = await edit({ iris: 'green', brows: 0, fit, extra: 'ignored' });
  const look = { studio: true, iris: 'green', brows: 0, finish: .5, light: .5, fit };
  expect(saved.status).toBe(200);
  expect(saved.body.avatar.spec.portraitLook).toEqual(look);
  expect(emitToOperators).toHaveBeenCalledWith('voice:avatar:library:changed');

  // A second channel wears the independent Cast copy of this same build.
  const snapshot = { mediaKey: 'cast-snapshot.glb', sourceAvatar: null, portraitCamera: model.portraitCamera, portraitLook: look };
  await mkdir(PATHS.models, { recursive: true });
  await writeFile(join(PATHS.models, snapshot.mediaKey), model.glb);
  const cast = await request(app).patch(base + '/channels/1').send({ renderer: 'rigged', rig: snapshot });
  expect(cast.status).toBe(200);
  expect(cast.body.channels[1].rig).toEqual(snapshot);
  const { channels } = (await request(app).get(base + '/library')).body;
  expect(channels[0].rig.portraitLook).toEqual(look);
  expect(getVoiceRigModelUrl(channels[0].rig)).toBe(avatar.modelUrl);

  // A library open before the last edit must not pin the previous look.
  expect((await edit({ studio: false, light: 1 })).status).toBe(200);
  const echoed = await request(app).put(base + '/channels').send({ channels });
  expect(echoed.status).toBe(200);
  expect(echoed.body.channels[0].rig.portraitLook).toEqual({ ...look, studio: false, light: 1 });
  expect(echoed.body.channels[1].rig).toEqual(snapshot);
  expect((await getSettings()).voiceAvatarChannels.channels[0].rig).toEqual(rig);
  expect((await getSettings()).voiceAvatarChannels.channels[1].rig).toEqual(snapshot);

  // Fit edits are complete replacements. A reset on the linked portrait
  // leaves the original Cast fit and the user's other look controls alone.
  const refit = await edit({ fit: { jawWidth: 0, neckWidth: -.5 } });
  expect(refit.body.avatar.spec.portraitLook.fit).toEqual({ neckWidth: -.5 });
  expect((await edit({ fit: {} })).status).toBe(200);
  const reset = (await request(app).get(base + '/library')).body.channels;
  expect(reset[0].rig.portraitLook).toEqual({ studio: false, iris: 'green', brows: 0, finish: .5, light: 1 });
  expect(reset[1].rig).toEqual(snapshot);
  const invalidSnapshot = { ...snapshot, portraitLook: { ...look, fit: { weave: 2 } } };
  expect((await request(app).patch(base + '/channels/1').send({ rig: invalidSnapshot })).status).toBe(400);
});

it('rejects padded partial MetaHuman controls and derives the portrait from the current MPFB2 build', async () => {
  const id = 'voice-coverage';
  const dir = join(PATHS.data, 'humanoid-avatars', id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'avatar.glb'), buildProceduralHumanoidGlb({}).glb);
  const saveBuild = build => writeFile(join(dir, 'record.json'), JSON.stringify({ id, spec: { name: 'Guide' }, build }));
  const rig = { humanoidAvatarId: id, sourceAvatar: null };
  const assign = () => request(app).patch(base + '/channels/0').send({ rig, renderer: 'rigged' });

  // A partial import can pass byte validation because its missing targets are padded with zeros.
  await saveBuild({ backend: 'metahuman', voiceLipSyncReady: false, lipSyncStatus: 'partial' });
  expect((await assign()).status).toBe(422);
  const portraitCamera = { height: .42, target: [0, 1.56, 0] };
  await saveBuild({ backend: 'mpfb2', portraitCamera });
  const assigned = await assign();
  expect(assigned.status).toBe(200);
  expect(assigned.body.channels[0].rig).toMatchObject({ ...rig, portraitCamera });
  expect((await getSettings()).voiceAvatarChannels.channels[0].rig).toEqual(rig);
});

it('gives a channel custom prompt to callers with host control only', async () => {
  const agent = { name: 'Scout', speechStyle: 'brief', customPrompt: 'Synthetic note' };
  expect((await request(app).patch(base + '/channels/0').send({ agent })).status).toBe(200);
  const readFrom = async (address) => request(await hostControlApp(address, [[base, router]])).get(base + '/library');
  expect((await readFrom('127.0.0.1')).body.channels[0].agent).toEqual(agent);
  const remote = await readFrom(REMOTE_ADDRESS);
  expect(remote.status).toBe(200);
  expect(remote.headers['cache-control']).toBe('private, no-store');
  expect(remote.body.channels[0].agent).toEqual({ name: 'Scout', speechStyle: 'brief' });
});
