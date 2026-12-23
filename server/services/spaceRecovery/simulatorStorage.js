/**
 * List and delete iOS simulator storage: shut-down simulators and runtimes the selected Xcode does not use.
 *
 * Simulators can hold test data and runtimes are large downloads, so both are only ever offered to the
 * user and never cleared automatically. Any unreadable `simctl` answer offers nothing.
 */

import { homedir } from 'os';
import { existsSync } from 'fs';
import { join } from 'path';
import { runCliBounded } from '../../lib/runCliBounded.js';
import { isPlainObject } from '../../lib/objects.js';
import { safeJSONParse } from '../../lib/jsonIo.js';

const DEVICES_ID = 'simulators:shutdown';
const RUNTIME_PREFIX = 'simulators:runtime:';

const simctl = (args, timeoutMs = 20_000) => runCliBounded('xcrun', ['simctl', ...args], { timeoutMs });

async function simctlJson(args) {
  const { code, stdout } = await simctl(args);
  const parsed = code === 0 ? safeJSONParse(stdout, null) : null;
  return isPlainObject(parsed) ? parsed : null;
}

/** Simulators that are not running, or an empty list when they cannot be read. */
async function shutdownDevices() {
  const devices = (await simctlJson(['list', 'devices', '-j']))?.devices;
  if (!isPlainObject(devices)) return [];
  return Object.values(devices).flat().filter((device) => device?.udid && device.state === 'Shutdown');
}

/** Runtimes no installed SDK chooses. Without Xcode's choices, none can be called unused. */
async function unusedRuntimes() {
  const [runtimes, matches] = await Promise.all([
    simctlJson(['runtime', 'list', '-j']), simctlJson(['runtime', 'match', 'list', '-j']),
  ]);
  const chosen = new Set(Object.values(matches ?? {}).map((match) => match?.chosenRuntimeBuild).filter(Boolean));
  if (!runtimes || chosen.size === 0) return [];
  return Object.values(runtimes).filter((runtime) => runtime?.identifier && runtime.build
    && runtime.deletable === true && runtime.state === 'Ready' && !chosen.has(runtime.build));
}

// `xcrun` can open an install dialog on a Mac without developer tools, so look for simulator data first.
const hasSimulators = () => process.platform === 'darwin'
  && existsSync(join(homedir(), 'Library', 'Developer', 'CoreSimulator'));

export async function listSimulatorStorage({ available = hasSimulators } = {}) {
  if (!available()) return [];
  const [devices, runtimes] = await Promise.all([shutdownDevices(), unusedRuntimes()]);
  const deviceBytes = devices.reduce((sum, device) => sum + (Number(device.dataPathSize) || 0), 0);
  return [
    ...(devices.length ? [{
      id: DEVICES_ID, label: `${devices.length} shut-down iOS simulator${devices.length === 1 ? '' : 's'}`,
      kind: 'simulator', risk: 'medium', estimatedBytes: deviceBytes || null, busy: false,
      action: { type: 'space-recovery', id: DEVICES_ID },
      reason: 'Deletes the simulators with their apps and test data. Tests that name a simulator fail until you add it again in Xcode.',
    }] : []),
    ...runtimes.map((runtime) => ({
      id: `${RUNTIME_PREFIX}${runtime.identifier}`, label: `iOS ${runtime.version} simulator runtime (${runtime.build})`,
      kind: 'simulator', risk: 'medium', estimatedBytes: Number(runtime.sizeBytes) || null, busy: false,
      action: { type: 'space-recovery', id: `${RUNTIME_PREFIX}${runtime.identifier}` },
      reason: 'The selected Xcode does not use this runtime. Testing on this version again needs a new download.',
    })),
  ];
}

export const isSimulatorStorageId = (id) => id === DEVICES_ID || id.startsWith(RUNTIME_PREFIX);

/** Delete one offered item, checked again against what `simctl` reports now. */
export async function clearSimulatorStorage(id, { available = hasSimulators } = {}) {
  const outcome = (label, status, reason = null) => ({ id, label, status, reason });
  if (!available()) return outcome('iOS simulators', 'skipped', 'No simulators on this machine.');
  if (id === DEVICES_ID) {
    const devices = await shutdownDevices();
    if (!devices.length) return outcome('Shut-down iOS simulators', 'skipped', 'None left to delete.');
    const { code } = await simctl(['delete', ...devices.map((device) => device.udid)], 180_000);
    return code === 0 ? outcome(`${devices.length} iOS simulator(s)`, 'cleared')
      : outcome('Shut-down iOS simulators', 'failed', 'simctl could not delete every simulator.');
  }
  const runtime = (await unusedRuntimes()).find((entry) => `${RUNTIME_PREFIX}${entry.identifier}` === id);
  if (!runtime) return outcome('iOS simulator runtime', 'skipped', 'This runtime is gone or Xcode now uses it.');
  const label = `iOS ${runtime.version} simulator runtime (${runtime.build})`;
  const { code } = await simctl(['runtime', 'delete', runtime.identifier], 180_000);
  return code === 0 ? outcome(label, 'cleared') : outcome(label, 'failed', 'simctl could not delete this runtime.');
}
