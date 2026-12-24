/**
 * List and delete iOS simulator storage: shut-down simulators and runtimes the selected Xcode does not use.
 *
 * Simulators can hold test data and runtimes are large downloads, so both are only ever offered to the
 * user and never cleared automatically. Any unreadable `simctl` answer offers nothing. The simulators
 * are offered as one group, and only the ones in the offer the user saw can be deleted.
 */

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { runCliBounded } from '../../lib/runCliBounded.js';
import { isPlainObject } from '../../lib/objects.js';
import { safeJSONParse } from '../../lib/jsonIo.js';

const DEVICES_PREFIX = 'simulators:shutdown:';
const RUNTIME_PREFIX = 'simulators:runtime:';

// The last group offered. Its id is derived from its members, so a changed group is a different offer.
let offer = { id: null, udids: new Set() };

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
  return Object.entries(devices).flatMap(([runtime, entries]) => entries
    .filter((device) => device?.udid && device.state === 'Shutdown')
    .map((device) => ({ ...device, title: `${device.name} (${runtimeTitle(runtime)})` })));
}

// 'com.apple.CoreSimulator.SimRuntime.iOS-27-2' -> 'iOS 27.2'
const runtimeTitle = (runtime) => runtime.split('.').pop().replace('-', ' ').replaceAll('-', '.');

function offerDevices(devices) {
  const udids = devices.map((device) => device.udid).sort();
  offer = { id: `${DEVICES_PREFIX}${createHash('sha256').update(udids.join()).digest('hex').slice(0, 16)}`, udids: new Set(udids) };
  return offer.id;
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
  const devicesId = offerDevices(devices);
  const count = `${devices.length} shut-down simulator${devices.length === 1 ? '' : 's'}`;
  return [
    ...(devices.length ? [{
      id: devicesId, label: count, confirmPrompt: `Delete ${count} and all app data?`,
      kind: 'simulator', risk: 'medium', estimatedBytes: deviceBytes || null, busy: false,
      action: { type: 'space-recovery', id: devicesId },
      reason: `Deletes these with their apps and test data: ${devices.map((device) => device.title).join(', ')}. Tests that name one fail until you add it again in Xcode.`,
    }] : []),
    ...runtimes.map((runtime) => ({
      id: `${RUNTIME_PREFIX}${runtime.identifier}`, label: `iOS ${runtime.version} simulator runtime (${runtime.build})`,
      kind: 'simulator', risk: 'medium', estimatedBytes: Number(runtime.sizeBytes) || null, busy: false,
      action: { type: 'space-recovery', id: `${RUNTIME_PREFIX}${runtime.identifier}` },
      reason: 'The selected Xcode does not use this runtime. Testing on this version again needs a new download.',
    })),
  ];
}

export const isSimulatorStorageId = (id) => id.startsWith('simulators:');

/** Delete one offered item, checked again against what `simctl` reports now. */
export async function clearSimulatorStorage(id, { available = hasSimulators } = {}) {
  const outcome = (label, status, reason = null) => ({ id, label, status, reason });
  if (!available()) return outcome('Simulators', 'skipped', 'No simulators on this machine.');
  if (id.startsWith(DEVICES_PREFIX)) {
    if (id !== offer.id) return outcome('Shut-down simulators', 'skipped', 'The list of simulators changed. Scan again to review it.');
    const { udids } = offer;
    // One that shut down after the offer was never shown to the user, and one that was started is in use.
    const targets = (await shutdownDevices()).map((device) => device.udid).filter((udid) => udids.has(udid));
    if (!targets.length) return outcome('Shut-down simulators', 'skipped', 'None left to delete.');
    const { code } = await simctl(['delete', ...targets], 180_000);
    return code === 0 ? outcome(`${targets.length} simulator(s)`, 'cleared')
      : outcome('Shut-down simulators', 'failed', 'simctl could not delete every simulator.');
  }
  const runtime = (await unusedRuntimes()).find((entry) => `${RUNTIME_PREFIX}${entry.identifier}` === id);
  if (!runtime) return outcome('iOS simulator runtime', 'skipped', 'This runtime is gone or Xcode now uses it.');
  const label = `iOS ${runtime.version} simulator runtime (${runtime.build})`;
  const { code } = await simctl(['runtime', 'delete', runtime.identifier], 180_000);
  return code === 0 ? outcome(label, 'cleared') : outcome(label, 'failed', 'simctl could not delete this runtime.');
}
