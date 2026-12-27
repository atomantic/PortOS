/**
 * Stop shipping the three disabled Nodecode presets while retaining support for
 * existing connections. The legacy gateway definition and endpoint guard stay
 * intact. Remove only the complete, untouched, keyless original preset group
 * (including the historical additive migration on a fresh install). Never
 * remove individual siblings from a configured group or delete graph rows.
 */
import { isDeepStrictEqual } from 'node:util';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readProvidersDoc, writeJsonAtomic } from './_lib.js';

const ORIGINAL = JSON.parse(await readFile(new URL('./__fixtures__/489-nodecode-providers.json', import.meta.url), 'utf-8'));
const IDS = Object.keys(ORIGINAL);

function untouched(record, id) {
  if (!record || typeof record !== 'object') return false;
  const comparable = { ...record };
  // Only known no-pin/default normalization is equivalent to the original.
  for (const field of ['fallbackProvider', 'fallbackModel', 'ultraModel', 'numCtx', 'contextWindow', 'effort']) {
    if (comparable[field] === null) delete comparable[field];
  }
  // The graph backfill may derive exactly the same shipped group in place.
  // Only its conventional identity is equivalent; a custom service is not.
  if (comparable.serviceId === 'nodecode' && comparable.harnessId === (id === 'nodecode' ? 'direct' : 'opencode')
      && comparable.method === ORIGINAL[id].type) {
    for (const field of ['serviceId', 'harnessId', 'method']) delete comparable[field];
    if (id === 'nodecode' && comparable.command === null) delete comparable.command;
    if (id !== 'nodecode' && comparable.apiKey === '') delete comparable.apiKey;
    if (!Object.hasOwn(comparable, 'secretEnvVars')) comparable.secretEnvVars = [];
  }
  return isDeepStrictEqual(comparable, ORIGINAL[id]);
}

const namesNodecode = (value) => IDS.some((id) => JSON.stringify(value ?? null).includes(`"${id}"`));

async function configReferencesNodecode(rootDir) {
  // Preserve references outside provider records; unreadable settings are not
  // evidence of an unused provider.
  for (const rel of ['data/settings.json', 'data/cos/config.json', 'data/cos/state.json']) {
    const raw = await readFile(join(rootDir, rel), 'utf-8').catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (raw === null) continue;
    try {
      if (namesNodecode(JSON.parse(raw))) return true;
    } catch { return true; }
  }
  return false;
}

export default {
  async up({ rootDir }) {
    const doc = await readProvidersDoc({ rootDir });
    if (!doc.ok) return { ok: false, reason: doc.reason, removed: 0 };
    const { config, providers } = doc;
    if (!IDS.every((id) => untouched(providers[id], id))) return { ok: true, removed: 0 };
    const otherProviders = Object.fromEntries(Object.entries(providers).filter(([id]) => !IDS.includes(id)));
    if (namesNodecode({ ...config, providers: otherProviders }) || process.env.NODECODE_API_KEY) return { ok: true, removed: 0 };
    const envFile = await readFile(join(rootDir, '.env'), 'utf-8').catch((error) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    // Even a placeholder is a deliberate environment configuration: preserve it.
    if (/^\s*(?:export\s+)?NODECODE_API_KEY\s*=/m.test(envFile) || await configReferencesNodecode(rootDir)) {
      return { ok: true, removed: 0 };
    }
    for (const id of IDS) delete providers[id];
    await writeJsonAtomic(doc.path, config);
    console.log('🧹 Removed untouched, disabled Nodecode default presets');
    return { ok: true, removed: IDS.length };
  },
};
