import { afterAll, beforeEach, describe, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { expectAuthorizedWorkflows, expectRemoteRefusal } from '../test/helpers/hostControlTestHarness.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-runtime-installers-authority-') }));
afterAll(cleanupTempDataRoots);

// Runtime installers (#9555) are plain writes under the default-deny gate (#16018),
// whose principal matrix lives in services/authGate.test.js. This suite keeps one
// authorized workflow per router; each installer takes its already-installed path,
// so nothing is cloned or spawned.
const auth = vi.hoisted(() => ({ enabled: false }));
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(),
  isAuthEnabled: vi.fn(async () => auth.enabled),
}));
vi.mock('../services/settings.js', () => ({
  settingsEvents: new EventEmitter(),
  getSettings: vi.fn(async () => ({})),
}));
const effects = vi.hoisted(() => ({
  isInstalled: vi.fn(() => true),
  isMuscriptorRuntimeReady: vi.fn(async () => true),
  installYtDlp: vi.fn(async () => ({ success: true, version: '1.0.1' })),
  updateYtDlp: vi.fn(async () => ({ success: true, version: '1.0.1' })),
  startFfmpegInstall: vi.fn(() => ({ started: true })),
  startDockerInstall: vi.fn(() => ({ started: true })),
  startGhCliInstall: vi.fn(() => ({ started: true })),
  startSuperColliderRebuild: vi.fn(() => ({ started: true })),
}));
vi.mock('../services/ffmpegInstall.js', () => ({ startFfmpegInstall: effects.startFfmpegInstall }));
vi.mock('../services/superColliderRebuild.js', () => ({ startSuperColliderRebuild: effects.startSuperColliderRebuild }));
vi.mock('../services/dockerInstall.js', () => ({ startDockerInstall: effects.startDockerInstall }));
vi.mock('../services/ghCliInstall.js', () => ({ startGhCliInstall: effects.startGhCliInstall }));
vi.mock('../lib/setupScript/setupScriptRunner.js', async (importOriginal) => ({
  ...await importOriginal(), stopSetupScript: vi.fn(), spawnSetupScript: vi.fn(),
}));
vi.mock('../lib/pythonSetup.js', async (importOriginal) => ({
  ...await importOriginal(),
  isMuscriptorRuntimeReady: effects.isMuscriptorRuntimeReady,
  invalidateMuscriptorPython: vi.fn(),
  resolveMuscriptorPython: vi.fn(() => '/opt/example/python'),
}));
vi.mock('../services/ytdlpUpdate.js', async (importOriginal) => ({
  ytDlpJobs: (await importOriginal()).ytDlpJobs,
  getYtDlpUpdateStatus: vi.fn(async () => ({ version: '1.0.0' })),
  installYtDlp: effects.installYtDlp,
  updateYtDlp: effects.updateYtDlp,
}));
vi.mock('../services/videoDownload.js', () => ({}));
vi.mock('../services/imageTo3d/targets.js', () => ({
  getTarget: vi.fn(() => ({ id: 'trellis2', label: 'TRELLIS.2' })),
  listTargets: vi.fn(() => []),
  detectHostCapabilities: vi.fn(() => ({})),
  unavailableReason: vi.fn(() => null),
  unavailableReasonLabel: vi.fn(() => ''),
  IMAGE_TO_3D_TARGET_IDS: ['trellis2', 'pixal3d', 'pixal3d-cuda'],
  renderOptionSupportFor: vi.fn(() => ({})),
}));
vi.mock('../services/imageTo3d/adapters.js', () => ({
  getTargetAdapter: vi.fn(() => ({ install: vi.fn(), isInstalled: effects.isInstalled })),
}));
vi.mock('../services/imageTo3d/models.js', () => ({ USDZ_MAX_BYTES: 1 }));

const mounts = [
  ['/api/image-to-3d', (await import('./imageTo3d.js')).default],
  ['/api/midi-runtime', (await import('./midiRuntime.js')).default],
  ['/api/devtools/video-download', (await import('./videoDownload.js')).default],
  ['/api/update', (await import('./update.js')).default],
];

beforeEach(() => {
  vi.clearAllMocks();
  auth.enabled = false;
});

describe('runtime installers behind the default-deny gate (#16114)', () => {
  it('refuses remote installation on a password-free host', async () => {
    await expectRemoteRefusal(mounts, ['post', '/api/devtools/video-download/yt-dlp/install', undefined, effects.installYtDlp]);
    await expectRemoteRefusal(mounts, ['post', '/api/update/software/ffmpeg', undefined, effects.startFfmpegInstall]);
    await expectRemoteRefusal(mounts, ['post', '/api/update/software/docker', undefined, effects.startDockerInstall]);
    await expectRemoteRefusal(mounts, ['post', '/api/update/software/gh', undefined, effects.startGhCliInstall]);
    await expectRemoteRefusal(mounts, ['post', '/api/update/software/supercollider', undefined, effects.startSuperColliderRebuild]);
  });

  it('still runs each installer for a local operator and a delegated agent session', async () => {
    await expectAuthorizedWorkflows({ auth, mounts, workflows: [
      ['post', '/api/image-to-3d/targets/trellis2/install', {}, effects.isInstalled, 200],
      ['post', '/api/update/software/ffmpeg', undefined, effects.startFfmpegInstall, 202],
      ['post', '/api/update/software/docker', undefined, effects.startDockerInstall, 202],
      ['post', '/api/update/software/gh', undefined, effects.startGhCliInstall, 202],
      ['post', '/api/update/software/supercollider', undefined, effects.startSuperColliderRebuild, 202],
      ['post', '/api/midi-runtime/install', {}, effects.isMuscriptorRuntimeReady, 200],
      ['post', '/api/devtools/video-download/yt-dlp/install', undefined, effects.installYtDlp, 202],
      ['post', '/api/devtools/video-download/yt-dlp/update', {}, effects.updateYtDlp, 202],
    ] });
  });
});
