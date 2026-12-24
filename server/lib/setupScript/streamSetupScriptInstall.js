// Stream setup-image-video.sh progress while serializing installs of the same runtime.

import { existsSync } from 'node:fs';
import { createInstallLogger } from '../installLogger.js';
import { SETUP_IMAGE_VIDEO_SCRIPT, spawnSetupScript, stopSetupScript } from './setupScriptRunner.js';
import { createLineReader } from '../streamLines.js';

/**
 * Reserve a runtime before preflight, then stream its installer through the
 * caller's SSE transport. Preflight can return an error or an installed path.
 * Verification returns the terminal event, and can stop probing when inactive.
 */
export async function streamSetupScriptInstall({
  inFlight, runtime, label, target, env, startingMessage, preflight, verify,
  busyMessage = `Another ${label} install is already running. Wait for it to finish or restart PortOS.`,
  eventForLine = (message) => ({ type: 'log', message }),
  send, safeEnd, onDisconnect, isResponseEnded,
}) {
  const endWithError = (message) => {
    send({ type: 'error', message });
    safeEnd();
  };
  if (inFlight.has(runtime)) return endWithError(busyMessage);

  const reservation = {};
  inFlight.set(runtime, reservation);
  const release = () => {
    if (inFlight.get(runtime) === reservation) inFlight.delete(runtime);
  };
  let child;
  let childClosed = false;
  let disconnected = false;
  let failed = false;
  let installLog;
  const isActive = () => !disconnected && !failed && !isResponseEnded();
  const emit = (event) => {
    if (!isActive()) return;
    installLog.onEvent(event);
    send(event);
  };

  const finish = (event) => {
    if (!isActive()) return;
    try {
      emit(event);
      safeEnd();
    } catch (err) {
      console.error(`❌ setup script: ${label} install result could not be sent: ${err.message}`);
    }
  };

  try {
    // A retry may take over a disconnected preflight. A cancelled child still
    // owns its slot until it has stopped writing to the runtime.
    onDisconnect(() => {
      if (!isActive()) return;
      disconnected = true;
      if (!child) release();
      try {
        installLog?.cancel();
        if (child && !childClosed) stopSetupScript(child);
      } catch (err) {
        console.error(`❌ setup script: ${label} install cancellation failed: ${err.message}`);
      }
    });

    let result;
    try {
      result = await preflight(isActive);
    } catch (err) {
      if (isActive()) endWithError(`${label} install preflight failed: ${err.message}`);
      return;
    }
    if (!isActive()) return;
    if (result?.error) return endWithError(result.error);
    if (result?.installedAt) {
      send({ type: 'log', message: `${label} already installed at ${result.installedAt}` });
      send({ type: 'complete', message: 'Already installed — nothing to do.' });
      return safeEnd();
    }
    if (!existsSync(SETUP_IMAGE_VIDEO_SCRIPT)) {
      return endWithError(`Installer script not found at ${SETUP_IMAGE_VIDEO_SCRIPT}`);
    }

    send({ type: 'log', message: startingMessage });
    if (!isActive()) return;
    installLog = createInstallLogger({ installer: label, target });
    installLog.start();
    try {
      child = spawnSetupScript(env);
    } catch (err) {
      return finish({ type: 'error', message: `Installer failed to spawn: ${err.message}` });
    }
  } finally {
    if (!child) release();
  }

  const onLine = (line) => {
    const message = line.trimEnd();
    if (!message || !isActive()) return;
    try {
      emit(eventForLine(message));
    } catch (err) {
      console.error(`❌ setup script: ${label} installer output failed: ${err.message}`);
    }
  };
  // Each stream has its own carry, including carriage-return progress redraws.
  const stdout = createLineReader(onLine, { splitRe: /[\r\n]+/ });
  const stderr = createLineReader(onLine, { splitRe: /[\r\n]+/ });
  child.stdout.on('data', stdout.push);
  child.stderr.on('data', stderr.push);
  child.on('error', (err) => {
    if (childClosed || failed) return;
    // A child that actually spawned (e.g. a signalling error) can still be
    // writing to the runtime, so keep its slot until close.
    if (!child.pid) release();
    finish({ type: 'error', message: `Installer failed to spawn: ${err.message}` });
    failed = true;
  });
  child.on('close', async (code) => {
    if (childClosed) return;
    childClosed = true;
    release();
    try {
      stdout.flush();
      stderr.flush();
      if (failed && !child.pid) return;
      const event = await verify(code, isActive);
      if (event) finish(event);
    } catch (err) {
      if (!isActive()) return;
      console.error(`❌ setup script: ${label} install completion check failed: ${err.message}`);
      finish({ type: 'error', message: `${label} install completion check failed: ${err.message}` });
    }
  });
}
