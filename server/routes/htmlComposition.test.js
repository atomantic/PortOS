import { beforeEach, describe, it, expect, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { cancelJob, enqueueJob, getJob } from '../services/mediaJobQueue/index.js';
import router from './htmlComposition.js';
import { authGate, hostControlRouteGate } from '../services/authGate.js';
import { installMotionSkillPack } from '../lib/motionSkills.js';
import { derivePeerAuthToken } from '../lib/peer/peerHttpClient.js';
import { DEV_PROXY_CLIENT_ADDRESS_HEADER } from '../../lib/portosAuthCore.js';

const authState = vi.hoisted(() => ({ enabled: false }));
vi.mock('../services/auth.js', () => ({
  isAuthEnabled: async () => authState.enabled,
  verifyPassword: async password => password === 'example-password',
  verifyRequestSession: async req => req.headers.authorization === 'Bearer example-operator-session',
}));
vi.mock('../services/settings.js', async () => ({
  getSettings: async () => ({}),
  settingsEvents: new (await import('node:events')).EventEmitter(),
}));
vi.mock('../services/instanceIdentity.js', () => ({
  loadData: async () => ({ peers: [{ id: 'example-peer', instanceId: 'example-instance', enabled: true, syncSecret: 'example-pair-secret-0123456789-abcdef' }] }),
}));
vi.mock('../lib/ffmpeg.js', () => ({ findFfmpeg: async () => '/example/ffmpeg' }));

vi.mock('../services/mediaJobQueue/index.js', () => ({
  enqueueJob: vi.fn(async () => ({ jobId: 'example-job', status: 'queued' })),
  attachSseClient: vi.fn(() => false), cancelJob: vi.fn(), getJob: vi.fn(),
}));
vi.mock('../services/pipeline/audioMux.js', () => ({ resolveMusicTrackPath: vi.fn(async () => null) }));
const skillState = vi.hoisted(() => ({ installed: false, existingPack: null }));
vi.mock('../lib/motionSkills.js', async importOriginal => {
  const actual = await importOriginal();
  const installMotionSkillPack = vi.fn(async () => { skillState.installed = true; });
  const detectMotionSkills = () => actual.MOTION_SKILL_PACKS.map(pack => ({ id: pack.id, label: pack.label, skills: [...pack.skills], found: skillState.installed || pack.id === skillState.existingPack ? [...pack.skills] : [], installed: skillState.installed || pack.id === skillState.existingPack }));
  // The real shared runner, driven by the mocked detector and installer.
  const installMissingMotionSkills = () => actual.installMissingMotionSkills({ detect: detectMotionSkills, install: installMotionSkillPack });
  return { ...actual, installMotionSkillPack, detectMotionSkills, installMissingMotionSkills };
});
vi.mock('../lib/beatGrid.js', () => ({ getBeatGrid: vi.fn(async () => null) }));

const app = express();
app.use(express.json());
app.use('/api/html-composition', router);
app.use(errorMiddleware);

describe('HTML composition admission', () => {
  it('drops options the render body does not declare', async () => {
    enqueueJob.mockClear();
    const response = await request(app).post('/api/html-composition/render').send({
      directory: 'compositions/example',
      audio: { path: '/tmp/master.wav', startSec: 60 },
      durationSec: 180,
    });
    expect(response.status).toBe(202);
    expect(enqueueJob).toHaveBeenCalledWith({ kind: 'html-composition', params: { directory: 'compositions/example' } });
  });

  it('accepts local composition assets and optional library music as a local-only media job', async () => {
    const params = { directory: 'compositions/example', musicTrack: 'example.wav' };
    const response = await request(app).post('/api/html-composition/render').send(params);
    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({ jobId: 'example-job' });
    expect(enqueueJob).toHaveBeenCalledWith({ kind: 'html-composition', params });
  });

  it('carries the masterLoudness opt-out to the job and rejects a non-boolean', async () => {
    const params = { directory: 'compositions/example', synthesizeMusic: true, masterLoudness: false };
    expect((await request(app).post('/api/html-composition/render').send(params)).status).toBe(202);
    expect(enqueueJob).toHaveBeenCalledWith({ kind: 'html-composition', params });
    enqueueJob.mockClear();
    expect((await request(app).post('/api/html-composition/render').send({ ...params, masterLoudness: 'no' })).status).toBe(400);
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it.each([{ directory: 'valid', synthesizeMusic: true, musicTrack: 'example.wav' }, { directory: '../private' }, { directory: '/etc' }, { directory: 'C:\\private' }, { directory: 'valid', musicTrack: '../track.wav' }, {}])('rejects invalid paths before queue admission: %j', async body => {
    enqueueJob.mockClear();
    const response = await request(app).post('/api/html-composition/render').send(body);
    expect(response.status).toBe(400);
    expect(enqueueJob).not.toHaveBeenCalled();
  });
});

describe('HTML composition cancellation', () => {
  const cancel = () => request(app).post('/api/html-composition/example-job/cancel');

  beforeEach(() => cancelJob.mockClear());

  it.each([null, { kind: 'video' }])('refuses a job outside the composition queue (%j)', async (job) => {
    getJob.mockReturnValueOnce(job);
    const response = await cancel();
    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ code: 'NOT_FOUND' });
    expect(cancelJob).not.toHaveBeenCalled();
  });

  it('acknowledges a canceled composition job and reports a conflict after it settles', async () => {
    getJob.mockReturnValueOnce({ kind: 'html-composition' }).mockReturnValueOnce({ kind: 'html-composition' });
    cancelJob.mockResolvedValueOnce({ ok: true, status: 'canceled' }).mockResolvedValueOnce({ ok: false, code: 'ALREADY_TERMINAL' });
    const accepted = await cancel();
    expect(accepted.status).toBe(200);
    expect(accepted.body).toEqual({ ok: true, status: 'canceled' });
    expect(cancelJob).toHaveBeenCalledWith('example-job');

    const refused = await cancel();
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'ALREADY_TERMINAL' });
  });
});

describe('motion skills install authority (#9439)', () => {
  const installPath = '/api/html-composition/toolkit/skills/install';
  const buildApp = (remoteAddress = '192.0.2.10') => {
    const gatedApp = express();
    gatedApp.use((req, res, next) => {
      Object.defineProperty(req.socket, 'remoteAddress', { value: remoteAddress, configurable: true });
      next();
    });
    gatedApp.use(authGate);
    gatedApp.use(hostControlRouteGate);
    gatedApp.use(express.json());
    gatedApp.use('/api/html-composition', router);
    gatedApp.use(errorMiddleware);
    return gatedApp;
  };

  beforeEach(() => {
    authState.enabled = false;
    skillState.installed = false;
    skillState.existingPack = null;
    installMotionSkillPack.mockClear();
  });

  it.each([
    ['192.0.2.10', '127.0.0.1'],
    ['127.0.0.1', '192.0.2.10'],
  ])('refuses a remote caller through socket %s and proxy marker %s before installing', async (remoteAddress, proxyAddress) => {
    const response = await request(buildApp(remoteAddress)).post('/API/HTML-COMPOSITION/TOOLKIT/SKILLS/INSTALL/')
      .set('X-Forwarded-For', '127.0.0.1')
      .set(DEV_PROXY_CLIENT_ADDRESS_HEADER, proxyAddress);
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('HOST_CONTROL_FORBIDDEN');
    expect(installMotionSkillPack).not.toHaveBeenCalled();
    expect(skillState.installed).toBe(false);
  });

  it('refuses legacy Basic and scoped peer credentials when a password is set', async () => {
    authState.enabled = true;
    const basic = await request(buildApp()).post(installPath)
      .set('Authorization', `Basic ${Buffer.from(':example-password').toString('base64')}`);
    expect(basic.status).toBe(403);
    expect(basic.body.code).toBe('HOST_CONTROL_FORBIDDEN');
    const peer = await request(buildApp()).post(installPath)
      .set('X-PortOS-Instance-Id', 'example-instance')
      .set('X-PortOS-Peer-Auth', derivePeerAuthToken('example-pair-secret-0123456789-abcdef', 'example-instance'));
    expect(peer.status).toBe(403);
    expect(peer.body.code).toBe('PEER_SCOPE_FORBIDDEN');
    expect(installMotionSkillPack).not.toHaveBeenCalled();
    expect(skillState.installed).toBe(false);
  });

  it('identifies the same active install in toolkit status and a duplicate refusal', async () => {
    const local = buildApp('127.0.0.1');
    const release = Promise.withResolvers();
    installMotionSkillPack.mockReturnValueOnce(release.promise);
    const pending = request(local).post(installPath).then(response => response);
    try {
      await vi.waitFor(() => expect(installMotionSkillPack).toHaveBeenCalledTimes(1));
      const toolkit = await request(local).get('/api/html-composition/toolkit');
      const { runId } = toolkit.body.skillInstall;
      expect(runId).toEqual(expect.any(String));
      const duplicate = await request(local).post(installPath);
      expect(duplicate.status).toBe(409);
      expect(duplicate.body).toMatchObject({ code: 'INSTALL_IN_PROGRESS', context: { runId } });
    } finally {
      release.resolve();
      await pending;
    }
    expect((await request(local).get('/api/html-composition/toolkit')).body.skillInstall).toBeNull();
  });

  it.each(['loopback', 'operator-session'])('allows %s authority and installs only missing packs', async mode => {
    const { MOTION_SKILL_PACKS } = await import('../lib/motionSkills.js');
    skillState.existingPack = MOTION_SKILL_PACKS[0].id;
    authState.enabled = mode === 'operator-session';
    const pending = request(buildApp(mode === 'loopback' ? '127.0.0.1' : '192.0.2.10')).post(installPath);
    if (authState.enabled) pending.set('Authorization', 'Bearer example-operator-session');
    const response = await pending;
    expect(response.status).toBe(200);
    expect(installMotionSkillPack).toHaveBeenCalledTimes(MOTION_SKILL_PACKS.length - 1);
    expect(installMotionSkillPack.mock.calls.map(([pack]) => pack.id)).toEqual(MOTION_SKILL_PACKS.slice(1).map(pack => pack.id));
    expect(response.body.skillPacks.every(pack => pack.installed)).toBe(true);
    installMotionSkillPack.mockClear();
    expect((await request(buildApp('127.0.0.1')).post(installPath)
      .set('Authorization', 'Bearer example-operator-session')).status).toBe(200);
    expect(installMotionSkillPack).not.toHaveBeenCalled();
  });

  it('keeps toolkit status available to a remote password-free caller and gates rendering', async () => {
    const gatedApp = buildApp();
    expect((await request(gatedApp).get('/api/html-composition/toolkit')).status).toBe(200);
    // Render runs the headless composition browser and ffmpeg (#13055).
    const render = await request(gatedApp).post('/api/html-composition/render').send({ directory: 'compositions/example' });
    expect([render.status, render.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
    expect(installMotionSkillPack).not.toHaveBeenCalled();
  });
});
