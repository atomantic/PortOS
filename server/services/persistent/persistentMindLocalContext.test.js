import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ZodError } from '../../lib/schema/index.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { PATHS } from '../../lib/paths.js';
import { atomicWrite, readJSONFileStrict } from '../../lib/fileUtils.js';
import { detectSystemCapabilities } from '../../lib/systemCapabilities.js';
import { getMemoryStats } from '../../lib/memoryStats.js';
import { appendMindEvent } from '../agent/agentRunEventLog.js';
import { loadState } from '../cos/cosState.js';
import { ensureContextWindow } from '../ollamaManager.js';
import { getProviderById, updateProvider } from '../provider/providers.js';
import { adjustPersistentMindLocalContext, getPersistentMindLocalContextCatalog, withLiveRestore } from './persistentMindLocalContext.js';

vi.mock('../../lib/paths.js', async (original) => makePathsProxy(await original(), {
  dataRoot: () => lazyTempDataRoot('portos-mind-local-context-'),
}));
vi.mock('../../lib/fileUtils.js', async original => {
  const actual = await original();
  return {
    ...actual,
    atomicWrite: vi.fn(actual.atomicWrite),
    readJSONFileStrict: vi.fn(actual.readJSONFileStrict),
  };
});
vi.mock('../../lib/systemCapabilities.js', () => ({ detectSystemCapabilities: vi.fn() }));
vi.mock('../../lib/memoryStats.js', () => ({ getMemoryStats: vi.fn() }));
vi.mock('../agent/agentRunEventLog.js', () => ({ appendMindEvent: vi.fn() }));
vi.mock('../cos/cosState.js', async original => {
  const { createFileWriteQueue } = await import('../../lib/fileWriteQueue.js');
  return { ...await original(), loadState: vi.fn(), saveState: vi.fn(), withStateLock: createFileWriteQueue() };
});
vi.mock('../ollamaManager.js', () => ({ ensureContextWindow: vi.fn() }));
vi.mock('../provider/providers.js', () => ({ getProviderById: vi.fn(), updateProvider: vi.fn() }));

const historyPath = join(PATHS.cos, 'persistent-mind-local-context.json');
const gibibyte = 1024 ** 3;
const minute = 60_000;
const day = 24 * 60 * minute;
const now = Date.parse('2026-01-01T12:00:00Z');
const profile = { enabled: true, providerId: 'example-local', model: 'example-model' };
const provider = {
  id: profile.providerId,
  name: 'Example Ollama',
  type: 'api',
  endpoint: 'http://127.0.0.1:11434/v1',
  numCtx: 1024,
  defaultModel: 'example-default-model',
};
const activeTurn = { id: 'example-turn' };
const args = { numCtx: 2048, reason: 'Read the current plan' };
const caller = (requestId = 'example-request') => ({ turnId: activeTurn.id, requestId });

function configureMind(grants) {
  loadState.mockResolvedValue({
    config: { persistentMindProfile: profile, persistentMindCapabilities: grants },
    persistentMind: { activeTurn, enabled: true, started: true, mindId: 'example-mind' },
  });
}

async function expectNoAdjustment() {
  expect(updateProvider).not.toHaveBeenCalled();
  expect(ensureContextWindow).not.toHaveBeenCalled();
  expect(appendMindEvent).not.toHaveBeenCalled();
  await expect(readFile(historyPath)).rejects.toMatchObject({ code: 'ENOENT' });
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  await mkdir(PATHS.cos, { recursive: true });
  await rm(historyPath, { force: true, recursive: true });
  configureMind({ adjustLocalContext: true });
  getProviderById.mockImplementation(async (id) => (id === profile.providerId ? provider : null));
  detectSystemCapabilities.mockResolvedValue({ totalMemoryGb: 32 });
  getMemoryStats.mockResolvedValue({ free: 24 * gibibyte });
  updateProvider.mockResolvedValue(undefined);
  ensureContextWindow.mockResolvedValue({ applied: true });
  appendMindEvent.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
afterAll(cleanupTempDataRoots);

it.each([undefined, { adjustLocalContext: false }, { adjustLocalContext: 'true' }])(
  'requires an explicit capability grant (%j)',
  async (grants) => {
    configureMind(grants);
    expect(await getPersistentMindLocalContextCatalog()).toMatchObject({ enabled: false, eligible: true });
    expect(await adjustPersistentMindLocalContext(args, caller())).toEqual({
      ok: false,
      error: 'adjustLocalContext is not granted',
    });
    await expectNoAdjustment();
  },
);

it.each([
  ['another turn', { ...caller(), turnId: 'example-old-turn' }],
  ['a missing request id', { turnId: activeTurn.id }],
  ['a non-string request id', caller(42)],
  ['an aborted call', { ...caller(), signal: AbortSignal.abort() }],
])('refuses %s even when the capability is granted', async (_label, context) => {
  expect(await adjustPersistentMindLocalContext(args, context)).toEqual({
    ok: false,
    error: 'Request requires the active mind turn',
  });
  await expectNoAdjustment();
});

it.each([
  ['a missing provider', null],
  ['a CLI wrapper', { ...provider, type: 'cli' }],
  ['a remote runtime endpoint', { ...provider, endpoint: 'https://example.com/v1' }],
  ['an API key', { ...provider, apiKey: 'example-test-key' }],
  ['an API key env var', { ...provider, apiKeyEnvVar: 'EXAMPLE_API_KEY' }],
  ['a gateway', { ...provider, gatewayBacked: true }],
  ['an OrcaRouter provider', { ...provider, orcarouterBacked: true }],
  ['provider-specific environment', { ...provider, envVars: { EXAMPLE_ENV: 'test' } }],
])('rejects %s as an ineligible provider', async (_label, record) => {
  getProviderById.mockResolvedValue(record);
  expect(await getPersistentMindLocalContextCatalog()).toMatchObject({ enabled: true, eligible: false });
  expect(await adjustPersistentMindLocalContext(args, caller())).toEqual({
    ok: false,
    error: "Only the mind's local API provider can adjust numCtx",
  });
  await expectNoAdjustment();
});

it.each([
  ['CPU installed RAM', { totalMemoryGb: 8 }, {}, 2048, null, 'cpu-only-ram-ceiling:2048'],
  ['free RAM', { totalMemoryGb: 32 }, { free: 10 * gibibyte }, 4500, null, 'free-memory-ceiling:4500'],
  ['exhausted RAM headroom', { totalMemoryGb: 32 }, { free: 7 * gibibyte }, 512, null, 'free-memory-ceiling:512'],
  ['CUDA VRAM', { totalMemoryGb: 64, cuda: { status: 'available', maxVramGb: 10 } }, {}, 16384, 10, 'gpu-vram-ceiling:16384'],
  ['Apple Silicon unified RAM', { totalMemoryGb: 24, appleSilicon: true }, {}, 65536, 24, 'gpu-vram-ceiling:65536'],
])('enforces the %s ceiling in both catalog and mutation', async (_label, capabilities, memory, max, maxVramGb, reason) => {
  detectSystemCapabilities.mockResolvedValue(capabilities);
  getMemoryStats.mockResolvedValue(memory);
  const catalog = await getPersistentMindLocalContextCatalog();
  expect(catalog).toMatchObject({
    enabled: true,
    eligible: true,
    providerId: profile.providerId,
    model: profile.model,
    numCtx: provider.numCtx,
    clamp: { min: 512, max, host: { hasUsableGpu: maxVramGb !== null, maxVramGb } },
  });
  expect(catalog.clamp.reasons).toContain(reason);
  expect(await adjustPersistentMindLocalContext({ ...args, numCtx: max + 1 }, caller())).toMatchObject({
    ok: false,
    error: expect.stringContaining('exceeds the safe ceiling'),
    clamp: catalog.clamp,
  });
  await expectNoAdjustment();
  expect(await adjustPersistentMindLocalContext({ ...args, numCtx: max }, caller())).toMatchObject({
    ok: true,
    numCtx: max,
    clamp: catalog.clamp,
  });
  expect(updateProvider).toHaveBeenCalledExactlyOnceWith(profile.providerId, { numCtx: max });
});

it.each([
  ['a context below the minimum', { numCtx: 511 }],
  ['a context above the maximum', { numCtx: 131073 }],
  ['a fractional context', { numCtx: 2048.5 }],
  ['a numeric string', { numCtx: '2048' }],
  ['a blank reason', { reason: '   ' }],
  ['an oversized reason', { reason: 'x'.repeat(241) }],
  ['a caller-supplied provider', { providerId: 'example-other-provider' }],
])('rejects %s before loading state or mutating anything', async (_label, invalid) => {
  await expect(adjustPersistentMindLocalContext({ ...args, ...invalid }, caller())).rejects.toBeInstanceOf(ZodError);
  expect(loadState).not.toHaveBeenCalled();
  await expectNoAdjustment();
});

it.each([512, 131072])('accepts the inclusive wire bound %d when the host supports it', async (numCtx) => {
  detectSystemCapabilities.mockResolvedValue({ totalMemoryGb: 128, cuda: { status: 'available', maxVramGb: 40 } });
  getMemoryStats.mockResolvedValue({ free: 90 * gibibyte });
  expect(await adjustPersistentMindLocalContext({ ...args, numCtx }, caller())).toMatchObject({ ok: true, numCtx });
});

it.each([
  ['corrupt JSON', '{"schemaVersion":1,"history": ['],
  ['a non-object root', 'null'],
  ['a future schema version', '{"schemaVersion":2,"history":[]}'],
  ['a missing schema version', '{"history":[]}'],
  ['a non-array history', '{"schemaVersion":1,"history":{}}'],
  ['a non-object row', '{"schemaVersion":1,"history":[null]}'],
  ['an array row', '{"schemaVersion":1,"history":[[]]}'],
  ['an invalid debit timestamp', '{"schemaVersion":1,"history":[{"requestId":"example","at":"unknown"}]}'],
])('refuses %s without changing the ledger or provider', async (_label, original) => {
  await writeFile(historyPath, original);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(await adjustPersistentMindLocalContext(args, caller())).toMatchObject({
    ok: false,
    error: expect.stringContaining('Local context adjustment ledger'),
  });
  expect(updateProvider).not.toHaveBeenCalled();
  expect(ensureContextWindow).not.toHaveBeenCalled();
  expect(atomicWrite).not.toHaveBeenCalled();
  expect(await readFile(historyPath, 'utf8')).toBe(original);
});

it('refuses a filesystem read error without changing the ledger or provider', async () => {
  // Reading a directory as a file raises EISDIR on both supported platforms.
  await mkdir(historyPath);
  const original = join(historyPath, 'example-file');
  await writeFile(original, 'preserve me');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(await adjustPersistentMindLocalContext(args, caller())).toEqual({
    ok: false,
    error: 'Local context adjustment ledger is unreadable',
  });
  expect(updateProvider).not.toHaveBeenCalled();
  expect(ensureContextWindow).not.toHaveBeenCalled();
  expect(atomicWrite).not.toHaveBeenCalled();
  expect(await readFile(original, 'utf8')).toBe('preserve me');
});

it('never changes the provider if the debit cannot be persisted', async () => {
  const writeError = new Error('Example ledger write failed');
  atomicWrite.mockRejectedValueOnce(writeError);
  await expect(adjustPersistentMindLocalContext(args, caller())).rejects.toBe(writeError);
  await expectNoAdjustment();
});

it('keeps the debit and refuses to replay an unconfirmed provider update', async () => {
  const updateError = new Error('Example provider update failed');
  updateProvider.mockImplementationOnce(async () => {
    const { history } = JSON.parse(await readFile(historyPath, 'utf8'));
    expect(history).toEqual([expect.objectContaining({ ...caller(), ...args })]);
    throw updateError;
  });
  await expect(adjustPersistentMindLocalContext(args, caller())).rejects.toBe(updateError);
  const reserved = await readFile(historyPath, 'utf8');
  expect(await adjustPersistentMindLocalContext(args, caller())).toEqual({
    ok: false,
    error: 'Previous local context adjustment outcome is unconfirmed',
  });
  expect(await adjustPersistentMindLocalContext(args, caller('another-request'))).toEqual({
    ok: false,
    error: 'Local context adjustments must be spaced apart',
  });
  expect(await readFile(historyPath, 'utf8')).toBe(reserved);
  expect(updateProvider).toHaveBeenCalledTimes(1);
  expect(ensureContextWindow).not.toHaveBeenCalled();
});

it.each([false, true])('preserves the debit on an outcome read error (daemon failure: %s)', async daemonFails => {
  const originalRow = { ...args, requestId: 'previous-request', at: new Date(now - day).toISOString() };
  await writeFile(historyPath, JSON.stringify({ schemaVersion: 1, history: [originalRow] }));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const reloadError = new Error('Example daemon reload failed');
  let reserved;
  ensureContextWindow.mockImplementationOnce(async () => {
    reserved = await readFile(historyPath, 'utf8');
    readJSONFileStrict.mockResolvedValueOnce({ ok: false });
    if (daemonFails) throw reloadError;
    return { applied: true };
  });

  const adjustment = adjustPersistentMindLocalContext(args, caller());
  if (daemonFails) {
    await expect(adjustment).rejects.toBe(reloadError);
  } else {
    await expect(adjustment).resolves.toMatchObject({ ok: true, daemon: { applied: true } });
  }
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not record local context adjustment outcome'));
  expect(atomicWrite).toHaveBeenCalledTimes(1);
  expect(await readFile(historyPath, 'utf8')).toBe(reserved);
  expect(JSON.parse(reserved).history[0]).toEqual(originalRow);
});

it('replays a version 1 debit created before provider confirmation was recorded', async () => {
  const row = { ...caller(), ...args, at: new Date(now).toISOString(), providerId: profile.providerId };
  await writeFile(historyPath, JSON.stringify({ schemaVersion: 1, history: [row] }));
  expect(await adjustPersistentMindLocalContext(args, caller())).toEqual({
    ok: true,
    duplicate: true,
    numCtx: args.numCtx,
    providerId: profile.providerId,
  });
  expect(updateProvider).not.toHaveBeenCalled();
  expect(ensureContextWindow).not.toHaveBeenCalled();
  expect(atomicWrite).not.toHaveBeenCalled();
});

it('holds the debit behind the live restore fence so a restored ledger is not overwritten (#24494)', async () => {
  const release = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const restoring = withLiveRestore(async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  const adjusting = adjustPersistentMindLocalContext(args, caller());
  await new Promise(resolve => setTimeout(resolve, 25));
  expect(updateProvider).not.toHaveBeenCalled();
  await expect(readFile(historyPath)).rejects.toMatchObject({ code: 'ENOENT' });
  release.resolve();
  await restoring;
  await expect(adjusting).resolves.toMatchObject({ ok: true, numCtx: 2048 });
  expect(updateProvider).toHaveBeenCalledTimes(1);
});

it('persists an Ollama adjustment and reuses the recorded request without repeating side effects', async () => {
  const context = caller();
  const result = await adjustPersistentMindLocalContext({ ...args, reason: `  ${args.reason}  ` }, context);
  expect(result).toMatchObject({
    ok: true,
    providerId: profile.providerId,
    previousNumCtx: provider.numCtx,
    numCtx: args.numCtx,
    daemon: { applied: true },
  });
  expect(JSON.parse(await readFile(historyPath, 'utf8'))).toEqual({
    schemaVersion: 1,
    history: [{
      ...context,
      at: new Date(now).toISOString(),
      providerId: profile.providerId,
      previousNumCtx: provider.numCtx,
      numCtx: args.numCtx,
      reason: args.reason,
      clampMax: result.clamp.max,
      daemon: { applied: true },
    }],
  });
  expect(await adjustPersistentMindLocalContext(args, context)).toEqual({
    ok: true,
    duplicate: true,
    numCtx: args.numCtx,
    providerId: profile.providerId,
  });
  expect(await adjustPersistentMindLocalContext({ ...args, numCtx: 4096 }, context)).toEqual({
    ok: false,
    error: 'Request id already used',
  });
  expect(updateProvider).toHaveBeenCalledExactlyOnceWith(profile.providerId, { numCtx: args.numCtx });
  expect(ensureContextWindow).toHaveBeenCalledExactlyOnceWith(args.numCtx, profile.model);
  expect(appendMindEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    kind: 'mind.local-context.adjusted',
    turnId: activeTurn.id,
    data: expect.objectContaining({ numCtx: args.numCtx, daemonApplied: true }),
  }));
});

it('records the request before the daemon reload and lets an agent status save complete during it', async () => {
  const { updateAgent } = await import('../cos/cosAgentLifecycle.js');
  const state = await loadState();
  state.agents = { 'example-agent': { id: 'example-agent', status: 'running', metadata: {} } };
  const entered = Promise.withResolvers();
  const daemon = Promise.withResolvers();
  const outcome = { applied: true, contextLength: args.numCtx };
  ensureContextWindow.mockImplementationOnce(() => {
    entered.resolve();
    return daemon.promise;
  });
  const adjustment = adjustPersistentMindLocalContext(args, caller());
  let update;
  let agent;
  try {
    await entered.promise;
    const { history } = JSON.parse(await readFile(historyPath, 'utf8'));
    expect(history).toEqual([expect.objectContaining({ ...caller(), ...args })]);
    expect(history[0]).not.toHaveProperty('daemon');
    update = updateAgent('example-agent', { status: 'paused' }).then(value => { agent = value; });
    await vi.waitFor(() => expect(agent?.status).toBe('paused'));
  } finally {
    daemon.resolve(outcome);
    await Promise.all([adjustment, update]);
  }
  expect(await adjustment).toMatchObject({ daemon: outcome });
  expect(JSON.parse(await readFile(historyPath, 'utf8')).history[0].daemon).toEqual(outcome);
  expect(appendMindEvent).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ daemonApplied: true }) }));
});

it('updates another eligible local runtime without nudging Ollama', async () => {
  getProviderById.mockResolvedValue({ ...provider, name: 'Example LM Studio', endpoint: 'http://127.0.0.1:1234/v1' });
  expect(await adjustPersistentMindLocalContext(args, caller())).toMatchObject({ ok: true, daemon: null });
  expect(updateProvider).toHaveBeenCalledExactlyOnceWith(profile.providerId, { numCtx: args.numCtx });
  expect(ensureContextWindow).not.toHaveBeenCalled();
});

it('enforces spacing and the rolling daily quota from persisted adjustment history', async () => {
  expect((await adjustPersistentMindLocalContext(args, caller('request-0'))).ok).toBe(true);
  vi.setSystemTime(now + 10 * minute - 1);
  expect(await adjustPersistentMindLocalContext(args, caller('too-soon'))).toEqual({
    ok: false,
    error: 'Local context adjustments must be spaced apart',
  });
  for (let index = 1; index < 6; index += 1) {
    vi.setSystemTime(now + index * 10 * minute);
    expect((await adjustPersistentMindLocalContext(args, caller(`request-${index}`))).ok).toBe(true);
  }
  vi.resetModules();
  const { adjustPersistentMindLocalContext: adjustAfterReload } = await import('./persistentMindLocalContext.js');
  vi.setSystemTime(now + day - 1);
  expect(await adjustAfterReload(args, caller('over-quota'))).toEqual({
    ok: false,
    error: 'Local context adjustments already used for the rolling 24 hours',
  });
  const { history } = JSON.parse(await readFile(historyPath, 'utf8'));
  expect(history.map(({ requestId }) => requestId)).toEqual(
    Array.from({ length: 6 }, (_, index) => `request-${index}`),
  );
  expect(updateProvider).toHaveBeenCalledTimes(6);
  expect(ensureContextWindow).toHaveBeenCalledTimes(6);
  vi.setSystemTime(now + day);
  expect((await adjustAfterReload(args, caller('next-day'))).ok).toBe(true);
});

it('retains the latest 40 entries, including the newly recorded adjustment', async () => {
  const history = Array.from({ length: 42 }, (_, index) => ({
    requestId: `old-${index}`,
    at: new Date(now - 2 * day + index * minute).toISOString(),
    providerId: profile.providerId,
    ...args,
  }));
  await writeFile(historyPath, JSON.stringify({ schemaVersion: 1, history }));
  expect((await adjustPersistentMindLocalContext(args, caller())).ok).toBe(true);
  const persisted = JSON.parse(await readFile(historyPath, 'utf8'));
  expect(persisted.schemaVersion).toBe(1);
  expect(persisted.history).toEqual([
    ...history.slice(3),
    expect.objectContaining({ ...caller(), ...args }),
  ]);
});
