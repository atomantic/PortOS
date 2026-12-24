import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { request } from '../lib/testHelper.js';
import { hostControlApp, REMOTE_ADDRESS } from '../test/helpers/hostControlTestHarness.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-settings-authority-') }));
afterAll(cleanupTempDataRoots);

// GET /api/settings host-detail authority (#23950). A password-free remote caller
// must not read the home location, the Telegram chat, or host filesystem paths;
// the local operator and a delegated agent session read the full document.
const auth = vi.hoisted(() => ({ enabled: false }));
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(),
  isAuthEnabled: vi.fn(async () => auth.enabled),
}));

const state = vi.hoisted(() => ({ settings: {} }));
const effects = vi.hoisted(() => ({
  getAiAssignments: vi.fn(async () => ({ providers: [], activeProvider: null, assignments: [] })),
  getInstanceFeatures: vi.fn(async () => ({ features: [], groups: [] })),
  listLocalMediaShareCandidates: vi.fn(async () => ({ image: [], video: [] })),
}));
vi.mock('../services/aiAssignments.js', async (importOriginal) => ({
  ...await importOriginal(),
  getAiAssignments: effects.getAiAssignments,
}));
vi.mock('../services/instanceFeatures.js', async (importOriginal) => ({
  ...await importOriginal(),
  getInstanceFeatures: effects.getInstanceFeatures,
}));
vi.mock('../services/federatedMediaProvider.js', async (importOriginal) => ({
  ...await importOriginal(),
  listLocalMediaShareCandidates: effects.listLocalMediaShareCandidates,
}));
vi.mock('../services/settings.js', async (importOriginal) => ({
  ...await importOriginal(),
  getSettings: vi.fn(async () => state.settings),
}));

const fixture = () => ({
  timezone: 'UTC',
  location: { lat: 1.25, lon: 2.5 },
  telegram: { chatId: 'example-chat', sendAlerts: true },
  backup: { destPath: '/example/backups', excludePaths: ['/example/excluded'], enabled: true, cronExpression: '0 2 * * *' },
  skills: { externalDirs: ['/example/skills'], curator: { staleAfterDays: 14 } },
  imageGen: {
    mode: 'local',
    local: { pythonPath: '/example/python3', modelId: 'example-model' },
    codex: { enabled: true, codexPath: '/example/codex', model: 'example-codex' },
    grok: { enabled: true, grokPath: '/example/grok', aspectRatio: '16:9' },
    agy: { enabled: true, agyPath: '/example/agy', parallelLimit: 2 },
  },
  mortalloom: { enabled: true, path: '/example/icloud/mortalloom' },
  credentialBootstraps: { example: { command: '/example/bin/mint-token', args: ['--print'] } },
  autofixer: { autoPromote: false, verifyCommand: 'example-verify --all' },
  messages: { replyTemplate: 'Example reply', forwardTemplate: 'Example forward', voiceMode: true },
  privacy: { recheck: { enabled: true, cronExpression: '0 3 * * 1' } },
  instanceFeatures: { eidoverse: { enabled: true, worldsRepoUrl: 'https://github.com/example-owner/example-worlds' } },
  videoGen: { google: { projectId: 'example-project-id', location: 'us-central1' } },
  localLlm: {
    llama: { idleMinutes: 5, launch: { model: '/example/model.gguf', draftModel: '/example/draft.gguf', projector: '/example/mmproj.gguf', port: 8080 } },
    mtplx: { keepLoaded: true, launch: { model: '/example/mtplx', port: 9000 } },
    slotstream: { pinned: true, launch: { model: '/example/slot', port: 9001, memoryGb: 12 } },
  },
  codeAnimationExecution: { blender: { enabled: true, executable: '/example/blender' } },
  codeAnimationExecutionArmed: { executable: '/example/blender' },
  portosMetricsStitch: { workspaceId: 'example-workspace', contextId: 'example-context' },
  musicVideoPublishing: { platforms: { example: { account: 'example-account' } } },
  // A key the read-access table does not name.
  exampleUndeclared: { note: 'example-private' },
});

let settingsRouter;
const appAt = (address) => hostControlApp(address, [['/api/settings', settingsRouter]]);

const HOST_DETAIL_KEYS = [
  ['location'],
  ['telegram', 'chatId'],
  ['backup', 'destPath'],
  ['backup', 'excludePaths'],
  ['skills', 'externalDirs'],
  ['imageGen', 'local', 'pythonPath'],
  ['imageGen', 'codex', 'codexPath'],
  ['imageGen', 'grok', 'grokPath'],
  ['imageGen', 'agy', 'agyPath'],
  ['localLlm', 'llama', 'launch', 'model'],
  ['localLlm', 'llama', 'launch', 'draftModel'],
  ['localLlm', 'llama', 'launch', 'projector'],
  ['localLlm', 'mtplx', 'launch', 'model'],
  ['localLlm', 'slotstream', 'launch', 'model'],
  ['mortalloom', 'path'],
  ['credentialBootstraps'],
  ['autofixer', 'verifyCommand'],
  ['messages', 'replyTemplate'],
  ['messages', 'forwardTemplate'],
  ['privacy'],
  ['instanceFeatures', 'eidoverse', 'worldsRepoUrl'],
  ['videoGen', 'google', 'projectId'],
  ['codeAnimationExecution'],
  ['codeAnimationExecutionArmed'],
  ['portosMetricsStitch'],
  ['musicVideoPublishing'],
  ['exampleUndeclared'],
];

const hasPath = (body, path) => path.reduce((node, key) => (node == null ? undefined : node[key]), body) !== undefined;

beforeEach(async () => {
  vi.clearAllMocks();
  auth.enabled = false;
  state.settings = fixture();
  settingsRouter = (await import('./settings.js')).default;
});

describe('GET /api/settings host-detail authority (#23950)', () => {
  it.each(HOST_DETAIL_KEYS.map((path) => [path.join('.'), path]))('strips %s from a remote password-free caller', async (_name, path) => {
    const response = await request(await appAt(REMOTE_ADDRESS)).get('/api/settings');
    expect(response.status).toBe(200);
    expect(hasPath(response.body, path)).toBe(false);
  });

  it('keeps the non-sensitive siblings of each stripped field for a remote caller', async () => {
    const { body } = await request(await appAt(REMOTE_ADDRESS)).get('/api/settings');
    expect(body.timezone).toBe('UTC');
    expect(body.telegram).toEqual({ sendAlerts: true });
    expect(body.backup).toMatchObject({ enabled: true, cronExpression: '0 2 * * *' });
    expect(body.skills).toEqual({ curator: { staleAfterDays: 14 } });
    // Response decoration adds parallel-limit bounds, so the image-gen slices are matched, not compared whole.
    expect(body.imageGen.local).toMatchObject({ modelId: 'example-model' });
    expect(body.imageGen.codex).toMatchObject({ enabled: true, model: 'example-codex' });
    expect(body.imageGen.grok).toMatchObject({ enabled: true, aspectRatio: '16:9' });
    expect(body.imageGen.agy).toMatchObject({ enabled: true, parallelLimit: 2 });
    expect(body.localLlm.llama).toEqual({ idleMinutes: 5, launch: { port: 8080 } });
    expect(body.localLlm.mtplx).toEqual({ keepLoaded: true, launch: { port: 9000 } });
    expect(body.localLlm.slotstream).toEqual({ pinned: true, launch: { port: 9001, memoryGb: 12 } });
    expect(body.mortalloom).toEqual({ enabled: true });
    expect(body.autofixer).toMatchObject({ autoPromote: false });
    expect(body.messages).toEqual({ voiceMode: true });
    expect(body.instanceFeatures.eidoverse).toEqual({ enabled: true });
    expect(body.videoGen.google).toMatchObject({ location: 'us-central1' });
  });

  it.each([['a remote caller', REMOTE_ADDRESS], ['a local operator', '127.0.0.1']])('returns no saved private key to %s', async (_name, address) => {
    const { PRIVATE_CREDENTIALS, putCredential } = await import('../services/privateKeyStore.js');
    for (const entry of PRIVATE_CREDENTIALS) putCredential(state.settings, entry, `private-value-${entry.id}`);
    const { body, status } = await request(await appAt(address)).get('/api/settings');
    expect(status).toBe(200);
    expect(JSON.stringify(body)).not.toContain('private-value-');
  });

  it('keeps the settings a page on a remote device reads', async () => {
    const pageSettings = {
      theme: 'example-theme', themeMode: 'dark', themeEffects: { example: true }, instanceAppIcon: 'example-icon',
      renderDefaults: { global: { mode: 'local' } }, music: { designer: { templates: [] } }, filmLookPresets: [],
      pipeline: { imageGen: { steps: 4 } }, writersRoom: { imageGen: null }, hideFirstRunCard: true, videoAudioTrackLimit: 4,
      sharingDisplayName: 'Example', embeddings: { provider: 'none' }, codeReview: { reviewers: [] }, spotify: { enabled: true },
    };
    Object.assign(state.settings, pageSettings);
    const { body } = await request(await appAt(REMOTE_ADDRESS)).get('/api/settings');
    expect(body).toMatchObject(pageSettings);
  });

  it('leaves the stored settings untouched by the remote projection', async () => {
    await request(await appAt(REMOTE_ADDRESS)).get('/api/settings');
    expect(state.settings).toEqual(fixture());
  });

  it('returns the full document to a local password-free operator', async () => {
    const { body, status } = await request(await appAt('127.0.0.1')).get('/api/settings');
    expect(status).toBe(200);
    for (const path of HOST_DETAIL_KEYS) expect(hasPath(body, path), path.join('.')).toBe(true);
    expect(body.location).toEqual({ lat: 1.25, lon: 2.5 });
    expect(body.telegram.chatId).toBe('example-chat');
    expect(body.localLlm.llama.launch.model).toBe('/example/model.gguf');
    expect(body.messages.replyTemplate).toBe('Example reply');
    expect(body.videoGen.google.projectId).toBe('example-project-id');
  });

  it('returns the full document to a delegated agent session on a password-protected install', async () => {
    const { createSession } = await import('../services/auth.js');
    const agent = await createSession({ label: 'agent' });
    auth.enabled = true;
    const { body, status } = await request(await appAt(REMOTE_ADDRESS)).get('/api/settings').set('Authorization', `Bearer ${agent.token}`);
    expect(status).toBe(200);
    expect(body.location).toEqual({ lat: 1.25, lon: 2.5 });
    expect(body.backup.destPath).toBe('/example/backups');
    expect(body.imageGen.codex.codexPath).toBe('/example/codex');
    expect(body.mortalloom.path).toBe('/example/icloud/mortalloom');
    expect(body.credentialBootstraps.example.command).toBe('/example/bin/mint-token');
    expect(body.privacy.recheck.enabled).toBe(true);
  });
});

// Operator records and host probes behind open /api/settings sub-reads (#24422).
describe('GET /api/settings sub-reads host-control authority (#24422)', () => {
  const asDelegatedAgent = async () => {
    const { createSession } = await import('../services/auth.js');
    const agent = await createSession({ label: 'agent' });
    auth.enabled = true;
    return `Bearer ${agent.token}`;
  };

  it.each([
    ['a remote password-free caller', REMOTE_ADDRESS, false],
    ['a local password-free operator', '127.0.0.1', true],
  ])('scopes ai-assignments to operator records for %s', async (_name, address, expected) => {
    const response = await request(await appAt(address)).get('/api/settings/ai-assignments');
    expect(response.status).toBe(200);
    expect(effects.getAiAssignments).toHaveBeenCalledWith({ includeOperatorRecords: expected });
  });

  it('scopes ai-assignments and features to full detail for a delegated agent session', async () => {
    const bearer = await asDelegatedAgent();
    const app = await appAt(REMOTE_ADDRESS);
    expect((await request(app).get('/api/settings/ai-assignments').set('Authorization', bearer)).status).toBe(200);
    expect((await request(app).get('/api/settings/features').set('Authorization', bearer)).status).toBe(200);
    expect(effects.getAiAssignments).toHaveBeenCalledWith({ includeOperatorRecords: true });
    expect(effects.getInstanceFeatures).toHaveBeenCalledWith({ includeSetup: true });
  });

  it.each([
    ['a remote password-free caller', REMOTE_ADDRESS, false],
    ['a local password-free operator', '127.0.0.1', true],
  ])('attaches feature setup details only for host control: %s', async (_name, address, expected) => {
    const response = await request(await appAt(address)).get('/api/settings/features');
    expect(response.status).toBe(200);
    expect(effects.getInstanceFeatures).toHaveBeenCalledWith({ includeSetup: expected });
  });

  it('refuses media-share-candidates to a remote caller before probing the host, and serves operators', async () => {
    const remote = await request(await appAt(REMOTE_ADDRESS)).get('/api/settings/media-share-candidates');
    expect([remote.status, remote.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
    expect(effects.listLocalMediaShareCandidates).not.toHaveBeenCalled();

    const local = await request(await appAt('127.0.0.1')).get('/api/settings/media-share-candidates');
    expect(local.status).toBe(200);
    const bearer = await asDelegatedAgent();
    const agent = await request(await appAt(REMOTE_ADDRESS)).get('/api/settings/media-share-candidates').set('Authorization', bearer);
    expect(agent.status).toBe(200);
    expect(effects.listLocalMediaShareCandidates).toHaveBeenCalledTimes(2);
  });
});
