/**
 * Machine-local inference reservations. Attempts stay charged after failure or restart.
 *
 * Storage: `file-primary` (`data/cos/maintainer-inference.json`) — machine-local,
 * never federated. A bounded budget (one UTC day, current turn, last reservation;
 * no prompt or report content) with serialized atomic writes. Absence is the unused
 * allowance, so no seed or migration; deleting it is not a routine reset because it
 * reopens spending permission. Normal data backups include it.
 */
import { z } from '../../lib/schema/index.js';
import { join } from 'path';
import { PATHS, atomicWrite, readJSONFile } from '../../lib/fileUtils.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { normalizePersistentMindMaintainer } from '../../lib/persistent/persistentMindMaintainer.js';
import { knownContextWindow } from '../../lib/aiToolkit/providerStatus.js';
import { localRuntimeForProvider } from '../../lib/localProviderRuntime.js';
import { probeOpenAiModels } from '../../lib/openAiModelsProbe.js';
import { localPromptCharLimit } from '../../lib/persistent/persistentMindPromptBudget.js';
import { LOCAL_CATALOG_UNAVAILABLE } from '../../lib/persistent/persistentMindLocalRuntimeWait.js';

const FILE = join(PATHS.cos, 'maintainer-inference.json');
const writeQueue = createFileWriteQueue();

/** Live file restore fence: drains in-flight reservations and holds new ones until the restore settles. */
export const withLiveRestore = (restore) => writeQueue(() => restore());
const emptyDay = date => ({ date, calls: 0, paidCalls: 0, reservedMs: 0, remoteCalls: 0, remoteReservedMs: 0 });
const nextUtcReset = now => new Date(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate() + 1)).toISOString();
const ledgerSchema = z.object({ schemaVersion: z.literal(1),
  day: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value),
    calls: z.number().int().nonnegative(), paidCalls: z.number().int().nonnegative(), reservedMs: z.number().int().nonnegative(), remoteCalls: z.number().int().nonnegative().optional(),
    remoteReservedMs: z.number().int().nonnegative().optional() }),
  turn: z.object({ id: z.string().min(1).max(200), calls: z.number().int().nonnegative() }),
  lastReservation: z.object({ lane: z.enum(['local-curation', 'selected-route', 'authorized-escalation']), turnId: z.string(),
    at: z.string().datetime(), timeoutMs: z.number().int().positive(), costUsd: z.null(), usage: z.literal('unknown'),
    dayCall: z.number().int().positive(), turnCall: z.number().int().positive() }),
});
const validateLedger = stored => {
  if (stored !== null && !ledgerSchema.safeParse(stored).success) throw new Error('Maintainer inference ledger is invalid; restore its last valid backup.');
  return stored;
};
const readLedger = () => readJSONFile(FILE, null, { strict: true, logError: false });

/**
 * Read the pinned local runtime's model catalog (`GET /v1/models`; never generates). `status` is `not-local` for a
 * route with no runtime on this machine, `unavailable` when the catalog did not answer (a stopped runtime),
 * `missing-model` when it answered without the configured model, otherwise `ready`.
 */
export async function probeLocalMaintainerCatalog({ provider, model, probe = probeOpenAiModels } = {}) {
  const runtime = localRuntimeForProvider(provider);
  if (!runtime) return { status: 'not-local', runtime: null, catalog: null };
  const described = { kind: runtime.kind, label: runtime.label || runtime.kind, manageUrl: runtime.manageUrl || null };
  const catalog = await probe(runtime.endpoint, { apiKey: provider.apiKey || '', timeoutMs: 3000 });
  if (!catalog?.reachable || !Array.isArray(catalog.models)) return { status: 'unavailable', runtime: described, catalog: null };
  if (!catalog.models.includes(model)) return { status: 'missing-model', runtime: described, catalog };
  return { status: 'ready', runtime: described, catalog };
}

export async function inspectMaintainerInferenceRoute({ role: rawRole, provider, model, thinkingPresetId = null,
  thinkingSelection = null, selfThinkingRequest = null, promptChars, promptBytes,
  probe = probeOpenAiModels } = {}) {
  const role = normalizePersistentMindMaintainer(rawRole);
  if (!role.enabled) return { ok: true, enforced: false };
  const policy = role.inference;
  if (!provider || provider.enabled === false) return { ok: false, reason: 'Maintainer inference provider is unavailable.' };
  // Any provider type may run the role: the human's own profile or a preset a
  // human message chose is their call. Only the mind asking for a remote
  // route on its own is refused, and a preset listed in paidPresetIds is
  // counted against the separate paid-escalation allowance.
  const runtime = localRuntimeForProvider(provider);
  const paid = !runtime;
  if (paid && selfThinkingRequest) {
    return { ok: false, reason: 'Maintainer self-escalation to a remote route is not allowed; a human message can choose that preset.' };
  }
  const escalation = paid && Boolean(thinkingPresetId && thinkingSelection)
    && policy.paidPresetIds.includes(thinkingPresetId) && policy.maxPaidCallsPerDay > 0;
  if (!Number.isInteger(promptChars) || promptChars < 0
      || !Number.isSafeInteger(promptBytes) || promptBytes < promptChars) {
    return { ok: false, reason: 'Maintainer prompt size is unknown; the call was not measured.' };
  }
  // The fixed character cap bounds paid ESCALATION only. Every other route is
  // bounded by the model's real window below, so a large-window model is not
  // held to a size picked for small ones.
  if (escalation && promptChars > policy.maxPromptChars) {
    return { ok: false, reason: `Maintainer prompt exceeds the ${policy.maxPromptChars} character limit; reduce context or report batch size.` };
  }
  let contextTokens = knownContextWindow(provider, model);
  if (runtime) {
    const { status, runtime: described, catalog } = await probeLocalMaintainerCatalog({ provider, model, probe });
    // Typed so the supervisor can hold the wake until this exact runtime answers again instead of stranding it.
    if (status === 'unavailable') {
      return { ok: false, code: LOCAL_CATALOG_UNAVAILABLE, runtime: described,
        reason: `Local maintainer model catalog is unavailable; start ${described.label} or check the configured runtime.` };
    }
    if (status === 'missing-model') return { ok: false, reason: 'Configured maintainer model is absent from the local runtime; select an installed model.' };
    const served = catalog.contextWindows?.[model];
    if (Number.isFinite(served) && served > 0) contextTokens = contextTokens ? Math.min(contextTokens, served) : served;
    if (!contextTokens) return { ok: false, reason: 'Local maintainer context capacity is unknown; configure or verify the runtime context window.' };
  }
  if (runtime) {
    // Same estimate the adapter fits each round to, so a fitted prompt is
    // never refused here.
    const limit = localPromptCharLimit(contextTokens);
    if (!limit || promptChars > limit) return { ok: false, reason: `Maintainer prompt (${promptChars} chars) does not fit the ${contextTokens}-token local window; shrink context or choose a larger local window.` };
  } else if (contextTokens && promptBytes + 9216 > contextTokens) {
    // Remote lane: UTF-8 bytes are a deliberately conservative token bound;
    // reserve room for output and transport framing.
    return { ok: false, reason: 'Maintainer context does not fit the configured model; shrink context or choose a model with a larger window.' };
  }
  return { ok: true, enforced: true, lane: escalation ? 'authorized-escalation' : paid ? 'selected-route' : 'local-curation', contextTokens, policy };
}

/** Reserve atomically BEFORE invoking a provider; no refunds for uncertain calls. */
export async function reserveMaintainerInference({ turnId, lane, policy, now = () => Date.now(),
  read = readLedger, write = ledger => atomicWrite(FILE, ledger), queue = writeQueue } = {}) {
  return queue(async () => {
    const date = new Date(now()).toISOString().slice(0, 10);
    const stored = validateLedger(await read());
    if (stored && date < stored.day.date) return { ok: false, reason: 'Maintainer budget clock moved backwards; check the system clock.', code: 'invalid-clock', disposition: 'hold', status: 'degraded' };
    const day = stored?.day.date === date ? { ...stored.day } : emptyDay(date);
    // Only the active supervisor turn may reach this boundary (CallGuard
    // compares activeTurn.id immediately before reservation). An older turn
    // cannot resume after another is admitted; retrying creates a new id.
    const turn = stored?.turn.id === turnId ? { ...stored.turn } : { id: turnId, calls: 0 };
    if (turn.calls >= policy.maxCallsPerTurn) return { ok: false, reason: 'Maintainer per-turn inference allowance exhausted.', code: 'turn-exhausted', disposition: 'hold', status: 'waiting' };
    const remote = lane !== 'local-curation';
    // Old ledgers cannot distinguish local from remote usage. Carry the
    // conservative total until the next UTC reset rather than reopening spend.
    day.remoteCalls ??= day.calls;
    day.remoteReservedMs ??= day.reservedMs;
    if (remote && (day.remoteCalls >= policy.maxCallsPerDay || day.remoteReservedMs + policy.maxCallMs > policy.maxReservedMsPerDay)) return { ok: false, reason: 'Maintainer daily inference allowance exhausted.', code: 'day-exhausted', disposition: 'reset-wait', retryAt: nextUtcReset(now()), status: 'waiting' };
    if (lane === 'authorized-escalation' && day.paidCalls >= policy.maxPaidCallsPerDay) return { ok: false, reason: 'Maintainer paid escalation allowance exhausted.', code: 'paid-day-exhausted', disposition: 'reset-wait', retryAt: nextUtcReset(now()), status: 'waiting' };
    day.calls += 1; day.reservedMs += policy.maxCallMs; turn.calls += 1;
    if (remote) { day.remoteCalls += 1; day.remoteReservedMs += policy.maxCallMs; }
    if (lane === 'authorized-escalation') day.paidCalls += 1;
    const reservation = { lane, turnId, at: new Date(now()).toISOString(), timeoutMs: policy.maxCallMs,
      costUsd: null, usage: 'unknown', dayCall: day.calls, turnCall: turn.calls };
    await write({ schemaVersion: 1, day, turn, lastReservation: reservation });
    return { ok: true, reservation };
  });
}

export async function readMaintainerInferenceBudget({ now = () => Date.now(), read = readLedger } = {}) {
  const ledger = validateLedger(await read());
  const date = new Date(now()).toISOString().slice(0, 10);
  if (ledger && date < ledger.day.date) throw new Error('Maintainer budget clock moved backwards; check the system clock.');
  return { day: ledger?.day?.date === date ? ledger.day : emptyDay(date),
    lastReservation: ledger?.lastReservation || null, accounting: 'conservative-reserved-time', costUsd: null };
}
