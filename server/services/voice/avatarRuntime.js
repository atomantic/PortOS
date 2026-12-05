// Manage the operator-controlled AvatarForcing installation and its optional warm worker.
import { readFile, rm } from 'node:fs/promises';
import { release } from 'node:os';
import { registerShutdownHook } from '../../lib/lifecycle/shutdownHooks.js';
import { avatarBundle, avatarFilesPresent, avatarMarker, avatarPython, avatarRoot, installAvatar } from './avatarInstall.js';
import { DEFAULT_PORTRAIT_KEY, avatarError, openAvatarWorker } from './avatarWorker.js';
import { isHostShuttingDown } from '../../lib/hostShutdown.js';
import { createRuntimeInstallJob } from '../../lib/runtimeInstallJob.js';
import { emitToOperators } from '../socketIo.js';
import { getVoiceConfig, updateVoiceConfig } from './config.js';

const supported = process.platform === 'darwin' && process.arch === 'arm64' && Number.parseInt(release(), 10) >= 25;
let phase = 'stopped';
let detail = '';
let worker;
let busy = false;

async function installation() {
  if (!supported) return null;
  const saved = await readFile(avatarMarker, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  return /^[a-f0-9]{24}$/.test(saved) && await avatarFilesPresent(saved) ? saved : null;
}

export async function getAvatarStatus() {
  const installed = await installation();
  const autoStart = (await getVoiceConfig().catch(() => null))?.avatar?.autoStart !== false;
  return { supported, installed: Boolean(installed), updateAvailable: Boolean(installed && installed !== await avatarBundle()),
    phase, detail, autoStart };
}

// Start and Stop are the operator's say on whether calls open with the live avatar.
const rememberAutoStart = (autoStart) => updateVoiceConfig({ avatar: { autoStart } })
  .catch(error => console.log(`🎭 avatar.autoStart not saved: ${error.message}`));

function publish(next, message = '') {
  phase = next;
  detail = message;
  emitToOperators('voice:avatar:changed');
}

function assertAvatarCanLaunch() {
  if (isHostShuttingDown()) throw avatarError('PortOS is shutting down.', 503);
}

// The install shares `phase` with the worker: a settled install leaves it `stopped` or `failed`.
const installFailure = error => (error.code === 'MKSERVE_INSTALL_FAILED' ? 'Could not prepare the pinned Python installer. Check your connection and retry.'
  : error.constructor === Error && !error.code ? error.message : 'Installation failed. Check disk space and network access.');
const SETTLED = {
  running: ({ detail }) => ['installing', detail],
  succeeded: () => ['stopped', 'Model installed. Start it when you’re ready.'],
  cancelled: () => ['stopped', 'Installation canceled.'],
  failed: ({ error }) => ['failed', installFailure(error)],
};
const installJob = createRuntimeInstallJob({
  name: 'AvatarForcing', errorCode: 'VOICE_AVATAR',
  steps: ({ signal, report }) => installAvatar({ signal, progress: report }),
  onProgress: status => publish(...SETTLED[status.state](status)),
});
const installing = () => installJob.status().busy;

function stopWorker() {
  if (!worker || phase === 'stopping') return;
  publish('stopping');
  worker.stop();
}

export function stopAvatarForShutdown() {
  void installJob.cancel();
  stopWorker();
}

function start(bundle) {
  assertAvatarCanLaunch();
  publish('starting', 'Warming the avatar model…');
  const owned = openAvatarWorker(avatarPython(bundle), expected => {
    if (worker !== owned) return;
    worker = undefined;
    publish(expected ? 'stopped' : 'failed', expected ? '' : 'The worker stopped. Voice audio still works. Try Start again.');
  });
  worker = owned;
  owned.warmed.then(() => { if (worker === owned && phase === 'starting') publish('running'); },
    () => {});
}

export async function manageAvatar(action) {
  if (action === 'install' || action === 'update') installJob.assertCanStart();
  if (!supported) throw avatarError('AvatarForcing requires Apple Silicon and macOS 26 or later.', 400);
  if (busy) throw avatarError('Another avatar action is in progress.');
  if (action === 'cancel') {
    if (!installing()) throw avatarError('No avatar installation is in progress.');
    void installJob.cancel();
    return getAvatarStatus();
  }
  if (installing()) throw avatarError('Wait for the avatar installation to finish.');
  busy = true;
  try {
    if (action === 'stop') {
      stopWorker();
      await rememberAutoStart(false);
    } else if (action === 'autostart') {
      // A Voice Call view opened: start the worker if the operator wants calls to open live. Quietly does nothing
      // otherwise (not installed, needs an update, already running or starting, a failed start, or autoStart off).
      const bundle = worker || phase !== 'stopped' ? null : await installation();
      const wanted = (await getVoiceConfig())?.avatar?.autoStart !== false;
      if (bundle && wanted && bundle === await avatarBundle()) start(bundle);
    } else {
      if (worker) throw avatarError('Stop AvatarForcing before making this change.');
      const bundle = await installation();
      if (action === 'install' || action === 'update') installJob.start({ detail: 'Preparing model install…' });
      else if (action === 'start') {
        if (!bundle) throw avatarError('Install AvatarForcing before starting it.');
        if (bundle !== await avatarBundle()) throw avatarError('Update AvatarForcing before starting it.');
        start(bundle);
        await rememberAutoStart(true);
      } else if (action === 'uninstall') {
        await rm(avatarRoot, { recursive: true, force: true });
        publish('stopped', 'AvatarForcing and its downloaded weights were removed.');
      }
    }
    return await getAvatarStatus();
  } finally {
    busy = false;
  }
}

// The face the active transceiver channel wears; an unreadable assignment keeps the default.
// Loaded on first render: the library pulls settings and media collections, which the
// runtime's install/start/stop lifecycle never needs.
async function activePortrait() {
  const { getActiveAvatarFilename, loadAvatarPortrait } = await import('./avatarLibrary.js');
  const filename = await getActiveAvatarFilename().catch(() => null);
  return filename ? { key: filename, load: () => loadAvatarPortrait(filename) } : { key: DEFAULT_PORTRAIT_KEY };
}

const workerRunning = () => Boolean(worker) && phase === 'running';

// A stopped, starting or crashed worker is a state the operator controls, not a server fault:
// refuse with a 409 so the request logs as a refusal instead of a route error.
function runningWorker() {
  if (!workerRunning()) throw avatarError('Start AvatarForcing before animating.');
  return worker;
}

export async function renderAvatar(wav, options) {
  runningWorker();
  const portrait = await activePortrait();
  return runningWorker().render(wav, { ...options, portrait });
}

// Idle motion is optional presence: a view whose status is a beat behind the worker (a restart,
// a stop or a crash not yet pushed) gets no frames and keeps its still portrait.
export async function renderAvatarIdle(options) {
  if (!workerRunning()) return;
  const portrait = await activePortrait();
  if (!workerRunning()) return;
  return worker.renderIdle({ ...options, portrait });
}

registerShutdownHook('avatarRuntime:stop', stopAvatarForShutdown);
