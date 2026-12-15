/**
 * MuScriptor (audio → MIDI transcription) runtime installer.
 *
 *   GET  /api/midi-runtime/install → JSON runtime status
 *   POST /api/midi-runtime/install → SSE stream of the venv install
 *
 * The MIDI transcription feature (Rounds reference audio + Music Video source
 * track) runs in an opt-in venv at ~/.portos/venv-muscriptor. Rather than dead-
 * ending on a "run this shell command" hint the first time a user clicks
 * Transcribe, this endpoint bootstraps that venv in-app — the same
 * `INSTALL_MUSCRIPTOR=1 bash scripts/setup-image-video.sh` path the README
 * documents, streamed line-by-line — so first use auto-installs like the image
 * and video model runtimes do. The client opens RuntimeInstallModal on
 * a 503 MIDI_RUNTIME_MISSING and retries the transcription once this completes.
 */

import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { streamSetupScriptInstall } from '../lib/setupScript/streamSetupScriptInstall.js';
import { onClientDisconnect, openSseStream } from '../lib/sseDownload.js';
import {
  resolveMuscriptorPython,
  isMuscriptorRuntimeReady,
  invalidateMuscriptorPython,
  MUSCRIPTOR_VENV_DEFAULT,
} from '../lib/pythonSetup.js';

const router = Router();

const MUSCRIPTOR_LABEL = 'MuScriptor (MIDI transcription)';
const MUSCRIPTOR_INSTALL_ENV = 'INSTALL_MUSCRIPTOR';

const installInFlight = new Map();

router.get('/install', asyncHandler(async (_req, res) => {
  const installed = await isMuscriptorRuntimeReady();
  res.json({
    runtime: 'muscriptor',
    label: MUSCRIPTOR_LABEL,
    installed,
    pythonPath: installed ? resolveMuscriptorPython() : null,
    expectedVenvPath: MUSCRIPTOR_VENV_DEFAULT,
  });
}));

router.post('/install', asyncHandler(async (req, res) => {
  const { send, safeEnd } = openSseStream(res);
  return streamSetupScriptInstall({
    inFlight: installInFlight,
    runtime: 'muscriptor',
    label: MUSCRIPTOR_LABEL,
    target: MUSCRIPTOR_VENV_DEFAULT,
    env: { [MUSCRIPTOR_INSTALL_ENV]: '1' },
    busyMessage: 'A MuScriptor install is already running. Wait for it to finish or restart PortOS.',
    startingMessage: `Starting MuScriptor install via ${MUSCRIPTOR_INSTALL_ENV}=1 bash scripts/setup-image-video.sh`,
    send,
    safeEnd,
    onDisconnect: (handler) => onClientDisconnect(req, res, handler),
    isResponseEnded: () => res.writableEnded,
    preflight: async () => {
      // Probe the import fresh: a partial venv needs repair despite having a binary.
      invalidateMuscriptorPython();
      if (await isMuscriptorRuntimeReady()) return { installedAt: resolveMuscriptorPython() };
    },
    verify: async (code, isActive) => {
      invalidateMuscriptorPython();
      if (!isActive()) return;
      const ready = await isMuscriptorRuntimeReady();
      if (code !== 0) return { type: 'error', message: `Installer exited with code ${code}.` };
      if (ready) return { type: 'complete', message: `MuScriptor ready: ${resolveMuscriptorPython()}` };
      return { type: 'error', message: `Installer exited 0 but MuScriptor can't be imported from ${MUSCRIPTOR_VENV_DEFAULT}. Re-run from a terminal to see what happened.` };
    },
  });
}));

export default router;
