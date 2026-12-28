import { describe, expect, it, vi } from 'vitest';
import { discoverCreativeModels, verifyCreativeSubmission } from './catalog.js';

const fresh = { availabilityFreshness: 'fresh', availabilityKnown: true };
const row = (id, tool, extra = {}) => ({ id, name: id, modality: 'audio', tool, operations: ['generate'], inputs: ['text'], availability: 'available', ...extra });
const mirelo = row('mirelo-sfx-2.1', 'generate_sound_effect', { inputs: ['text', 'video'] });
const eleven = row('eleven-music-2.5', 'generate_music');
const lyria = row('lyria-3', 'generate_music');
const seed = row('seed-audio-1.5', 'generate_speech', { inputs: ['text', 'video'] });
const strings = ['model', 'text', 'rationale'];
const plain = names => Object.fromEntries(names.map(name => [name, { type: 'string' }]));
const video = { type: 'object', additionalProperties: false, properties: { url: { type: 'string' }, durationSeconds: { type: 'number', minimum: 4, maximum: 60 } } };
const tools = ({ preserveSpeech = true, instrumental = true, effects = true } = {}) => [
  { name: 'get_task', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
  { name: 'list_models', inputSchema: { type: 'object', properties: { modality: { type: 'string' }, query: { type: 'string' } } } },
  { name: 'get_model', inputSchema: { type: 'object', properties: { model: { type: 'string' } } } },
  { name: 'generate_speech', inputSchema: { type: 'object', properties: { ...plain(strings), seedAudio: { type: 'object', additionalProperties: false, properties: { referenceVideo: video } } } } },
  ...(effects ? [{ name: 'generate_sound_effect', inputSchema: { type: 'object', required: ['model', 'text'], properties: {
    ...plain(strings), duration: { type: 'integer', minimum: 1, maximum: 30 }, format: { type: 'string', enum: ['wav', 'mp3'] },
    ...(preserveSpeech ? { preserveSpeech: { type: 'boolean' } } : {}), referenceVideo: video } } }] : []),
  { name: 'generate_music', inputSchema: { type: 'object', required: ['model', 'text', 'duration'], properties: {
    ...plain(strings), duration: { type: 'integer', minimum: 3, maximum: 120 }, ...(instrumental ? { instrumental: { type: 'boolean' } } : {}) } } },
  { name: 'init_upload', inputSchema: { type: 'object', properties: { filename: { type: 'string' }, fileSize: { type: 'number' }, mimeType: { type: 'string' }, rationale: { type: 'string' } } } },
  { name: 'complete_upload', inputSchema: { type: 'object', properties: { uploadId: { type: 'string' }, filename: { type: 'string' }, mimeType: { type: 'string' }, rationale: { type: 'string' },
    parts: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { partNumber: { type: 'number' }, etag: { type: 'string' } } } } } } },
];
const client = (list, models = [mirelo, eleven, lyria, seed]) => ({
  listTools: async () => list,
  call: vi.fn(async (name, args) => {
    if (name === 'list_models') return { structuredContent: { ...fresh, models: models.filter(model => !args.query || model.id === args.query) } };
    if (name === 'get_model') return { structuredContent: { ...fresh, model: { ...models.find(model => model.id === args.model), settings: { text: { maxLength: 1000 } } } } };
    throw new Error(`Unexpected paid or unknown call ${name}`);
  }),
});

describe('dedicated Creative audio tools', () => {
  it('discovers effects and instrumental music independently from the live schemas without any paid call', async () => {
    const fake = client(tools());
    const { models } = await discoverCreativeModels(fake);
    const byId = Object.fromEntries(models.audio.map(model => [model.id, model]));
    expect(byId['mirelo-sfx-2.1']).toMatchObject({ source: 'effects', wav: true, seconds: { min: 1, max: 30 }, videoReference: { localUpload: true, min: 4, max: 60 } });
    expect(byId['eleven-music-2.5']).toMatchObject({ source: 'music', instrumental: true, seconds: { min: 3, max: 120 } });
    expect(byId['eleven-music-2.5'].videoReference).toBeUndefined();
    expect(byId['lyria-3']).toMatchObject({ source: 'music' });
    expect(byId['seed-audio-1.5'].source).toBeUndefined();
    expect(fake.call.mock.calls.map(([name]) => name).every(name => ['list_models', 'get_model'].includes(name))).toBe(true);
  });

  it('offers picture sync only when the tool can state that speech is excluded, and drops a model whose tool is missing', async () => {
    const noToggle = (await discoverCreativeModels(client(tools({ preserveSpeech: false })))).models.audio.find(model => model.id === mirelo.id);
    expect(noToggle.videoReference).toBeUndefined();
    const missing = await discoverCreativeModels(client(tools({ effects: false })));
    expect(missing.models.audio.map(model => model.id)).not.toContain(mirelo.id);
    expect(missing.catalog.entries.find(entry => entry.id === mirelo.id).canSubmit).toBe(false);
  });

  it('builds a speech-free WAV effects request with a silent reference, and a text-only one with no picture', async () => {
    const fake = client(tools());
    const synced = await verifyCreativeSubmission(fake, { kind: 'audio', model: mirelo.id, prompt: 'Door', audioTool: 'generate_sound_effect', audioSeconds: 6,
      uploadedReference: true, referenceFile: { durationSeconds: 6, size: 1000 } });
    expect(synced.tool).toBe('generate_sound_effect');
    expect(synced.args).toMatchObject({ model: mirelo.id, text: 'Door', duration: 6, preserveSpeech: false, format: 'wav', referenceVideo: { durationSeconds: 6 } });
    const staged = { ...synced.args };
    synced.setReference(staged, { url: 'https://media.runwayml.com/real.mp4', durationSeconds: 6 });
    expect(staged.referenceVideo.url).toBe('https://media.runwayml.com/real.mp4');
    expect(staged.seedAudio).toBeUndefined();
    const text = await verifyCreativeSubmission(fake, { kind: 'audio', model: mirelo.id, prompt: 'Door', audioTool: 'generate_sound_effect', audioSeconds: 6 });
    expect(text.args.referenceVideo).toBeUndefined();
    expect(text.args).toMatchObject({ preserveSpeech: false, duration: 6 });
    expect(text.videoReference).toBeNull();
  });

  it('refuses a picture-synced effects request when the live tool drops its speech-exclusion toggle', async () => {
    const fake = client(tools({ preserveSpeech: false }));
    const request = { kind: 'audio', model: mirelo.id, prompt: 'Door', audioTool: 'generate_sound_effect', audioSeconds: 6 };
    await expect(verifyCreativeSubmission(fake, { ...request, uploadedReference: true })).rejects.toMatchObject({
      code: 'RUNWAY_CREATIVE_MODEL_INCOMPATIBLE', status: 400,
    });
    await expect(verifyCreativeSubmission(fake, { ...request, referenceFile: { durationSeconds: 6, size: 1000 } })).rejects.toMatchObject({
      code: 'RUNWAY_CREATIVE_MODEL_INCOMPATIBLE', status: 400,
    });
    await expect(verifyCreativeSubmission(fake, request)).resolves.toMatchObject({ args: { duration: 6 } });
  });

  it.each([undefined, { type: 'string' }])('refuses music without a boolean instrumental field (%s)', async (field) => {
    const liveTools = tools({ instrumental: false });
    if (field) liveTools.find(tool => tool.name === 'generate_music').inputSchema.properties.instrumental = field;
    const fake = client(liveTools);
    await expect(verifyCreativeSubmission(fake, { kind: 'audio', model: eleven.id, prompt: 'Strings', audioTool: 'generate_music', audioSeconds: 6 }))
      .rejects.toMatchObject({ code: 'RUNWAY_CREATIVE_MODEL_INCOMPATIBLE', status: 400 });
  });

  it('builds an instrumental score that never carries video and rejects every other tool or reference', async () => {
    const fake = client(tools());
    const score = await verifyCreativeSubmission(fake, { kind: 'audio', model: eleven.id, prompt: 'Strings', audioTool: 'generate_music', audioSeconds: 6 });
    expect(score.args).toEqual({ model: eleven.id, text: 'Strings', rationale: expect.any(String), duration: 6, instrumental: true });
    const refused = { code: 'RUNWAY_CREATIVE_MODEL_INCOMPATIBLE' };
    await expect(verifyCreativeSubmission(fake, { kind: 'audio', model: eleven.id, prompt: 'x', audioTool: 'generate_music', audioSeconds: 6, uploadedReference: true })).rejects.toMatchObject(refused);
    await expect(verifyCreativeSubmission(fake, { kind: 'audio', model: eleven.id, prompt: 'x', audioTool: 'generate_sound_effect', audioSeconds: 6 })).rejects.toMatchObject(refused);
    await expect(verifyCreativeSubmission(fake, { kind: 'audio', model: eleven.id, prompt: 'x', audioSeconds: 6 })).rejects.toMatchObject(refused);
    await expect(verifyCreativeSubmission(fake, { kind: 'audio', model: mirelo.id, prompt: 'x', audioTool: 'generate_music', audioSeconds: 6 })).rejects.toMatchObject(refused);
    await expect(verifyCreativeSubmission(fake, { kind: 'audio', model: eleven.id, prompt: 'x', audioTool: 'generate_music', audioSeconds: 500 })).rejects.toMatchObject(refused);
    expect(fake.call.mock.calls.every(([name]) => ['list_models', 'get_model'].includes(name))).toBe(true);
  });
});
