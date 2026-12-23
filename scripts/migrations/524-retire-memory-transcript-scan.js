/**
 * Strip the stored settings of the retired memory scan of agent transcripts (#25801).
 *
 * - `data/settings.json` `memoryClassifier` was the scan's model assignment. No validator owns the key any more; `PUT /api/settings` drops an echoed copy.
 * - `data/settings.json` `decisionClassifiers.modes` is a strict object over the registered decisions; a stored `memory-worth-extracting`
 *   mode makes the whole slice invalid.
 * - `data/cos/config.json` `domainAutonomy.memory` and `domainBudgets.memory` are keys of strict schemas over the autonomy domains.
 * - `data/notifications.json` `memory_approval` alerts have no type, action or keyboard left. The memories they point at are untouched
 *   and can still be approved or deleted on the Memory tab.
 *
 * Memories, the Mind's records and `data/memory-classifier-config.json` are left in place. Idempotent: with nothing retired stored,
 * nothing is written.
 */

import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

const RETIRED_DECISION = 'memory-worth-extracting';
const RETIRED_DOMAIN = 'memory';
const RETIRED_NOTIFICATION_TYPE = 'memory_approval';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const has = (object, key) => isPlainObject(object) && Object.hasOwn(object, key);
const without = (object, key) => {
  const { [key]: _retired, ...kept } = object;
  return kept;
};

async function stripSettings(rootDir) {
  const path = join(rootDir, 'data', 'settings.json');
  const settings = await readJsonOrNull(path);
  const assigned = has(settings, 'memoryClassifier');
  const gated = has(settings?.decisionClassifiers?.modes, RETIRED_DECISION);
  if (!assigned && !gated) return false;
  const next = without(settings, 'memoryClassifier');
  if (gated) {
    next.decisionClassifiers = { ...next.decisionClassifiers, modes: without(next.decisionClassifiers.modes, RETIRED_DECISION) };
  }
  await writeJsonAtomic(path, next);
  return true;
}

async function stripCosConfig(rootDir) {
  const path = join(rootDir, 'data', 'cos', 'config.json');
  const config = await readJsonOrNull(path);
  const keys = ['domainAutonomy', 'domainBudgets'].filter((key) => has(config?.[key], RETIRED_DOMAIN));
  if (!keys.length) return false;
  const next = { ...config };
  for (const key of keys) next[key] = without(config[key], RETIRED_DOMAIN);
  await writeJsonAtomic(path, next);
  return true;
}

async function dropNotifications(rootDir) {
  const path = join(rootDir, 'data', 'notifications.json');
  const document = await readJsonOrNull(path);
  if (!Array.isArray(document?.notifications)) return 0;
  const notifications = document.notifications.filter((item) => item?.type !== RETIRED_NOTIFICATION_TYPE);
  const dropped = document.notifications.length - notifications.length;
  // Owner-only, as the live writer keeps it.
  if (dropped) await writeJsonAtomic(path, { ...document, notifications }, { mode: 0o600 });
  return dropped;
}

export default {
  async up({ rootDir }) {
    const settings = await stripSettings(rootDir);
    const cosConfig = await stripCosConfig(rootDir);
    const notifications = await dropNotifications(rootDir);
    if (settings || cosConfig || notifications) {
      console.log(`🧹 Retired the memory transcript scan (settings: ${settings}, CoS config: ${cosConfig}, alerts: ${notifications})`);
    }
    return { settings, cosConfig, notifications };
  },
};
