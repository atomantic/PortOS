vi.mock('./fleetLlmStartup.js', () => ({
  installFleetHostLoginTask: async () => ({ success: true }),
  isFleetHostLoginTaskInstalled: async () => true,
  removeFleetHostLoginTask: async () => { state.loginTaskRemoved = true; return { success: true }; },
}));
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ envFile: null, providers: [], writes: [], chmods: [], enabled: '', loginTaskRemoved: false, specs: { platform: 'win32', cuda: { gpus: [{ name: 'NVIDIA RTX 3090', vramGb: 24 }] } }, servedModels: ['qwen3.8-27b'], peers: [], peerResponses: new Map() }));
// The usage ledger has its own suite and its own disk; here it would only pull
// `readJSONFile` into the narrow `fileUtils` double this file already declares.
vi.mock('./fleetLlmUsage.js', () => ({
  getFleetHostUsageLedger: async () => ({ beginRequest: () => ({}), endRequest: () => {} }),
  getFleetHostUsageReport: async () => ({ clients: [], recent: [], totals: {} }),
  scheduleFleetHostUsagePersist: () => {},
  flushFleetHostUsage: async () => {},
}));
vi.mock('./instances.js', () => ({ getPeers: async () => state.peers }));
vi.mock('../lib/peer/peerHttpClient.js', () => ({
  peerFetch: async (url, opts, peer) => {
    const handler = state.peerResponses.get(url);
    if (handler) return handler(url, opts, peer);
    return { ok: false, status: 404, json: async () => ({}) };
  },
}));
vi.mock('../lib/peer/peerUrl.js', () => ({
  peerBaseUrl: (peer) => peer.host ? `https://${peer.host}:${peer.port || 5555}` : `http://${peer.address}:${peer.port || 5555}`,
}));
vi.mock('../lib/systemCapabilities.js', () => ({ detectSystemCapabilities: async () => state.specs }));
vi.mock('../lib/cudaCapability.js', () => ({ getCudaUtilization: async () => ({ gpus: [{ memoryUsedMib: 1000 }] }) }));
vi.mock('../lib/tailscale.js', () => ({ getTailscaleStatus: async () => ({ running: true, dnsName: 'host-XXXX.example.ts.net' }) }));
vi.mock('../lib/fileUtils.js', () => ({ PATHS: { root: '/example' }, atomicWrite: async (path, value) => state.writes.push({ path, value }), tryReadFile: async () => state.enabled }));
vi.mock('node:fs/promises', () => ({
  readFile: async () => { if (state.readError) throw state.readError; return state.envFile ?? 'VLLM_API_KEY=example-api-key-with-32-characters\nSPEC=ngram\n'; },
  chmod: async (path, mode) => { state.chmods.push({ path, mode }); },
}));
vi.mock('../lib/portosEnv.js', async (original) => {
  const env = await original();
  return { ...env, upsertPortosEnvLine: async (key, value) => { state.enabled = env.upsertEnvLine(state.enabled, key, value); } };
});
vi.mock('../lib/commandExists.js', () => ({ commandOutput: async (_cmd, args) => args.includes('config') ? JSON.stringify({ services: { single: { image: 'example-runtime' } } }) : args.includes('inspect') ? 'sha256:' + 'a'.repeat(64) : '1.0' }));
vi.mock('./dockerEngine.js', () => ({
  resolveDockerCli: async () => ({ bin: 'docker' }),
  probeDocker: async () => ({ running: true }),
}));
const buildProject = vi.hoisted(() => ({ inspectVllmQwenProject: vi.fn(async () => ({ dir: '/example', composeFile: '/example/compose.yaml', hasWeights: true })) }));
vi.mock('../lib/vllmQwenProject.js', () => ({ ...buildProject, resolveVllmProjectDir: () => '/example' }));
vi.mock('../lib/openAiModelsProbe.js', () => ({ probeOpenAiModels: async () => ({ reachable: true, models: state.servedModels }) }));
vi.mock('../lib/streamingSpawn.js', () => ({ runStreamingCommand: vi.fn(async () => ({ success: true })) }));
vi.mock('./fleetLlmDocker.js', async (original) => ({
  ...await original(),
  ensureFleetDockerIntegration: vi.fn(async () => {}),
}));
vi.mock('./vllmQwenManager.js', () => ({ ensureVllmProjectDir: async () => null, VLLM_PROVISION_RETIRED: 'legacy HyperQwen provisioning retired' }));
vi.mock('./provider/providers.js', () => ({ getAllProviders: async () => ({ providers: state.providers }), createProvider: async (record) => state.providers.push(record), updateProvider: async (id, patch) => Object.assign(state.providers.find(p => p.id === id), patch) }));
vi.mock('./fleetLlmGateway.js', () => ({ createFleetLlmGateway: vi.fn(() => ({ server: { once(_evt, fail) { this.fail = fail; }, on() {}, listen(_port, _host, done) { if (state.listenError) this.fail(state.listenError); else done(); } }, status: () => ({ active: 0, queued: 0 }), close: async () => {} })) }));
import { configureFleetLlmHost, describeFleetHostError, disableFleetLlmHost, revealFleetLlmKey, startFleetLlmHost, getFleetLlmHostStatus, getFleetPeerHosts, revealFleetPeerHostKey, stopFleetLlmHost } from './fleetLlmHost.js';
import { runStreamingCommand } from '../lib/streamingSpawn.js';
import { ensureFleetDockerIntegration } from './fleetLlmDocker.js';
beforeEach(async () => { await stopFleetLlmHost(); state.writes = []; state.chmods = []; state.enabled = ''; state.loginTaskRemoved = false; state.providers = []; state.servedModels = ['qwen3.8-27b']; state.peers = []; state.peerResponses.clear(); vi.clearAllMocks(); });
describe('dedicated host setup workflow', () => {
  it('refuses to provision an unprepared fleet runtime', async () => {
    buildProject.inspectVllmQwenProject.mockResolvedValueOnce({ dir: '/example', hasWeights: false });
    await expect(configureFleetLlmHost()).rejects.toThrow('legacy HyperQwen provisioning retired');
    expect(runStreamingCommand).not.toHaveBeenCalled();
    expect(state.writes).toEqual([]);
  });

  it('pins the prepared image, keeps the runtime private and routes only local providers through the queue', async () => {
    state.providers = [
      { id: 'local', vllmBacked: true, endpoint: 'http://127.0.0.1:18020/v1' },
      { id: 'remote', vllmBacked: true, endpoint: 'http://host-XXXX.example.ts.net:18020/v1', apiKey: 'remote-secret' },
      { id: 'lmstudio', enabled: true, endpoint: 'http://127.0.0.1:1234/v1' },
    ];
    await expect(configureFleetLlmHost()).resolves.toEqual({ success: true });
    expect(ensureFleetDockerIntegration).toHaveBeenCalledBefore(buildProject.inspectVllmQwenProject);
    expect(state.writes.find(w => w.path.endsWith('.yaml')).value).toContain('127.0.0.1:18020:18020');
    expect(state.writes.find(w => w.path.endsWith('.yaml')).value).toContain('image: sha256:');
    expect(state.writes.find(w => w.path.endsWith('.env')).value).toContain('SPEC=ngram');
    expect(runStreamingCommand.mock.calls.at(-1)[1]).toContain('/example/compose.override.yaml');
    expect(state.chmods).toContainEqual({ path: join('/example', '.env'), mode: 0o600 });
    expect(runStreamingCommand.mock.calls.at(-1)[1]).toEqual(expect.arrayContaining(['--no-build', '--pull', 'never']));
    expect(state.providers[0].endpoint).toBe('http://127.0.0.1:18022/v1');
    expect(state.providers[1]).toMatchObject({ endpoint: 'http://host-XXXX.example.ts.net:18020/v1', apiKey: 'remote-secret' });
    expect(state.providers[2].enabled).toBe(false);
    expect(state.providers.at(-1)).toMatchObject({ type: 'api', enabled: true, defaultModel: 'qwen3.8-27b' });
    const status = await getFleetLlmHostStatus();
    expect(status.serving).toBe(true);
    expect(JSON.stringify(status)).not.toContain('example-api-key');
  });
  it('advertises and records the checkpoint the runtime actually serves, not the recipe default', async () => {
    state.servedModels = ['example-org/other-model'];
    await configureFleetLlmHost();
    expect(state.providers.at(-1)).toMatchObject({ defaultModel: 'example-org/other-model', models: ['example-org/other-model'] });
    const status = await getFleetLlmHostStatus();
    expect(status).toMatchObject({ serving: true, model: 'example-org/other-model' });
    expect(status.checks.find((check) => check.id === 'runtime')).toMatchObject({ ok: true, detail: 'example-org/other-model' });
  });
  it('skips malformed OpenCode config while still creating the host provider', async () => {
    state.providers = [{ id: 'broken', vllmBacked: true, endpoint: 'http://127.0.0.1:8000/v1', envVars: { OPENCODE_CONFIG_CONTENT: '{not json' } }];
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(configureFleetLlmHost()).resolves.toEqual({ success: true });
    expect(warning).toHaveBeenCalledWith('⚠️ Skipping malformed OpenCode config for provider broken');
    expect(state.providers.at(-1)).toMatchObject({ type: 'api', enabled: true });
  });
  it('is not serving while the runtime answers with no model loaded', async () => {
    await configureFleetLlmHost();
    state.servedModels = [];
    const status = await getFleetLlmHostStatus();
    expect(status).toMatchObject({ serving: false, model: 'qwen3.8-27b' });
    expect(status.checks.find((check) => check.id === 'runtime').ok).toBe(false);
  });
  it('cancels before starting a persistent runtime or enabling the gateway', async () => {
    await expect(configureFleetLlmHost({ isCancelled: () => true })).rejects.toThrow('cancelled');
    expect(runStreamingCommand).not.toHaveBeenCalled();
    expect(state.enabled).toBe('');
  });
});

describe('stopping the dedicated host', () => {
  it('clears every thing that would start it again, and removes rather than merely stops the container', async () => {
    await configureFleetLlmHost();
    expect(state.enabled).toBe('PORTOS_FLEET_LLM_ENABLED=1\n');
    expect((await getFleetLlmHostStatus()).stoppable).toBe(true);
    vi.clearAllMocks();

    await expect(disableFleetLlmHost()).resolves.toEqual({ success: true, containerStopped: true });
    // The marker, the login task and the container are three independent ways
    // the host comes back; leaving any one of them is what made it feel
    // impossible to stop.
    expect(state.enabled).toBe('PORTOS_FLEET_LLM_ENABLED=0\n');
    expect(state.loginTaskRemoved).toBe(true);
    // `rm -s -f`, not `stop`: the container carries `restart: unless-stopped`,
    // so a stopped one returns the next time the Docker engine starts.
    expect(runStreamingCommand.mock.calls.at(-1)[1]).toEqual(expect.arrayContaining(['/example/compose.override.yaml', 'rm', '-s', '-f', 'single']));
    const status = await getFleetLlmHostStatus();
    expect(status.enabled).toBe(false);
    expect(status.listening).toBe(false);
  });

  // Exercises Stop followed by the boot startup path with the real env-line
  // transform, keeping all host processes and I/O behind synthetic adapters.
  it('stays disabled on startup after stopping a spaced enabled marker', async () => {
    state.enabled = '# operator setting\n  PORTOS_FLEET_LLM_ENABLED = "1"\nPORTOS_FLEET_LLM_ENABLED=1\n';
    await startFleetLlmHost();
    expect((await getFleetLlmHostStatus()).listening).toBe(true);

    await disableFleetLlmHost();
    await startFleetLlmHost();

    expect(state.enabled).toBe('# operator setting\nPORTOS_FLEET_LLM_ENABLED=0\n');
    expect(await getFleetLlmHostStatus()).toMatchObject({ enabled: false, listening: false });
  });

  it('still disables the host when docker refuses, and says which half did not happen', async () => {
    await configureFleetLlmHost();
    runStreamingCommand.mockResolvedValueOnce({ success: false, error: 'the Docker daemon is not answering' });
    const result = await disableFleetLlmHost();
    expect(result).toMatchObject({ success: true, containerStopped: false });
    expect(result.error).toContain('could not be stopped');
    expect(state.enabled).toBe('PORTOS_FLEET_LLM_ENABLED=0\n');
  });
});

describe('fleet peer host discovery', () => {
  it('returns empty hosts list when no peers exist or no peers are serving', async () => {
    state.peers = [];
    const result = await getFleetPeerHosts();
    expect(result).toEqual({ hosts: [] });

    state.peers = [
      { id: 'offline-peer', name: 'Offline', host: 'offline.ts.net', status: 'offline', enabled: true },
      { id: 'disabled-peer', name: 'Disabled', host: 'disabled.ts.net', status: 'online', enabled: false },
    ];
    const res2 = await getFleetPeerHosts();
    expect(res2).toEqual({ hosts: [] });
  });

  it('discovers online peers running a federated host', async () => {
    state.peers = [
      { id: 'peer-1', name: 'Workstation GPU', host: 'gpu.ts.net', status: 'online', enabled: true },
      { id: 'peer-2', name: 'Laptop', address: '192.168.1.50', status: 'online', enabled: true },
    ];
    state.peerResponses.set('https://gpu.ts.net:5555/api/providers/fleet-host', async () => ({
      ok: true,
      json: async () => ({
        serving: true,
        enabled: true,
        endpoint: 'http://gpu.ts.net:18022/v1',
        model: 'qwen3.8-27b',
        hasApiKey: true,
        queue: { active: 0, queued: 0 },
      }),
    }));
    state.peerResponses.set('http://192.168.1.50:5555/api/providers/fleet-host', async () => ({
      ok: true,
      json: async () => ({ serving: false, enabled: false }),
    }));

    const result = await getFleetPeerHosts();
    expect(result.hosts).toHaveLength(1);
    expect(result.hosts[0]).toMatchObject({
      peerId: 'peer-1',
      peerName: 'Workstation GPU',
      peerHost: 'gpu.ts.net',
      endpoint: 'http://gpu.ts.net:18022/v1',
      model: 'qwen3.8-27b',
      serving: true,
      hasApiKey: true,
    });
  });

  it('reveals API key from peer on request and handles missing peer', async () => {
    state.peers = [
      { id: 'peer-1', name: 'Workstation GPU', host: 'gpu.ts.net', status: 'online', enabled: true },
    ];
    state.peerResponses.set('https://gpu.ts.net:5555/api/providers/fleet-host/key', async () => ({
      ok: true,
      json: async () => ({ apiKey: 'secret-token-from-peer-1234567890' }),
    }));

    await expect(revealFleetPeerHostKey('unknown-peer')).rejects.toMatchObject({ status: 404, code: 'PEER_NOT_FOUND' });
    const keyRes = await revealFleetPeerHostKey('peer-1');
    expect(keyRes).toEqual({ apiKey: 'secret-token-from-peer-1234567890' });
  });

  it('maps a refusing or unreachable peer host to 502 PEER_HOST_KEY_UNAVAILABLE', async () => {
    state.peers = [
      { id: 'peer-1', name: 'Workstation GPU', host: 'gpu.ts.net', status: 'online', enabled: true },
    ];
    state.peerResponses.set('https://gpu.ts.net:5555/api/providers/fleet-host/key', async () => ({ ok: false, status: 403 }));
    await expect(revealFleetPeerHostKey('peer-1')).rejects.toMatchObject({ status: 502, code: 'PEER_HOST_KEY_UNAVAILABLE' });
  });
});


describe('fleet host key reveal', () => {
  afterEach(() => {
    state.readError = null;
    state.envFile = null;
  });

  it('returns the prepared key when the runtime env has one', async () => {
    await expect(revealFleetLlmKey()).resolves.toBe('example-api-key-with-32-characters');
  });

  it('maps a missing runtime .env to 404 FLEET_HOST_KEY_NOT_CONFIGURED', async () => {
    state.readError = Object.assign(new Error('ENOENT: no such file or directory, open \'/example/.env\''), { code: 'ENOENT' });
    const err = await revealFleetLlmKey().catch((e) => e);
    expect(err).toMatchObject({ status: 404, code: 'FLEET_HOST_KEY_NOT_CONFIGURED' });
  });

  it.each([
    ['missing', 'SPEC=ngram\n'],
    ['short', 'VLLM_API_KEY=too-short\n'],
  ])('maps a %s VLLM_API_KEY to 404 FLEET_HOST_KEY_NOT_CONFIGURED without leaking the env', async (_name, envFile) => {
    state.envFile = envFile;
    const err = await revealFleetLlmKey().catch((e) => e);
    expect(err).toMatchObject({ status: 404, code: 'FLEET_HOST_KEY_NOT_CONFIGURED' });
    expect(JSON.stringify(err)).not.toContain('too-short');
  });

  it('keeps unexpected read failures as their original error', async () => {
    state.readError = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    await expect(revealFleetLlmKey()).rejects.toMatchObject({ code: 'EACCES' });
  });
});

describe('dedicated host startup failures', () => {
  beforeEach(() => {
    state.enabled = 'PORTOS_FLEET_LLM_ENABLED=1';
  });
  afterEach(() => {
    state.readError = null;
    state.listenError = null;
    vi.restoreAllMocks();
  });

  it('rejects with a port-conflict cause the boot log can name', async () => {
    state.listenError = Object.assign(new Error('listen EADDRINUSE: address already in use 0.0.0.0:1'), { code: 'EADDRINUSE', syscall: 'listen', port: 1 });
    const err = await startFleetLlmHost().catch((e) => e);
    expect(describeFleetHostError(err)).toBe('EADDRINUSE listen 1');
  });

  it('describes a rejected env read without echoing the API key', async () => {
    state.readError = new Error('permission denied\nVLLM_API_KEY=example-api-key-with-32-characters');
    const err = await startFleetLlmHost().catch((e) => e);
    expect(describeFleetHostError(err)).toBe('permission denied');
  });
  it('shares concurrent startup so the gateway binds only once', async () => {
    let binds = 0;
    const { createFleetLlmGateway } = await import('./fleetLlmGateway.js');
    vi.mocked(createFleetLlmGateway).mockImplementation(() => ({ server: {
      once(_event, fail) { this.fail = fail; },
      on() {},
      listen(_port, _host, done) { binds += 1; setTimeout(done, 10); },
    }, status: () => ({ active: 0, queued: 0 }), close: async () => {} }));
    await Promise.all([startFleetLlmHost(), startFleetLlmHost()]);
    expect(binds).toBe(1);
  });
});
