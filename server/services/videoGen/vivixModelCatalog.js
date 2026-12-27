/**
 * Vivix model catalog and credit balance: which models the configured API key may
 * call (`GET /v1/models`) and what each credit ledger can spend (`GET /v1/balance`).
 *
 * Both answers are scoped to the key's workspace, so the cache records a short
 * hash of the key it was read with and refetches when the key changes. The cache
 * (`.cache/vivix-model-catalog.json`) is disposable, machine-local account
 * metadata: never the key itself, never federated, no migration. 24-hour TTL,
 * five-minute backoff after a failure, last good list kept on error; without a
 * live read the picker offers the shipped W1.2 list (entitlement unknown).
 */
import { join } from 'node:path';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { PATHS } from '../../lib/paths.js';
import { createCachedRemoteCatalog } from '../../lib/mediaModels/cachedRemoteCatalog.js';
import { VIVIX_AVATAR_MODEL, VIVIX_LIVE_MODEL_ID, VIVIX_VIDEO_MODEL_IDS } from '../../lib/video/vivixVideoModels.js';
import { getSettings } from '../settings.js';
import { VIVIX_API_BASE, resolveVivixApiKey, vivixGet } from './vivixApi.js';

const TTL = 24 * 60 * 60 * 1000;
const RETRY = 5 * 60 * 1000;
// Every model id PortOS uses: the W1.2 speeds, the A1 avatar and A1 live sessions.
const OFFERED_IDS = Object.freeze([...VIVIX_VIDEO_MODEL_IDS, VIVIX_AVATAR_MODEL.id, VIVIX_LIVE_MODEL_ID]);
const VERSION = `1:${OFFERED_IDS.join(',')}`;
const W12_FAMILY = 'vivix-w1.2';
const LEDGERS = Object.freeze(['A', 'W']);

const keyHash = (apiKey) => (apiKey ? createHash('sha256').update(apiKey).digest('hex').slice(0, 16) : null);

// What PortOS does not render yet, by model name prefix.
const unsupportedReason = (name) => (name.startsWith('vivix-w1-stream') ? 'Real-time Streaming World sessions (private beta)'
  : 'Not in PortOS\'s Vivix model list yet');

/**
 * The PortOS W1.2 models a `/v1/models` answer enables. A speed variant counts as
 * enabled when it is listed by name or the bare W1.2 family is, since the docs'
 * example lists only the family. Tagged-only entries are not sent by PortOS.
 */
export function parseVivixModels(data) {
  const rows = Array.isArray(data?.models) ? data.models : null;
  if (!rows) throw new Error('Malformed /v1/models response');
  const models = rows
    .filter((row) => typeof row?.name === 'string' && row.name && row.name.length <= 100)
    .map((row) => ({ name: row.name, ...(typeof row.tag === 'string' && row.tag ? { tag: row.tag.slice(0, 64) } : {}) }));
  const bare = new Set(models.filter((row) => !row.tag).map((row) => row.name));
  const available = OFFERED_IDS.filter((id) => bare.has(id) || (VIVIX_VIDEO_MODEL_IDS.includes(id) && bare.has(W12_FAMILY)));
  const unsupported = [...new Set(models.map((row) => row.name))]
    .filter((name) => !OFFERED_IDS.includes(name))
    .map((id) => ({ id, reason: unsupportedReason(id) }));
  return { models, available, unsupported };
}

/** `[{ scope: 'A' | 'W', available }]`, in A, W order. */
export function parseVivixBalances(data) {
  const rows = Array.isArray(data?.balances) ? data.balances : null;
  if (!rows) throw new Error('Malformed /v1/balance response');
  return LEDGERS.map((scope) => {
    const value = Number(rows.find((row) => row?.scope === scope)?.available);
    return { scope, available: Number.isFinite(value) ? value : null };
  });
}

function readDisk(disk) {
  const { fetchedAt, keyHash: hash, models, available, unsupported, balances } = disk;
  if (typeof hash !== 'string' || !Array.isArray(models) || !Array.isArray(available) || !available.every((id) => OFFERED_IDS.includes(id))
    || !Array.isArray(unsupported) || !Array.isArray(balances)) return null;
  return { fetchedAt, keyHash: hash, models, available, unsupported, balances };
}

export function _createVivixModelCatalog({
  resolveKey = async () => resolveVivixApiKey(await getSettings().catch(() => null)),
  fetchData = (apiKey, path) => vivixGet({ apiKey, path }),
  cachePath = join(PATHS.installRoot, '.cache', 'vivix-model-catalog.json'), now = Date.now,
} = {}) {
  let liveKeyHash = null;
  let lastGetKeyHash = undefined;
  const idSecret = randomBytes(16);
  const credentialIdentity = (hash) => (hash ? createHmac('sha256', idSecret).update(hash).digest('hex').slice(0, 16) : null);
  const catalog = createCachedRemoteCatalog({
    label: 'Vivix models',
    source: `${VIVIX_API_BASE}/v1/models`,
    cachePath, version: VERSION, ttl: TTL, retry: RETRY, now, readDisk,
    fetchLive: async () => {
      const apiKey = await resolveKey();
      if (!apiKey) throw new Error('no Vivix API key is configured (Settings → Credentials)');
      const [models, balances] = await Promise.all([fetchData(apiKey, '/v1/models'), fetchData(apiKey, '/v1/balance')]);
      return { keyHash: keyHash(apiKey), ...parseVivixModels(models), balances: parseVivixBalances(balances) };
    },
    project: (cached) => (cached
      ? { models: cached.models, available: cached.available, unsupported: cached.unsupported, balances: cached.balances, keyHash: cached.keyHash }
      : { models: [], available: [...OFFERED_IDS], unsupported: [], balances: [], keyHash: null }),
  });
  const present = (view) => {
    const { keyHash: hash, ...rest } = view;
    // A list read with another key says nothing about this one.
    const otherKey = view.fetchedAt != null && hash !== liveKeyHash;
    const identity = { keyConfigured: !!liveKeyHash, credentialId: credentialIdentity(liveKeyHash) };
    return otherKey
      ? { ...rest, available: [...OFFERED_IDS], models: [], unsupported: [], balances: [], stale: true, bundled: true, ...identity }
      : { ...rest, ...identity };
  };
  return {
    async get({ refresh = false } = {}) {
      const nextKeyHash = keyHash(await resolveKey());
      await catalog.ready();
      const keyChanged = (catalog.current().fetchedAt != null && catalog.current().keyHash !== nextKeyHash)
        || (lastGetKeyHash !== undefined && lastGetKeyHash !== nextKeyHash);
      liveKeyHash = nextKeyHash;
      lastGetKeyHash = nextKeyHash;
      return present(await catalog.get({ refresh: refresh || keyChanged }));
    },
    /** The cached view for a submit check; never fetches. */
    async cached() {
      liveKeyHash = keyHash(await resolveKey());
      await catalog.ready();
      return present(catalog.current());
    },
  };
}

const catalog = _createVivixModelCatalog();
export const getVivixModelCatalog = (options) => catalog.get(options);

/** A live list that no longer enables `modelId` refuses before the paid upload and submit. */
export async function assertVivixCatalogModel(modelId) {
  const current = await catalog.cached();
  if (!current.bundled && !current.available.includes(modelId)) {
    throw Object.assign(new Error(`Vivix ${modelId} is not enabled for this API key; refresh the Vivix model list or choose another model`), { status: 400, code: 'VIVIX_MODEL_UNAVAILABLE' });
  }
}
