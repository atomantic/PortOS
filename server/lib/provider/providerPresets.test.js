/**
 * The preset contract (#7565): what a DERIVED preset keeps as its own, what it
 * takes from its service on every save, which direct edits are refused, and
 * the boot-time backfill's one rule — a legacy record is stamped only when
 * re-deriving it is a fixpoint.
 *
 * The 55 shipped samples are the fixture for the backfill because they are
 * the file every install starts from; everything else is synthetic. Nothing
 * here is read out of a running install.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { harnessById } from './providerHarnesses.js';
import { importGraphFromProviders, isDerivedPreset } from './providerGraphRecords.js';
import { instanceForConnection, planServiceColumnBackfill, takenServiceSlugs } from './providerServiceInstances.js';
import { resolveServiceInstance } from '../serviceDefinitions.js';
import {
  bootstrapInputFor,
  derivedPresetDrift,
  derivedPresetPatch,
  materializeDerivedPreset,
  matchBootstrapApp,
  planPresetBackfill,
  presetDerivable,
  refusedDerivedEdits,
} from './providerPresets.js';

const SAMPLES = JSON.parse(readFileSync(
  resolve(import.meta.dirname, '../aiToolkit/defaults/providers.sample.json'), 'utf8',
)).providers;

const OLLAMA = resolveServiceInstance({
  definitionId: 'ollama', slug: 'ollama', plan: 'local',
  transports: { anthropic: { baseUrl: 'http://127.0.0.1:11434' }, openai: { baseUrl: 'http://127.0.0.1:11434/v1' } },
  credentials: { apiKey: 'ollama' },
});
const KNOWN = { state: 'known', models: ['example-llama', 'example-qwen'] };

/** A Claude-on-Ollama derived preset with per-preset choices and a route-owned env var beside the service's. */
const claudePreset = (extra = {}) => ({
  id: 'claude-local', name: 'Claude · local', type: 'cli', method: 'cli', harnessId: 'claude', serviceId: 'ollama',
  command: 'claude', args: ['--print'], timeout: 42000, effort: 'high', defaultModel: 'example-qwen', someFutureField: { keep: true },
  envVars: { ANTHROPIC_SMALL_FAST_MODEL: 'example-llama', ANTHROPIC_BASE_URL: 'http://old.example.test', ANTHROPIC_AUTH_TOKEN: 'stale' },
  secretEnvVars: ['ANTHROPIC_AUTH_TOKEN'], models: ['stale-model'], ...extra,
});

describe('materializeDerivedPreset', () => {
  it('rewrites what the service owns and keeps every per-preset field, unknown ones included', () => {
    const { record, error, ownedEnvNames } = materializeDerivedPreset({ record: claudePreset(), harness: harnessById('claude'), instance: OLLAMA, catalog: KNOWN });
    expect(error).toBeNull();
    expect(record).toMatchObject({
      id: 'claude-local', name: 'Claude · local', type: 'cli', command: 'claude', ollamaBacked: true,
      timeout: 42000, effort: 'high', defaultModel: 'example-qwen', someFutureField: { keep: true },
      envVars: { ANTHROPIC_SMALL_FAST_MODEL: 'example-llama', ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434', ANTHROPIC_AUTH_TOKEN: 'ollama' },
      secretEnvVars: ['ANTHROPIC_AUTH_TOKEN'], models: ['example-llama', 'example-qwen'],
    });
    expect(record).not.toHaveProperty('servicePlan');
    expect([...ownedEnvNames].sort()).toEqual(['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL']);
  });

  it('narrows the catalog in the narrowing\'s own order, and falls back to the record\'s models while the service has listed none', () => {
    const narrowed = materializeDerivedPreset({ record: claudePreset({ catalogNarrowing: ['example-qwen', 'retired'] }), harness: harnessById('claude'), instance: OLLAMA, catalog: KNOWN });
    expect(narrowed.record.models).toEqual(['example-qwen']);
    const unlisted = materializeDerivedPreset({ record: claudePreset(), harness: harnessById('claude'), instance: OLLAMA, catalog: { state: 'unknown', models: [] } });
    expect(unlisted.record.models).toEqual(['stale-model']);
  });

  it('keeps the binding\'s argv suffix present whatever the user typed before it', () => {
    const nim = resolveServiceInstance({ definitionId: 'nvidia-nim', slug: 'nim', plan: 'free', credentials: { apiKey: 'k' } });
    const record = { id: 'pi-nim', name: 'Pi', type: 'tui', method: 'tui', harnessId: 'pi', serviceId: 'nim', args: ['--approve', '--verbose'] };
    expect(materializeDerivedPreset({ record, harness: harnessById('pi'), instance: nim }).record.args).toEqual(['--approve', '--verbose', '--provider', 'nvidia']);
  });

  it('keeps the record\'s own OpenCode inline config when it already reaches the service', () => {
    const shipped = SAMPLES['opencode-ollama'];
    const record = { ...shipped, harnessId: 'opencode', method: 'cli', serviceId: 'ollama' };
    const local = resolveServiceInstance({ definitionId: 'ollama', slug: 'ollama', transports: { openai: { baseUrl: JSON.parse(shipped.envVars.OPENCODE_CONFIG_CONTENT).provider.ollama.options.baseURL } } });
    const { record: derived } = materializeDerivedPreset({ record, harness: harnessById('opencode'), instance: local });
    expect(derived.envVars.OPENCODE_CONFIG_CONTENT).toBe(shipped.envVars.OPENCODE_CONFIG_CONTENT);
    const moved = resolveServiceInstance({ definitionId: 'ollama', slug: 'ollama', transports: { openai: { baseUrl: 'http://127.0.0.1:9999/v1' } } });
    const rewritten = materializeDerivedPreset({ record, harness: harnessById('opencode'), instance: moved }).record;
    expect(JSON.parse(rewritten.envVars.OPENCODE_CONFIG_CONTENT).provider.ollama.options.baseURL).toBe('http://127.0.0.1:9999/v1');
  });

  it('writes the bootstrap app as the inline object the spawner reads, and drops a stale inline one', () => {
    const app = { label: 'Corp', command: 'corp-auth', args: ['run'], argsSeparator: '--', envCommand: ['corp-auth', 'env'], harnessNames: { claude: 'claude-code' } };
    const anthropic = resolveServiceInstance({ definitionId: 'anthropic', slug: 'anthropic', credentialVia: 'bootstrap' });
    const record = claudePreset({ serviceId: 'anthropic', credentialBootstrapId: 'corp-auth', credentialBootstrap: { setupCommand: 'brew install corp', command: 'old' } });
    const { record: derived } = materializeDerivedPreset({ record, harness: harnessById('claude'), instance: anthropic, bootstrap: bootstrapInputFor('corp-auth', app) });
    expect(derived.credentialBootstrap).toEqual({ setupCommand: 'brew install corp', command: 'corp-auth', args: ['run'], harnessId: 'claude-code', argsSeparator: '--', envCommand: ['corp-auth', 'env'] });
    const without = materializeDerivedPreset({ record: { ...record, credentialBootstrapId: undefined }, harness: harnessById('claude'), instance: { ...anthropic, credentialVia: 'stored', credentials: { apiKey: 'k' } } }).record;
    expect(without).not.toHaveProperty('credentialBootstrap');
    expect(without).not.toHaveProperty('credentialBootstrapId');
  });

  it('carries the service\'s refusal as a typed error rather than a half record', () => {
    const { record, error } = materializeDerivedPreset({ record: claudePreset(), harness: harnessById('claude'), instance: resolveServiceInstance({ definitionId: 'nvidia-nim', slug: 'nim' }) });
    expect(record).toBeNull();
    expect(error).toMatchObject({ code: 'HARNESS_SERVICE_INCOMPATIBLE', status: 400 });
  });
});

describe('refusedDerivedEdits', () => {
  const { record: derived, ownedEnvNames } = materializeDerivedPreset({ record: claudePreset(), harness: harnessById('claude'), instance: OLLAMA, catalog: KNOWN });

  it('names a connection-owned value the client moved, and nothing it merely echoed back', () => {
    expect(refusedDerivedEdits({ ...derived }, derived, ownedEnvNames)).toEqual([]);
    expect(refusedDerivedEdits({ command: '/opt/bin/claude', apiKey: 'typed', envVars: { ...derived.envVars, ANTHROPIC_BASE_URL: 'http://elsewhere.test' } }, derived, ownedEnvNames))
      .toEqual(['command', 'apiKey', 'envVars.ANTHROPIC_BASE_URL']);
  });

  it('allows stale service-owned values that match the saved preset, but still rejects edits', () => {
    const previous = {
      ...derived,
      command: '/old/bin/claude',
      apiKey: 'old-test-key',
      envVars: { ...derived.envVars, ANTHROPIC_BASE_URL: 'https://old.example/v1' },
    };
    const updates = {
      command: previous.command,
      apiKey: previous.apiKey,
      envVars: previous.envVars,
    };

    expect(refusedDerivedEdits(updates, derived, ownedEnvNames, previous)).toEqual([]);
    expect(refusedDerivedEdits({ ...updates, command: '/custom/bin/claude' }, derived, ownedEnvNames, previous))
      .toEqual(['command']);
    expect(refusedDerivedEdits({
      ...updates,
      envVars: { ...updates.envVars, ANTHROPIC_BASE_URL: 'https://elsewhere.example/v1' },
    }, derived, ownedEnvNames, previous)).toEqual(['envVars.ANTHROPIC_BASE_URL']);
  });

  it('lets the preset\'s own env vars, argv, pins and effort through', () => {
    expect(refusedDerivedEdits({ args: ['--print', '--verbose'], effort: 'low', envVars: { ...derived.envVars, ANTHROPIC_SMALL_FAST_MODEL: 'other' } }, derived, ownedEnvNames)).toEqual([]);
  });
});

describe('derivedPresetPatch', () => {
  it('is only what changed, with a dropped key written as undefined', () => {
    const before = claudePreset({ credentialBootstrap: { command: 'gone' } });
    const { record: derived } = materializeDerivedPreset({ record: before, harness: harnessById('claude'), instance: OLLAMA, catalog: KNOWN });
    const patch = derivedPresetPatch(before, derived);
    expect(patch).toMatchObject({ envVars: derived.envVars, models: derived.models, ollamaBacked: true });
    for (const kept of ['name', 'effort', 'timeout', 'someFutureField', 'harnessId']) expect(patch).not.toHaveProperty(kept);
    expect(patch.credentialBootstrap).toBeUndefined();
    expect(Object.hasOwn(patch, 'credentialBootstrap')).toBe(true);
  });
});

describe('matchBootstrapApp', () => {
  const apps = { 'corp-auth': { label: 'Corp', command: 'corp-auth', args: ['run'], argsSeparator: '--', harnessNames: { claude: 'claude-code' } } };
  it('matches on what the spawn runs, harness name included, and never on the advisory setup command', () => {
    expect(matchBootstrapApp({ command: 'corp-auth', args: ['run'], argsSeparator: '--', harnessId: 'claude-code', setupCommand: 'anything' }, harnessById('claude'), apps)?.slug).toBe('corp-auth');
    expect(matchBootstrapApp({ command: 'corp-auth', args: ['run'], argsSeparator: '--' }, harnessById('claude'), apps)).toBeNull();
    // No name configured for Codex means the wrapper calls it by its binary — so a bare inline matches, a renamed one does not.
    expect(matchBootstrapApp({ command: 'corp-auth', args: ['run'], argsSeparator: '--' }, harnessById('codex'), apps)?.slug).toBe('corp-auth');
    expect(matchBootstrapApp({ command: 'corp-auth', args: ['run'], argsSeparator: '--', harnessId: 'codex-cli' }, harnessById('codex'), apps)).toBeNull();
  });
});

describe('presetDerivable', () => {
  it('offers conversion only for a legacy record on a known harness, its own binary, with a clean profile', () => {
    expect(presetDerivable(SAMPLES['claude-ollama'])).toBe(true);
    expect(presetDerivable({ ...SAMPLES['claude-ollama'], harnessId: 'claude', method: 'cli', serviceId: 'ollama' })).toBe(false);
    expect(presetDerivable({ ...SAMPLES['claude-ollama'], command: '/opt/bin/claude' })).toBe(false);
    expect(presetDerivable({ ...SAMPLES['claude-ollama'], envVars: { ...SAMPLES['claude-ollama'].envVars, ANTHROPIC_BASE_URL: '$DAEMON' } })).toBe(false);
    expect(presetDerivable(SAMPLES['kilo-cli'])).toBe(false);
  });
});

describe('planPresetBackfill and execution selections', () => {
  it('neither patches nor reports a selection record as skipped-legacy', () => {
    const providers = [structuredClone(SAMPLES['claude-ollama'])];
    let n = 0;
    const graph = importGraphFromProviders({ providers }, () => `sel-${(n += 1)}`);
    for (const row of planServiceColumnBackfill(graph, takenServiceSlugs(graph.connections))) {
      Object.assign(graph.connections.find((connection) => connection.id === row.id), row);
    }
    const selection = { ...structuredClone(SAMPLES['claude-ollama']), id: 'selection-example', executionSourceProviderId: 'claude-ollama' };
    const { patches, skipped } = planPresetBackfill({ graph, providers: [...providers, selection], bootstraps: {}, env: {} });
    expect(patches['selection-example']).toBeUndefined();
    expect(skipped.some((entry) => entry.id === 'selection-example')).toBe(false);
    expect(patches['claude-ollama']).toBeDefined();
  });
});

describe('planPresetBackfill over the shipped samples', () => {
  const providers = Object.values(SAMPLES).map((record) => structuredClone(record));
  let n = 0;
  const graph = importGraphFromProviders({ providers }, () => `id-${(n += 1)}`);
  for (const row of planServiceColumnBackfill(graph, takenServiceSlugs(graph.connections))) {
    Object.assign(graph.connections.find((connection) => connection.id === row.id), row);
  }
  const { patches, skipped } = planPresetBackfill({ graph, providers, bootstraps: {}, env: {} });

  it('stamps every routed record whose re-derivation is a fixpoint, with the structural keys only', () => {
    const structuralKeys = ['harnessId', 'method', 'serviceId', 'catalogNarrowing', 'credentialBootstrapId'];
    expect(Object.keys(patches).length).toBeGreaterThanOrEqual(35);
    for (const patch of Object.values(patches)) {
      expect(Object.keys(patch).every((key) => structuralKeys.includes(key))).toBe(true);
      expect(patch).toMatchObject({ harnessId: expect.any(String), method: expect.any(String), serviceId: expect.any(String) });
    }
    // The motivating example: a CLI/TUI pair on one daemon, and a direct API record.
    expect(patches['claude-ollama']).toEqual({ harnessId: 'claude', method: 'cli', serviceId: 'ollama' });
    expect(patches['claude-ollama-tui']).toEqual({ harnessId: 'claude', method: 'tui', serviceId: 'ollama' });
    expect(patches.slotstream).toMatchObject({ harnessId: 'direct', method: 'api' });
  });

  // #8159: the remaining shipped samples the boot backfill left legacy.
  it('stamps Claude-on-SGLang now that the graph import names its OpenAI endpoint too', () => {
    // Claude Code reads `ANTHROPIC_BASE_URL` (the server root); the graph
    // import used to keep only that transport, so the derived `endpoint` (read
    // from the connection's `openai` transport) came back null against the
    // record's own OpenAI-compatible `endpoint` field.
    expect(patches['claude-sglang']).toMatchObject({ harnessId: 'claude', method: 'cli' });
    expect(patches['claude-sglang-tui']).toMatchObject({ harnessId: 'claude', method: 'tui' });
    expect(patches['claude-sglang-tui'].serviceId).toBe(patches['claude-sglang'].serviceId);
  });

  it('stamps the direct-API local-runtime samples, whose shipped records carry no *Backed marker', () => {
    // `materializeRoute` used to write `ollamaBacked`/`lmstudioBacked`/
    // `mtplxBacked` even onto a direct `type: 'api'` record that never reads
    // it, so every re-derivation drifted on a marker the shipped file never had.
    expect(patches.ollama).toMatchObject({ harnessId: 'direct', method: 'api' });
    expect(patches.lmstudio).toMatchObject({ harnessId: 'direct', method: 'api' });
    expect(patches.mtplx).toMatchObject({ harnessId: 'direct', method: 'api' });
  });

  it('derives the keyless Zen CLI/TUI pair on the free plan, big-pickle included', () => {
    // OpenCode serves Zen's free tier signed out, so an unset OPENCODE_API_KEY
    // is not a refusal, and the free-plan filter keeps the bare stealth model.
    expect(patches['opencode-zen-cli']).toMatchObject({ harnessId: 'opencode', method: 'cli' });
    expect(patches['opencode-zen-tui'].serviceId).toBe(patches['opencode-zen-cli'].serviceId);
  });

  it('keeps the NIM OpenCode pair on one gateway instance', () => {
    expect(patches['opencode-nvidia-nim'].serviceId).toBe(patches['opencode-nvidia-nim-tui'].serviceId);
    expect(patches['opencode-nvidia-nim']).toMatchObject({ harnessId: 'opencode', method: 'cli' });
    expect(patches['opencode-nvidia-nim-tui']).toMatchObject({ harnessId: 'opencode', method: 'tui' });
    expect(patches['nvidia-nim']).toMatchObject({ harnessId: 'direct', method: 'api' });
  });

  it('leaves each unmappable or drifting record legacy with a reason, never a guess', () => {
    const reasons = Object.fromEntries(skipped.map(({ id, reason }) => [id, reason]));
    // Pi signs in itself; the vendor connection maps to no service definition.
    expect(reasons['pi-cli']).toBe('service-undefined');
    expect(reasons['pi-tui']).toBe('service-undefined');
    // Kilo/OpenChamber compose onto nothing — no harness bindings at all.
    expect(reasons['kilo-cli']).toBe('service-undefined');
    expect(reasons['kilo-tui']).toBe('service-undefined');
    expect(reasons['openchamber-cli']).toBe('service-undefined');
    // The legacy per-gateway marker is not what a service writes, and the
    // `orcarouter/`-namespaced models are not the catalog's own names — kept
    // on the legacy marker on purpose (scripts/generate-provider-samples.js).
    expect(reasons['opencode-orcarouter']).toMatch(/^drift:.*orcarouterBacked/);
    expect(reasons['opencode-orcarouter-tui']).toMatch(/^drift:.*orcarouterBacked/);
    for (const id of Object.keys(reasons)) expect(patches).not.toHaveProperty(id);
  });

  it.each([
    ['apiKey', 'sk-test-other-key'],
    ['endpoint', 'http://elsewhere.test/v1'],
  ])('leaves a record legacy when converting it would change its %s', (key, value) => {
    const edited = { ...SAMPLES['nvidia-nim'], [key]: value };
    const result = planPresetBackfill({ graph, providers: [edited], bootstraps: {}, env: {} });
    expect(result.skipped).toMatchObject([{ id: 'nvidia-nim', reason: `drift:${key}` }]);
    expect(result.patches).toEqual({});
  });

  it('is additive — a stamped file differs from the shipped one by added keys alone — and a second pass stamps nothing', () => {
    const stamped = providers.map((record) => ({ ...record, ...(patches[record.id] || {}) }));
    for (const record of stamped) {
      const original = SAMPLES[record.id];
      for (const key of Object.keys(original)) expect(record[key]).toEqual(original[key]);
      if (patches[record.id]) expect(isDerivedPreset(record)).toBe(true);
    }
    expect(planPresetBackfill({ graph, providers: stamped, bootstraps: {}, env: {} }).patches).toEqual({});
  });

  it('proves the fixpoint it stamped on: re-deriving a stamped record changes no connection-owned value', () => {
    for (const record of providers) {
      const patch = patches[record.id];
      if (!patch) continue;
      const connection = graph.connections.find((row) => row.slug === patch.serviceId);
      const instance = instanceForConnection(connection, {});
      const harness = harnessById(patch.harnessId);
      const { record: derived } = materializeDerivedPreset({ record: { ...record, ...patch }, harness, instance, catalog: connection.catalog });
      expect(derivedPresetDrift(record, derived, harness), record.id).toEqual([]);
    }
  });
});

describe('explicit trusted free custom service presets', () => {
  it('keeps a user pin but drops offered models when catalog is no longer current', () => {
    const instance = resolveServiceInstance({
      definitionId: 'openai-compatible', slug: 'preview', plan: 'free',
      transports: { openai: { baseUrl: 'https://preview.example/v1' } }, trustedEndpointOrigin: 'https://preview.example',
      credentials: { apiKey: 'example-key' },
    });
    const preset = { id: 'preview-api', type: 'api', harnessId: 'direct', method: 'api', serviceId: 'preview',
      defaultModel: 'stealth/preview', models: ['stealth/preview'] };
    for (const catalog of [{ state: 'failed', models: ['stealth/preview'] }, { state: 'known', models: [] }]) {
      const { record, error } = materializeDerivedPreset({ record: preset, harness: harnessById('direct'), instance, catalog });
      expect(error).toBeNull();
      expect(record).toMatchObject({ defaultModel: 'stealth/preview', models: [], noProviderFallback: true });
    }
  });
});
