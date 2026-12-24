import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, rm, readFile, writeFile, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { pinPlatform } from '../lib/testHelper.js'
import { EventEmitter } from 'node:events'

// startPersistentService / getServiceStatus shell out via promisify(execFile).
// Route every exec call through a per-test impl so the homebrew service flow can
// be scripted (brew --version, services start/stop/list). `spawn` is referenced
// at module import (startServer) but never invoked by these tests.
const execMock = { impl: () => {} }
vi.mock('../lib/childProcess.js', () => ({
  execFile: (cmd, args, opts, cb) => execMock.impl(cmd, args, opts, cb),
  spawn: vi.fn()
}))
// The brew/systemctl/ollama presence probes go through commandExists, which
// spawns its own bounded child; drive them from the same exec script.
vi.mock('../lib/commandExists.js', () => ({
  commandExists: (cmd, args = ['--version']) =>
    new Promise((resolve) => execMock.impl(cmd, args, {}, (err) => resolve(!err)))
}))

// The HF pull recovery attaches the user's HF token (so a gated repo Ollama could
// pull is recoverable too). Stub the resolver rather than reading real settings.
const hfTokenMock = { token: null }
vi.mock('./hfToken.js', () => ({ getHfToken: async () => hfTokenMock.token }))

// pullModel talks to Ollama over its native HTTP API via the global `fetch`
// (through fetchWithTimeout). We stub `fetch` so each test scripts the
// `/api/version` probe and a sequence of per-attempt `/api/pull` streams.

const encoder = new TextEncoder()

// Build a fake streaming Response from a list of NDJSON frame objects. If
// `rejectAt` is set, the reader throws on that read index (simulating a dropped
// connection mid-stream — undici surfaces this as `TypeError: terminated`).
function makeStreamResponse(frames, { rejectAt } = {}) {
  const lines = frames.map((f) => encoder.encode(`${JSON.stringify(f)}\n`))
  let i = 0
  return {
    ok: true,
    status: 200,
    body: {
      getReader() {
        return {
          read: async () => {
            if (rejectAt != null && i === rejectAt) { i++; throw new Error('terminated') }
            if (i >= lines.length) return { value: undefined, done: true }
            return { value: lines[i++], done: false }
          },
          releaseLock() {}
        }
      }
    }
  }
}

// A real fetch Response exposes both json() and text(); ollamaRequest now reads
// the body tolerantly via text() (readResponseJson), so the stub must provide it.
const versionResponse = () => {
  const body = { version: '0.24.0' }
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }
}

// Install a fetch stub that answers /api/version and dispenses one scripted
// /api/pull response per call from the given queue.
function stubFetch(pullResponses) {
  const queue = [...pullResponses]
  const pullUrls = []
  const fn = vi.fn(async (url) => {
    if (String(url).endsWith('/api/version')) return versionResponse()
    if (String(url).endsWith('/api/pull')) {
      pullUrls.push(url)
      const next = queue.shift()
      if (!next) throw new Error('pull called more times than scripted')
      // A queued Error simulates fetch itself rejecting (request-level failure,
      // e.g. undici `TypeError: fetch failed` with the real reason in .cause).
      if (next instanceof Error) throw next
      return next
    }
    throw new Error(`unexpected fetch: ${url}`)
  })
  vi.stubGlobal('fetch', fn)
  return { fn, pullUrls }
}

// Fresh module per test → fresh availability cache so the version probe runs.
async function loadManager() {
  vi.resetModules()
  return import('./ollamaManager.js')
}

async function loadImporter() {
  vi.resetModules()
  return import('./ollamaSafetensorsImport.js')
}

const loadPullModel = () => loadManager().then((mod) => mod.pullModel)

describe('ollamaManager residency status', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('queries the requested provider endpoint without consulting the global daemon', async () => {
    const fetchMock = vi.fn(async (url) => {
      const body = { models: [{ name: 'example-model', size_vram: 200 }] }
      return { ok: true, status: 200, text: async () => JSON.stringify(body) }
    })
    vi.stubGlobal('fetch', fetchMock)
    const { getLoadedModelsAt } = await loadManager()

    await expect(getLoadedModelsAt('http://localhost:11500/v1')).resolves.toEqual({
      models: [{ id: 'example-model', name: 'example-model', size: null, sizeVram: 200, expiresAt: null }],
      error: null
    })
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:11500/api/ps',
      expect.any(Object)
    )
  })

  it('distinguishes a connection failure from an HTTP error', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(new Response(null, { status: 503 })))
    const { getLoadedModelsAt } = await loadManager()

    await expect(getLoadedModelsAt('http://localhost:11500/v1')).resolves.toMatchObject({ unreachable: true })
    await expect(getLoadedModelsAt('http://localhost:11500/v1')).resolves.toMatchObject({ unreachable: false })
  })

  it('keeps a failed /api/ps probe distinct from a trustworthy empty list', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (String(url).endsWith('/api/version')) return versionResponse()
      if (String(url).endsWith('/api/ps')) throw new Error('ps offline')
      throw new Error(`unexpected fetch: ${url}`)
    }))
    const { getLoadedModels, getLastLoadedModelsError } = await loadManager()

    await expect(getLoadedModels()).resolves.toEqual([])
    expect(getLastLoadedModelsError()).toMatch(/ps offline/i)
  })
})

describe('ollamaManager installed-model cache', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('refreshes the cached model inventory after a successful pull', async () => {
    let models = []
    let listRequests = 0
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (String(url).endsWith('/api/version')) return versionResponse()
      if (String(url).endsWith('/api/tags')) {
        listRequests++
        return Response.json({ models })
      }
      if (String(url).endsWith('/api/pull')) {
        models = [{ name: 'example-model:7b', details: { format: 'safetensors' } }]
        return makeStreamResponse([{ status: 'success' }])
      }
      throw new Error(`unexpected fetch: ${url}`)
    }))
    const { getInstalledModels, pullModel } = await loadManager()

    await expect(getInstalledModels()).resolves.toEqual([])
    await expect(getInstalledModels()).resolves.toEqual([])
    expect(listRequests).toBe(1)

    await expect(pullModel('example-model:7b')).resolves.toMatchObject({ success: true })
    await expect(getInstalledModels()).resolves.toMatchObject([{ id: 'example-model:7b', format: 'mlx' }])
    expect(listRequests).toBe(2)
  })
})

describe('ollamaManager.isOllamaProvider locality', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('rejects remote Ollama providers so no local daemon is launched for them', async () => {
    const { isOllamaProvider, ensureProviderReady } = await loadManager()
    for (const endpoint of ['http://peer-host.example.ts.net:11434/v1', 'http://192.0.2.10:11434/v1']) {
      const provider = { id: 'ollama-peer', name: 'Ollama (Peer)', type: 'api', endpoint }
      expect(isOllamaProvider(provider)).toBe(false)
      await expect(ensureProviderReady(provider)).resolves.toEqual({ success: true, skipped: true })
    }
  })

  it('accepts loopback API providers and endpoint-less ollamaBacked CLI providers', async () => {
    const { isOllamaProvider } = await loadManager()
    expect(isOllamaProvider({ id: 'ollama', type: 'api', endpoint: 'http://localhost:11434/v1' })).toBe(true)
    expect(isOllamaProvider({ id: 'x', name: 'Ollama local', type: 'api', endpoint: 'http://127.0.0.1:11434/v1' })).toBe(true)
    expect(isOllamaProvider({ id: 'claude-ollama', type: 'cli', ollamaBacked: true })).toBe(true)
  })

  it('rejects unrelated providers', async () => {
    const { isOllamaProvider } = await loadManager()
    expect(isOllamaProvider({ id: 'openai', type: 'api', endpoint: 'https://api.openai.com/v1' })).toBe(false)
    expect(isOllamaProvider(null)).toBe(false)
  })

  it('accepts a local provider on the configured custom Ollama port', async () => {
    vi.stubEnv('OLLAMA_URL', 'http://127.0.0.1:12345')
    const { isOllamaProvider } = await loadManager()
    expect(isOllamaProvider({ id: 'custom', type: 'api', endpoint: 'http://127.0.0.1:12345/v1' })).toBe(true)
  })
})

describe('ollamaManager startup failures', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('reports a missing CLI immediately instead of waiting for the startup probe timeout', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED') }))
    const { spawn } = await import('../lib/childProcess.js')
    spawn.mockReset().mockImplementation(() => ({
      pid: null,
      stderr: { on: () => {} },
      on: (event, handler) => {
        if (event === 'error') queueMicrotask(() => handler(Object.assign(new Error('spawn ollama ENOENT'), { code: 'ENOENT' })))
      },
      unref: () => {},
    }))
    const { startServer } = await loadManager()

    await expect(startServer()).resolves.toEqual({
      success: false,
      running: false,
      error: 'Ollama did not become reachable: Ollama CLI is not installed or is not on PortOS\'s PATH. Install Ollama from https://ollama.com/download, then restart PortOS.'
    })
  })
})

// Two racing `ollama serve` children left the loser's exit clearing the
// tracked pid, so the surviving daemon became unstoppable on Windows.
describe('ollamaManager concurrent starts', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('shares one spawn for the same env, and a different env reports the running daemon instead of a start', async () => {
    const state = { up: false }
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (!state.up) throw new Error('ECONNREFUSED')
      const body = { version: '0.32.13' }
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }
    }))
    const { spawn } = await import('../lib/childProcess.js')
    spawn.mockReset().mockImplementation(() => {
      state.up = true
      return { pid: 4242, stderr: { on: () => {} }, on: () => {}, unref: () => {} }
    })
    const { startServer } = await loadManager()

    const [a, b, other] = await Promise.all([
      startServer(),
      startServer({ env: {} }),
      startServer({ env: { OLLAMA_FLASH_ATTENTION: '1' } }),
    ])

    expect(spawn).toHaveBeenCalledTimes(1)
    expect(a).toEqual({ success: true, running: true, pid: 4242 })
    expect(b).toBe(a)
    expect(other).toEqual({ success: true, running: true, alreadyRunning: true })
  })
})

describe('ollamaManager model capability sentinel', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('returns unknown when a per-model capability probe fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('show offline') }))
    const { getModelCapabilities } = await loadManager()

    await expect(getModelCapabilities('example-model')).resolves.toBeNull()
  })

  it('cancels a pending capability probe at the caller deadline', async () => {
    const controller = new AbortController();
    let entered;
    const started = new Promise(resolve => { entered = resolve; });
    vi.stubGlobal('fetch', vi.fn((_url, options) => {
      entered();
      return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    }));
    const { getModelCapabilities } = await loadManager();
    const pending = getModelCapabilities('deadline-example', { signal: controller.signal, timeout: 42 });
    await started;
    controller.abort();
    await expect(pending).resolves.toBeNull();
  });

  it('keeps an answered empty capability set distinct from a failed probe', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ model_info: {} }),
    })))
    const { getModelCapabilities } = await loadManager()

    await expect(getModelCapabilities('example-model')).resolves.toEqual([])
  })
})

describe('ollamaManager.pullModel transient-error retry', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

  // Drive a pull to completion while advancing the backoff timers.
  async function runPull(pullModel, id) {
    const onProgress = vi.fn()
    const promise = pullModel(id, onProgress)
    await vi.runAllTimersAsync()
    return { result: await promise, onProgress }
  }

  it('retries a mid-stream {"error":"EOF"} frame and succeeds on a later attempt', async () => {
    const pullModel = await loadPullModel()
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { pullUrls } = stubFetch([
      makeStreamResponse([{ status: 'pulling manifest' }, { status: 'downloading', total: 100, completed: 40 }, { error: 'EOF' }]),
      makeStreamResponse([{ status: 'downloading', total: 100, completed: 100 }, { status: 'success' }])
    ])

    const { result } = await runPull(pullModel, 'smollm:135m')

    expect(result).toEqual({ success: true, modelId: 'smollm:135m' })
    expect(pullUrls).toHaveLength(2) // one retry
    // The bounded retry is the designed handling of a dropped download: stdout, not stderr.
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Ollama pull smollm:135m hit transient error'))
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('hit transient error'))
  })

  it('stops on cancel without retrying and removes only that pull\'s partial blobs', async () => {
    const { mkdtemp, mkdir, writeFile, access, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = await mkdtemp(join(tmpdir(), 'ollama-cancel-'))
    const hex = 'a'.repeat(64)
    const other = 'b'.repeat(64)
    await mkdir(join(dir, 'blobs'), { recursive: true })
    for (const name of [`sha256-${hex}-partial`, `sha256-${hex}-partial-0`, `sha256-${other}-partial`, `sha256-${'c'.repeat(64)}`]) {
      await writeFile(join(dir, 'blobs', name), 'x')
    }
    vi.stubEnv('OLLAMA_MODELS', dir)
    const pullModel = await loadPullModel()
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const controller = new AbortController()
    const { pullUrls } = stubFetch([
      makeStreamResponse([{ status: 'pulling', digest: `sha256:${hex}`, total: 100, completed: 10 }], { rejectAt: 1 }),
    ])
    const onProgress = vi.fn(() => controller.abort())

    const promise = pullModel('example-model:7b', onProgress, { signal: controller.signal })
    await vi.runAllTimersAsync()
    const result = await promise

    expect(result).toMatchObject({ success: false, canceled: true, code: 'INSTALL_CANCELED' })
    expect(pullUrls).toHaveLength(1)
    const exists = (name) => access(join(dir, 'blobs', name)).then(() => true, () => false)
    expect(await exists(`sha256-${hex}-partial`)).toBe(false)
    expect(await exists(`sha256-${hex}-partial-0`)).toBe(false)
    expect(await exists(`sha256-${other}-partial`)).toBe(true)
    expect(await exists(`sha256-${'c'.repeat(64)}`)).toBe(true)
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  })

  it('retries a dropped-connection read rejection (undici "terminated")', async () => {
    const pullModel = await loadPullModel()
    const { pullUrls } = stubFetch([
      makeStreamResponse([{ status: 'downloading', total: 100, completed: 10 }], { rejectAt: 1 }),
      makeStreamResponse([{ status: 'success' }])
    ])

    const { result } = await runPull(pullModel, 'qwen2.5:0.5b')

    expect(result.success).toBe(true)
    expect(pullUrls).toHaveLength(2)
  })

  it('retries a request-level "fetch failed" whose real reason lives in err.cause (ECONNRESET)', async () => {
    const pullModel = await loadPullModel()
    // undici surfaces a dropped connection as `TypeError: fetch failed` with the
    // actual ECONNRESET buried in `.cause` — the classifier must see the cause.
    const fetchFailed = new TypeError('fetch failed')
    fetchFailed.cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
    const { pullUrls } = stubFetch([
      fetchFailed,
      makeStreamResponse([{ status: 'success' }])
    ])

    const { result } = await runPull(pullModel, 'smollm:135m')

    expect(result.success).toBe(true)
    expect(pullUrls).toHaveLength(2) // classified transient via cause, retried
  })

  it('does NOT retry a non-transient error (bad model / missing manifest)', async () => {
    const pullModel = await loadPullModel()
    const { pullUrls } = stubFetch([
      makeStreamResponse([{ status: 'pulling manifest' }, { error: 'pull model manifest: file does not exist' }])
    ])

    const { result } = await runPull(pullModel, 'does-not-exist')

    expect(result.success).toBe(false)
    expect(result.error).toContain('file does not exist')
    expect(pullUrls).toHaveLength(1) // gave up immediately, no retry
  })

  it('gives up after the attempt ceiling and returns the last transient error', async () => {
    const pullModel = await loadPullModel()
    const { pullUrls } = stubFetch([
      makeStreamResponse([{ error: 'EOF' }]),
      makeStreamResponse([{ error: 'EOF' }]),
      makeStreamResponse([{ error: 'EOF' }])
    ])

    const { result } = await runPull(pullModel, 'smollm:135m')

    expect(result).toEqual({ success: false, error: 'EOF', modelId: 'smollm:135m' })
    expect(pullUrls).toHaveLength(3) // PULL_MAX_ATTEMPTS
  })

  it('signals a retry to onProgress so the UI banner does not stall during backoff', async () => {
    const pullModel = await loadPullModel()
    stubFetch([
      makeStreamResponse([{ error: 'EOF' }]),
      makeStreamResponse([{ status: 'success' }])
    ])

    const { onProgress } = await runPull(pullModel, 'smollm:135m')

    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ retrying: true }))
  })

  it('tags a 412 "newer version of Ollama" error with code OLLAMA_OUTDATED', async () => {
    const pullModel = await loadPullModel()
    const { pullUrls } = stubFetch([
      makeStreamResponse([{ error: 'pull model manifest: 412: The model you are attempting to pull requires a newer version of Ollama. Please download the latest version at: https://ollama.com/download' }])
    ])

    const { result } = await runPull(pullModel, 'qwen3:8b')

    expect(result.success).toBe(false)
    expect(result.code).toBe('OLLAMA_OUTDATED')
    expect(pullUrls).toHaveLength(1) // not retried — outdated binary won't fix itself
  })

  it('tags a 400 "sharded GGUF" error with code SHARDED_GGUF', async () => {
    const pullModel = await loadPullModel()
    const { pullUrls } = stubFetch([
      makeStreamResponse([{ error: 'pull model manifest: 400: {"error":"The specified tag is a sharded GGUF. Ollama does not support this yet. Please use another tag or \\"latest\\". Follow this issue for more info: https://github.com/ollama/ollama/issues/5245"}' }])
    ])

    const { result } = await runPull(pullModel, 'hf.co/unsloth/Qwen3-Coder-Next-GGUF:UD-Q8_K_XL')

    expect(result.success).toBe(false)
    expect(result.code).toBe('SHARDED_GGUF')
    expect(pullUrls).toHaveLength(1) // not retried — sharding won't resolve on retry
  })
})

// ---- HF pull recovery ("context deadline exceeded" after 100%) --------------
//
// finalizeHuggingFacePull touches the real filesystem, so these tests point
// OLLAMA_MODELS at a temp dir and pre-place the layer blobs Ollama had already
// finished downloading — the exact on-disk state the bug leaves behind.

// Serve a Buffer the way fetch does, for the HF registry stub.
const bufferResponse = (buf) => ({ ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) })

describe('ollamaManager HF pull recovery', () => {
  const HF_ID = 'hf.co/example-org/Example-Model-GGUF:Q8_0'
  const HF_BASE = 'https://huggingface.co/v2/example-org/Example-Model-GGUF'
  let modelsDir
  let originalModelsEnv

  // Real content so digests are genuine — the recovery verifies every blob it
  // writes, and a fake digest must be able to fail that check.
  const configBody = Buffer.from(JSON.stringify({ model_format: 'gguf', model_family: 'qwen35' }))
  const configDigest = `sha256:${createHash('sha256').update(configBody).digest('hex')}`
  const weightsBody = Buffer.from('pretend 30GB of GGUF weights')
  const weightsDigest = `sha256:${createHash('sha256').update(weightsBody).digest('hex')}`

  const manifest = () => ({
    schemaVersion: 2,
    config: { digest: configDigest, mediaType: 'application/vnd.docker.container.image.v1+json', size: configBody.length },
    layers: [{ digest: weightsDigest, mediaType: 'application/vnd.ollama.image.model', size: weightsBody.length }]
  })

  beforeEach(async () => {
    originalModelsEnv = process.env.OLLAMA_MODELS
    modelsDir = await mkdtemp(join(tmpdir(), 'portos-ollama-models-'))
    process.env.OLLAMA_MODELS = modelsDir
    await mkdir(join(modelsDir, 'blobs'), { recursive: true })
  })

  afterEach(async () => {
    if (originalModelsEnv === undefined) delete process.env.OLLAMA_MODELS
    else process.env.OLLAMA_MODELS = originalModelsEnv
    await rm(modelsDir, { recursive: true, force: true })
    vi.unstubAllGlobals()
  })

  const blobPath = (digest) => join(modelsDir, 'blobs', digest.replace(':', '-'))
  const manifestPath = () => join(modelsDir, 'manifests', 'hf.co', 'example-org', 'Example-Model-GGUF', 'Q8_0')

  // Pre-place the weight layer Ollama finished before it died.
  const placeWeights = () => writeFile(blobPath(weightsDigest), weightsBody)

  // Stub the HF OCI registry. `blobBody` overrides what the config blob serves
  // (to simulate corruption); `failBlob` makes the blob request fail outright.
  // The returned array of requested URLs also carries the per-request `init`
  // objects on `.inits`, so header propagation is assertable.
  function stubRegistry({ blobBody = configBody, failBlob = false, manifestDoc = manifest() } = {}) {
    const urls = []
    urls.inits = []
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url)
      urls.push(u)
      urls.inits.push(init)
      if (u.endsWith('/api/version')) return versionResponse()
      if (u === `${HF_BASE}/manifests/Q8_0`) return bufferResponse(Buffer.from(JSON.stringify(manifestDoc)))
      if (u === `${HF_BASE}/blobs/${configDigest}`) {
        if (failBlob) return { ok: false, status: 504, statusText: 'Gateway Timeout' }
        return bufferResponse(blobBody)
      }
      throw new Error(`unexpected fetch: ${u}`)
    }))
    return urls
  }

  const exists = (p) => stat(p).then(() => true, () => false)

  describe('listStoredModels', () => {
    it('enumerates manifests from disk while the daemon is stopped', async () => {
      await mkdir(join(modelsDir, 'manifests', 'registry.ollama.ai', 'library', 'example'), { recursive: true })
      await writeFile(
        join(modelsDir, 'manifests', 'registry.ollama.ai', 'library', 'example', 'latest'),
        JSON.stringify(manifest()),
      )
      vi.resetModules()
      const { listStoredModels } = await import('./ollamaDiskImport.js')

      const rows = await listStoredModels()

      expect(rows).toEqual([expect.objectContaining({
        id: 'example:latest',
        name: 'example:latest',
        size: configBody.length + weightsBody.length,
      })])
    })
  })

  // Recovery is private to pullModel: script /api/pull to fail with Ollama's
  // deadline error after 100%, let the registry stub serve the rest, and read
  // the recovery's verdict from the result (success) or its decline warning.
  async function finalizeHuggingFacePull(modelId) {
    const registryFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (url, ...rest) => {
      if (String(url).endsWith('/api/pull')) {
        return makeStreamResponse([{ status: 'pulling', total: 100, completed: 100 }, { error: 'context deadline exceeded' }])
      }
      return registryFetch(url, ...rest)
    }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { pullModel } = await loadManager()
      const result = await pullModel(modelId)
      if (result.success) return { success: true }
      const declined = warn.mock.calls.map(([line]) => String(line)).find((line) => line.includes('pull recovery declined'))
      return { success: false, error: declined?.split(': ').slice(1).join(': ') }
    } finally {
      warn.mockRestore()
    }
  }

  describe('finalizeHuggingFacePull', () => {
    it('fetches the missing config blob and writes the manifest Ollama never wrote', async () => {
      await placeWeights()
      stubRegistry()

      expect(await finalizeHuggingFacePull(HF_ID)).toEqual({ success: true })
      expect(await readFile(blobPath(configDigest))).toEqual(configBody)
      // Byte-identical to what the registry served, so Ollama derives the same digest.
      expect(await readFile(manifestPath(), 'utf8')).toBe(JSON.stringify(manifest()))
    })

    it('carries the user’s HF token so a gated repo is recoverable too', async () => {
      hfTokenMock.token = 'hf_example_token'
      await placeWeights()
      const urls = stubRegistry()

      await finalizeHuggingFacePull(HF_ID)

      // Both the manifest and the blob request need the bearer — a 401 on either
      // would make the recovery decline every time for a gated model.
      const registryInits = urls.inits.filter((_, i) => urls[i].startsWith(HF_BASE))
      expect(registryInits).toHaveLength(2)
      expect(registryInits.every((init) => init?.headers?.Authorization === 'Bearer hf_example_token')).toBe(true)
      hfTokenMock.token = null
    })

    it('keeps the already-downloaded weight layer instead of re-fetching 30GB', async () => {
      await placeWeights()
      const urls = stubRegistry()

      await finalizeHuggingFacePull(HF_ID)

      expect(urls).not.toContain(`${HF_BASE}/blobs/${weightsDigest}`)
      expect(await readFile(blobPath(weightsDigest))).toEqual(weightsBody) // untouched
    })

    it('clears the `-partial` scratch files Ollama abandoned for the recovered blob', async () => {
      await placeWeights()
      const partial = `${blobPath(configDigest)}-partial`
      const partialPart = `${blobPath(configDigest)}-partial-0`
      await writeFile(partial, Buffer.alloc(481))
      await writeFile(partialPart, '{"N":0,"Offset":0,"Size":481,"Completed":0}\n')
      stubRegistry()

      await finalizeHuggingFacePull(HF_ID)

      // Left in place they'd shadow the completed blob on a later resume attempt.
      expect(await exists(partial)).toBe(false)
      expect(await exists(partialPart)).toBe(false)
    })

    it('refuses to write the manifest when a downloaded blob fails digest verification', async () => {
      await placeWeights()
      stubRegistry({ blobBody: Buffer.from('corrupted bytes from a bad CDN edge') })

      const result = await finalizeHuggingFacePull(HF_ID)

      expect(result.success).toBe(false)
      expect(result.error).toMatch(/digest verification/)
      // No manifest AND no bogus blob — a corrupt model that reports installed is
      // worse than a failed install.
      expect(await exists(manifestPath())).toBe(false)
      expect(await exists(blobPath(configDigest))).toBe(false)
    })

    it('refuses when a multi-GB weight layer is the missing blob (that is a real download)', async () => {
      // No placeWeights(), and the layer declares its true multi-GB size — so
      // this was never a "finished downloading, only the manifest is missing"
      // failure and must not turn into a silent 30GB re-download here.
      const big = manifest()
      big.layers[0].size = 29_787_701_792
      stubRegistry({ manifestDoc: big })

      const result = await finalizeHuggingFacePull(HF_ID)

      expect(result.success).toBe(false)
      expect(result.error).toMatch(/too large to recover/)
      expect(await exists(manifestPath())).toBe(false)
    })

    it('refuses a blob whose manifest size is missing rather than guessing', async () => {
      // Unknown size must not read as "0 bytes, nothing to fetch" — absent and
      // legitimately-empty are different, and only one is safe to accept.
      const noSize = manifest()
      delete noSize.layers[0].size
      stubRegistry({ manifestDoc: noSize })

      const result = await finalizeHuggingFacePull(HF_ID)

      expect(result.success).toBe(false)
      expect(result.error).toMatch(/unknown bytes/)
      expect(await exists(manifestPath())).toBe(false)
    })

    it('treats a size-mismatched on-disk blob as missing and re-fetches it', async () => {
      await placeWeights()
      await writeFile(blobPath(configDigest), Buffer.from('truncated')) // wrong size
      const urls = stubRegistry()

      expect(await finalizeHuggingFacePull(HF_ID)).toEqual({ success: true })
      expect(urls).toContain(`${HF_BASE}/blobs/${configDigest}`)
      expect(await readFile(blobPath(configDigest))).toEqual(configBody)
    })

    it('surfaces a failed blob fetch without writing a partial manifest', async () => {
      await placeWeights()
      stubRegistry({ failBlob: true })

      const result = await finalizeHuggingFacePull(HF_ID)

      expect(result.success).toBe(false)
      expect(result.error).toMatch(/504/)
      expect(await exists(manifestPath())).toBe(false)
    })

    it('declines a manifest that lists no blobs', async () => {
      stubRegistry({ manifestDoc: { schemaVersion: 2 } })
      const result = await finalizeHuggingFacePull(HF_ID)
      expect(result.success).toBe(false)
      expect(result.error).toMatch(/no blobs/)
    })
  })

  describe('pullModel deadline recovery', () => {
    // Script /api/pull to fail with the deadline error, then let the recovery run.
    function stubPullThenRegistry(registryOpts, pullError = 'context deadline exceeded') {
      const inner = stubRegistry(registryOpts)
      const registryFetch = globalThis.fetch
      let pulls = 0
      vi.stubGlobal('fetch', vi.fn(async (url, ...rest) => {
        if (String(url).endsWith('/api/pull')) {
          pulls++
          return makeStreamResponse([
            { status: 'pulling manifest' },
            { status: 'pulling', total: 100, completed: 100 },
            { error: pullError }
          ])
        }
        return registryFetch(url, ...rest)
      }))
      return { urls: inner, pullCount: () => pulls }
    }

    it('completes the install locally instead of failing at 100%', async () => {
      await placeWeights()
      const { pullCount } = stubPullThenRegistry()
      const { pullModel } = await loadManager()
      const onProgress = vi.fn()

      const result = await pullModel(HF_ID, onProgress)

      expect(result).toEqual({ success: true, modelId: HF_ID, recovered: true })
      expect(pullCount()).toBe(1) // NOT retried — a retry re-races the same deadline
      // The banner must move off "100%" while the recovery runs.
      expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ finalizing: true }))
      expect(await exists(manifestPath())).toBe(true)
    })

    it('reports the original deadline error when recovery cannot finish the install', async () => {
      // Multi-GB weight layer absent → recovery declines → the user sees Ollama's
      // real error rather than a confusing recovery-internal message.
      const big = manifest()
      big.layers[0].size = 29_787_701_792
      const { pullModel } = await loadManager()
      stubPullThenRegistry({ manifestDoc: big })

      const result = await pullModel(HF_ID)

      expect(result.success).toBe(false)
      expect(result.error).toBe('context deadline exceeded')
    })

    it('leaves an unrelated pull failure alone instead of attempting a recovery', async () => {
      // Only Ollama's deadline error means "weights landed, manifest missing";
      // a missing upstream manifest must fail plainly, not look like a recovery.
      const { urls } = stubPullThenRegistry({}, 'pull model manifest: file does not exist')
      const { pullModel } = await loadManager()
      const onProgress = vi.fn()

      const result = await pullModel(HF_ID, onProgress)

      expect(result.success).toBe(false)
      expect(result.error).toBe('pull model manifest: file does not exist')
      expect(onProgress).not.toHaveBeenCalledWith(expect.objectContaining({ finalizing: true }))
      expect(urls.some((u) => u.startsWith(HF_BASE))).toBe(false)
    })

    it('does not announce a recovery for a non-HF ref it could never finish', async () => {
      // registry.ollama.ai has no OCI endpoint PortOS can complete a pull from,
      // so a deadline there must fail plainly — no "finishing install…" banner
      // for work that has nowhere to fetch from.
      stubPullThenRegistry()
      const { pullModel } = await loadManager()
      const onProgress = vi.fn()

      const result = await pullModel('gpt-oss:20b', onProgress)

      expect(result.success).toBe(false)
      expect(result.error).toBe('context deadline exceeded')
      expect(onProgress).not.toHaveBeenCalledWith(expect.objectContaining({ finalizing: true }))
    })
  })
})

// A controllable `ollama create` child: tests drive its output and exit, and
// record the signals PortOS sends it.
function makeFakeChild() {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.pid = 424242
  child.exitCode = null
  child.signalCode = null
  child.signals = []
  child.onSignal = () => {}
  child.kill = (signal) => { child.signals.push(signal); child.onSignal(signal); return true }
  child.exit = (code, signal = null) => {
    child.exitCode = code
    child.signalCode = signal
    child.emit('close', code, signal)
  }
  return child
}

// Route `spawn('ollama', ['create', …])` to a fake child handed to `onCreate`.
async function scriptCreate(onCreate) {
  const { spawn } = await import('../lib/childProcess.js')
  const children = []
  spawn.mockReset().mockImplementation((cmd, args) => {
    const child = makeFakeChild()
    children.push(child)
    onCreate(child, cmd, args)
    return child
  })
  return children
}

// Fake timers drive the watchdog while real fs I/O (staging, blob-store
// probe, lsof bookkeeping) completes on the thread pool between steps, so each
// step yields a few real milliseconds before advancing fake time.
const realSetTimeout = globalThis.setTimeout
const ioPause = () => new Promise((resolve) => realSetTimeout(resolve, 2))

async function advanceUntil(predicate, { stepMs = 15_000, maxSteps = 500 } = {}) {
  for (let i = 0; i < maxSteps; i++) {
    await ioPause()
    if (predicate()) return
    await vi.advanceTimersByTimeAsync(stepMs)
  }
  throw new Error('condition never reached')
}

// Step the watchdog one check interval at a time so each blob-store probe
// settles before the next idle check.
async function advanceBy(ms, stepMs = 15_000) {
  for (let elapsed = 0; elapsed < ms; elapsed += stepMs) {
    await ioPause()
    await vi.advanceTimersByTimeAsync(stepMs)
  }
}

describe('ollamaManager curated Hugging Face Safetensors import', () => {
  const spec = {
    modelId: 'example/qwen-mlx:4bit',
    repo: 'example/Qwen-MLX',
    subdir: '4-bit',
    minVersion: '0.19.0'
  }

  afterEach(() => {
    hfTokenMock.token = null
    execMock.impl = () => {}
    vi.unstubAllGlobals()
  })

  it('downloads the selected checkpoint and creates a local Ollama model', async () => {
    hfTokenMock.token = 'hf_example_token'
    const config = Buffer.from('{"model_type":"qwen3_8"}')
    const weights = Buffer.from('example safetensors bytes')
    const requested = []
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const href = String(url)
      requested.push({ href, init })
      if (href.endsWith('/api/version')) return versionResponse()
      if (href.includes('/api/models/example/Qwen-MLX')) {
        return new Response(JSON.stringify({ siblings: [
          { rfilename: '4-bit/config.json', size: config.length },
          { rfilename: '4-bit/model.safetensors', lfs: { size: weights.length } },
          { rfilename: '4-bit/../outside.safetensors', lfs: { size: 10 } },
          { rfilename: '4-bit/..\\outside.safetensors', lfs: { size: 10 } },
          { rfilename: '8-bit/model.safetensors', lfs: { size: 999 } }
        ] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (href.includes('/resolve/main/4-bit/config.json')) return new Response(config)
      if (href.includes('/resolve/main/4-bit/model.safetensors')) return new Response(weights)
      throw new Error(`unexpected fetch: ${href}`)
    }))
    let createCall
    execMock.impl = (cmd, args, _opts, cb) => {
      if (cmd === 'ollama' && args.join(' ') === '--version') return cb(null, { stdout: 'ollama 0.31.0', stderr: '' })
      return cb(new Error(`unexpected exec: ${cmd} ${args.join(' ')}`))
    }
    const onProgress = vi.fn()
    const { importModelFromHfSafetensors } = await loadImporter()
    await scriptCreate((child, cmd, args) => {
      createCall = { cmd, args }
      readFile(args[3], 'utf8').then((modelfile) => {
        createCall.modelfile = modelfile
        child.stderr.emit('data', Buffer.from('gathering model components\n'))
        child.exit(0)
      })
    })

    const result = await importModelFromHfSafetensors(spec, onProgress)

    expect(result).toEqual({ success: true, modelId: spec.modelId })
    expect(createCall.args.slice(0, 2)).toEqual(['create', spec.modelId])
    expect(createCall.modelfile.replace(/\\/g, '/')).toMatch(/^FROM .*\/model\n$/)
    await expect(stat(createCall.args[3])).rejects.toMatchObject({ code: 'ENOENT' })
    expect(requested.some(({ href }) => href.includes('8-bit/model.safetensors'))).toBe(false)
    expect(requested.some(({ href }) => href.includes('outside.safetensors'))).toBe(false)
    expect(requested.filter(({ href }) => href.includes('huggingface.co'))
      .every(({ init }) => init?.headers?.Authorization === 'Bearer hf_example_token')).toBe(true)
    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ status: 'downloading MLX checkpoint', percent: 100 }))
    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ importing: true }))
  })

  it.each(['request', 'body'])('explains how to recover from an interrupted checkpoint %s', async (phase) => {
    hfTokenMock.token = 'hf_example_token'
    const transportError = new TypeError(phase === 'request' ? 'fetch failed' : 'terminated', {
      cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
    })
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const href = String(url)
      if (href.endsWith('/api/version')) return versionResponse()
      if (href.includes('/api/models/example/Qwen-MLX')) {
        return Response.json({ siblings: [
          { rfilename: '4-bit/config.json', size: 2 },
          { rfilename: '4-bit/model.safetensors', size: 7 }
        ] })
      }
      if (href.endsWith('/config.json')) return new Response('{}')
      if (href.endsWith('/model.safetensors')) {
        if (phase === 'request') throw transportError
        return new Response(new ReadableStream({ start(controller) { controller.error(transportError) } }))
      }
      throw new Error(`unexpected fetch: ${href}`)
    }))
    execMock.impl = (_cmd, args, _opts, cb) => args[0] === '--version'
      ? cb(null, { stdout: 'ollama 0.31.0', stderr: '' })
      : cb(new Error('An interrupted download must not reach ollama create'))
    const { importModelFromHfSafetensors } = await loadImporter()

    await expect(importModelFromHfSafetensors(spec)).resolves.toMatchObject({
      success: false, error: expect.stringMatching(/Hugging Face checkpoint download.*interrupted.*connection.*retry/i)
    })
  })

  describe('supervised ollama create', () => {
    const files = { config: Buffer.from('{"model_type":"qwen3_8"}'), weights: Buffer.from('example safetensors bytes') }
    let restorePlatform
    let modelsDir
    let lsof
    let downloads
    let metadataFetches
    let stagingRoots

    // Each test imports its own model id so retained staging from a parallel
    // worker can never be picked up.
    const specFor = (name) => ({ ...spec, modelId: `example/${name}:4bit` })

    beforeEach(async () => {
      restorePlatform = pinPlatform('linux')
      modelsDir = await mkdtemp(join(tmpdir(), 'portos-ollama-models-'))
      vi.stubEnv('OLLAMA_MODELS', modelsDir)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
      hfTokenMock.token = 'hf_example_token'
      downloads = 0
      metadataFetches = 0
      stagingRoots = new Set()
      vi.stubGlobal('fetch', vi.fn(async (url) => {
        const href = String(url)
        if (href.endsWith('/api/version')) return versionResponse()
        if (href.includes('/api/models/example/Qwen-MLX')) {
          metadataFetches++
          return Response.json({ siblings: [
            { rfilename: '4-bit/config.json', size: files.config.length },
            { rfilename: '4-bit/model.safetensors', lfs: { size: files.weights.length } }
          ] })
        }
        if (href.includes('/resolve/main/4-bit/')) {
          downloads++
          return new Response(href.endsWith('config.json') ? files.config : files.weights)
        }
        throw new Error(`unexpected fetch: ${href}`)
      }))
      // `lsof` answers for the staged files; `holders` are the other PIDs it reports.
      lsof = { available: true, holders: [], calls: 0 }
      execMock.impl = (cmd, args, _opts, cb) => {
        if (cmd === 'ollama' && args.join(' ') === '--version') return cb(null, { stdout: 'ollama 0.31.0', stderr: '' })
        if (cmd === 'lsof') {
          lsof.calls++
          if (!lsof.available) return cb(Object.assign(new Error('spawn lsof ENOENT'), { code: 'ENOENT' }))
          const [canary, ...staged] = args.slice(args.indexOf('--') + 1)
          const lines = [`p${process.pid}`, `n${canary}`, ...lsof.holders.flatMap((pid) => [`p${pid}`, `n${staged[0]}`])]
          return cb(Object.assign(new Error('lsof exit 1'), { code: 1, stdout: `${lines.join('\n')}\n` }))
        }
        return cb(new Error(`unexpected exec: ${cmd} ${args.join(' ')}`))
      }
    })

    afterEach(async () => {
      vi.useRealTimers()
      vi.unstubAllEnvs()
      restorePlatform()
      await rm(modelsDir, { recursive: true, force: true })
      for (const root of stagingRoots) await rm(root, { recursive: true, force: true })
    })

    const stagingOf = (args) => {
      const root = dirname(args[3])
      stagingRoots.add(root)
      return root
    }

    it('lets a conversion that keeps reporting progress outlive the idle limit', async () => {
      const { importModelFromHfSafetensors } = await loadImporter()
      let child
      await scriptCreate((c, _cmd, args) => { child = c; stagingOf(args) })

      const pending = importModelFromHfSafetensors(specFor('progressing'))
      await advanceUntil(() => child, { stepMs: 0 })
      // 40 minutes of wall time, a new progress line every 5 — four times the idle limit.
      for (let minute = 5; minute <= 40; minute += 5) {
        child.stderr.emit('data', Buffer.from(`\u280b copying file sha256:abc ${minute * 2}% 120 MB/s 3m10s\r`))
        child.stderr.emit('data', Buffer.from('\n'))
        await advanceBy(5 * 60_000)
      }
      child.exit(0)
      const result = await pending

      expect(result).toEqual({ success: true, modelId: 'example/progressing:4bit' })
      expect(child.signals).toEqual([])
    })

    it('stops a silent create, escalates past an ignored SIGTERM, and removes staging once nothing holds it', async () => {
      const { importModelFromHfSafetensors } = await loadImporter()
      let child
      let root
      await scriptCreate((c, _cmd, args) => {
        child = c
        root = stagingOf(args)
        // Ignores SIGTERM; only SIGKILL ends it.
        c.onSignal = (signal) => { if (signal === 'SIGKILL') queueMicrotask(() => c.exit(null, 'SIGKILL')) }
      })
      // A spinner that redraws forever is not progress.
      const onProgress = vi.fn()

      let settled = 0
      const pending = importModelFromHfSafetensors(specFor('silent'), onProgress).finally(() => { settled++ })
      await advanceUntil(() => child, { stepMs: 0 })
      const spin = setInterval(() => child.stderr.emit('data', Buffer.from('\u280b converting model\r')), 1_000)
      await advanceUntil(() => child.signals.includes('SIGTERM'))
      clearInterval(spin)
      await advanceUntil(() => settled > 0, { stepMs: 5_000 })
      const result = await pending

      expect(child.signals).toEqual(['SIGTERM', 'SIGKILL'])
      expect(result).toMatchObject({ success: false, code: 'OLLAMA_IMPORT_STALLED', error: expect.stringMatching(/stopped reporting progress/) })
      expect(result.stagingRetained).toBeUndefined()
      await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(settled).toBe(1)
    })

    it('keeps the staged checkpoint when the stopped CLI never exits, and a retry reuses it without downloading', async () => {
      const modelSpec = specFor('unkillable')
      let { importModelFromHfSafetensors } = await loadImporter()
      let child
      let root
      await scriptCreate((c, _cmd, args) => { child = c; root = stagingOf(args) })

      const pending = importModelFromHfSafetensors(modelSpec)
      await advanceUntil(() => child, { stepMs: 0 })
      let result
      pending.then((r) => { result = r })
      await advanceUntil(() => result)

      expect(child.signals).toEqual(['SIGTERM', 'SIGKILL'])
      expect(result).toMatchObject({ success: false, code: 'OLLAMA_IMPORT_HELD', stagingRetained: true })
      expect(lsof.calls).toBe(0) // an owned child that outlived SIGKILL is never probed as "free"
      const marker = JSON.parse(await readFile(join(root, 'portos-import.json'), 'utf8'))
      expect(marker).toMatchObject({ modelId: modelSpec.modelId, phase: 'retained' })
      expect(downloads).toBe(2)

      // After a restart, a retry on a host where ownership still cannot be
      // probed reuses the retained checkpoint: reading it is non-destructive.
      vi.useRealTimers()
      lsof.available = false
      ;({ importModelFromHfSafetensors } = await loadImporter())
      let retryRoot
      await scriptCreate((c, _cmd, args) => { retryRoot = stagingOf(args); queueMicrotask(() => c.exit(0)) })
      const retried = await importModelFromHfSafetensors(modelSpec)

      expect(retried).toEqual({ success: true, modelId: modelSpec.modelId })
      expect(retryRoot).toBe(root)
      expect(downloads).toBe(2)
      await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('re-downloads instead of reusing retained staging staged from a different source', async () => {
      const modelSpec = specFor('moved-source')
      const stale = await mkdtemp(join(tmpdir(), 'portos-ollama-hf-import-'))
      stagingRoots.add(stale)
      await mkdir(join(stale, 'model'), { recursive: true })
      // Same file names and byte sizes as the current recipe, different repo.
      await writeFile(join(stale, 'model', 'config.json'), files.config)
      await writeFile(join(stale, 'model', 'model.safetensors'), files.weights)
      const at = new Date().toISOString()
      await writeFile(join(stale, 'portos-import.json'), JSON.stringify({
        modelId: modelSpec.modelId, repo: 'example/Other-MLX', subdir: '4-bit', phase: 'retained', createdAt: at, retainedAt: at
      }))
      const { importModelFromHfSafetensors } = await loadImporter()
      let createdFrom
      await scriptCreate((c, _cmd, args) => { createdFrom = stagingOf(args); queueMicrotask(() => c.exit(0)) })

      let result
      importModelFromHfSafetensors(modelSpec).then((r) => { result = r })
      await advanceUntil(() => result, { stepMs: 0 })

      expect(result).toEqual({ success: true, modelId: modelSpec.modelId })
      expect(downloads).toBe(2)
      expect(createdFrom).not.toBe(stale)
      await expect(stat(stale)).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('rejects a second import of the same model before any Hugging Face request', async () => {
      const modelSpec = specFor('duplicate')
      const { importModelFromHfSafetensors } = await loadImporter()
      let child
      await scriptCreate((c, _cmd, args) => { child = c; stagingOf(args) })

      let first
      importModelFromHfSafetensors(modelSpec).then((r) => { first = r })
      await advanceUntil(() => child, { stepMs: 0 })
      const fetchesBefore = globalThis.fetch.mock.calls.length

      const second = await importModelFromHfSafetensors(modelSpec)

      expect(second).toMatchObject({ success: false, code: 'OLLAMA_IMPORT_IN_PROGRESS' })
      expect(globalThis.fetch.mock.calls.length).toBe(fetchesBefore)
      expect(metadataFetches).toBe(1)
      child.exit(0)
      await advanceUntil(() => first, { stepMs: 0 })
      expect(first).toEqual({ success: true, modelId: modelSpec.modelId })
    })

    it('reclaims week-old retained staging for other models before importing, once nothing holds it', async () => {
      const day = 24 * 60 * 60_000
      const stage = async (modelId, retainedAgoMs) => {
        const root = await mkdtemp(join(tmpdir(), 'portos-ollama-hf-import-'))
        stagingRoots.add(root)
        const at = new Date(Date.now() - retainedAgoMs).toISOString()
        await writeFile(join(root, 'portos-import.json'), JSON.stringify({ modelId, phase: 'retained', createdAt: at, retainedAt: at }))
        return root
      }
      const abandoned = await stage('example/abandoned:4bit', 8 * day)
      const recent = await stage('example/recent:4bit', 1 * day)
      const { importModelFromHfSafetensors } = await loadImporter()
      await scriptCreate((c, _cmd, args) => { stagingOf(args); queueMicrotask(() => c.exit(0)) })

      let result
      importModelFromHfSafetensors(specFor('fresh')).then((r) => { result = r })
      await advanceUntil(() => result, { stepMs: 0 })

      expect(result).toEqual({ success: true, modelId: 'example/fresh:4bit' })
      await expect(stat(abandoned)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(stat(recent)).resolves.toBeTruthy()
    })

    it('retains staging another process still reads, and refuses to stack a second create on it', async () => {
      const modelSpec = specFor('daemon-held')
      const { importModelFromHfSafetensors } = await loadImporter()
      let root
      const children = await scriptCreate((c, _cmd, args) => {
        root = stagingOf(args)
        queueMicrotask(() => {
          c.stderr.emit('data', Buffer.from('Error: something went wrong in the daemon\n'))
          c.exit(1)
        })
      })
      lsof.holders = [31337]

      let result
      importModelFromHfSafetensors(modelSpec).then((r) => { result = r })
      await advanceUntil(() => result)

      expect(result).toMatchObject({
        success: false, code: 'OLLAMA_IMPORT_HELD', stagingRetained: true,
        error: expect.stringMatching(/something went wrong in the daemon.*still open in process 31337.*Retry/s)
      })
      expect(lsof.calls).toBe(4) // bounded settle window, then retain
      await expect(stat(join(root, 'model', 'model.safetensors'))).resolves.toBeTruthy()

      let retried
      importModelFromHfSafetensors(modelSpec).then((r) => { retried = r })
      await advanceUntil(() => retried)
      expect(retried).toMatchObject({ success: false, code: 'OLLAMA_IMPORT_HELD', error: expect.stringMatching(/still running/) })
      expect(children).toHaveLength(1)
      expect(downloads).toBe(2)
    })
  })

  it('fails before downloading when the gated repository has no token', async () => {
    stubFetch([])
    const { importModelFromHfSafetensors } = await loadImporter()

    const result = await importModelFromHfSafetensors(spec)

    expect(result).toMatchObject({ success: false, code: 'HF_TOKEN_REQUIRED' })
    expect(globalThis.fetch).toHaveBeenCalledTimes(2) // availability + installed-version probes only
  })

  // This import writes the checkpoint TWICE — staged under a temp dir, then
  // again when `ollama create` lands it in the models dir — so a disk
  // refusal must happen BEFORE either copy starts, using the real per-file
  // bytes this import already fetched from HF (not a coarse catalog
  // estimate the caller passed in, which the outer installModel() preflight
  // already checked separately).
  it('refuses before downloading or creating when the real checkpoint size will not fit', async () => {
    hfTokenMock.token = 'hf_example_token'
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const href = String(url)
      if (href.endsWith('/api/version')) return versionResponse()
      if (href.includes('/api/models/example/Qwen-MLX')) {
        return new Response(JSON.stringify({ siblings: [
          { rfilename: '4-bit/config.json', size: 10 },
          // No real disk holds this many bytes.
          { rfilename: '4-bit/model.safetensors', lfs: { size: Number.MAX_SAFE_INTEGER } }
        ] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      throw new Error(`unexpected fetch: ${href} — the size refusal should have happened first`)
    }))
    execMock.impl = (cmd, args, _opts, cb) => {
      if (cmd === 'ollama' && args.join(' ') === '--version') return cb(null, { stdout: 'ollama 0.31.0', stderr: '' })
      throw new Error(`unexpected exec: ${cmd} ${args.join(' ')} — the size refusal should have happened first`)
    }
    const { importModelFromHfSafetensors } = await loadImporter()

    const result = await importModelFromHfSafetensors(spec)

    expect(result).toMatchObject({ success: false, code: 'DISK_INSUFFICIENT' })
  })

  it('requires an Ollama release with Safetensors create support', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (String(url).endsWith('/api/version')) {
        const body = { version: '0.18.9' }
        return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }
      }
      throw new Error(`unexpected fetch: ${url}`)
    }))
    const { importModelFromHfSafetensors } = await loadImporter()

    const result = await importModelFromHfSafetensors(spec)

    expect(result).toMatchObject({ success: false, code: 'OLLAMA_OUTDATED' })
  })
})

describe('ollamaManager.startPersistentService bootstrap recovery (homebrew)', () => {
  let restorePlatform = () => {}
  beforeEach(() => {
    // Force the homebrew controller branch regardless of CI host OS.
    restorePlatform = pinPlatform('darwin')
  })
  afterEach(() => {
    restorePlatform()
    vi.unstubAllGlobals()
    execMock.impl = () => {}
  })

  // Reachable /api/version so waitForAvailability resolves true on first probe.
  function stubReachable() {
    const body = { version: '0.24.0' }
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) })))
  }

  it.each([
    'Bootstrap failed: 5: Input/output error',
    'Error: Failure while executing; `/bin/launchctl bootstrap gui/501 …` exited with 5.',
    'service already loaded',
  ])('boots out a stale launchd registration and retries when start fails with %j', async (failure) => {
    stubReachable()
    const calls = []
    let startAttempts = 0
    execMock.impl = (cmd, args, opts, cb) => {
      const a = (args || []).join(' ')
      calls.push(`${cmd} ${a}`)
      if (cmd === 'brew' && a === '--version') return cb(null, { stdout: 'Homebrew 4.0.0', stderr: '' })
      if (cmd === 'brew' && a === 'services start ollama') {
        startAttempts++
        if (startAttempts === 1) {
          const e = new Error(failure)
          e.stderr = failure
          return cb(e)
        }
        return cb(null, { stdout: '', stderr: '' })
      }
      if (cmd === 'brew' && a === 'services stop ollama') return cb(null, { stdout: '', stderr: '' })
      if (cmd === 'brew' && a === 'services list') return cb(null, { stdout: 'ollama started testuser ~/Library/LaunchAgents/homebrew.mxcl.ollama.plist\n', stderr: '' })
      return cb(new Error(`unexpected exec: ${cmd} ${a}`))
    }

    const { startPersistentService } = await loadManager()
    const result = await startPersistentService()

    expect(result.success).toBe(true)
    expect(result.persistent).toBe(true)
    expect(startAttempts).toBe(2) // recovered: bootout then retried
    expect(calls).toContain('brew services stop ollama')
  })

  it('clears a stale /api/tags error when the service is started', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (String(url).endsWith('/api/tags')) throw new Error('tags unavailable')
      const body = { version: '0.24.0' }
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }
    }))
    execMock.impl = (cmd, args, opts, cb) => {
      const a = (args || []).join(' ')
      if (cmd === 'brew' && a === '--version') return cb(null, { stdout: 'Homebrew 4.0.0', stderr: '' })
      if (cmd === 'brew' && a === 'services start ollama') return cb(null, { stdout: '', stderr: '' })
      if (cmd === 'brew' && a === 'services list') return cb(null, { stdout: 'ollama started testuser plist\n', stderr: '' })
      return cb(new Error(`unexpected exec: ${cmd} ${a}`))
    }
    const { getInstalledModels, getLastInstalledModelsError, startPersistentService } = await loadManager()
    await getInstalledModels(true)
    expect(getLastInstalledModelsError()).toMatch(/\/api\/tags/)

    await startPersistentService()

    expect(getLastInstalledModelsError()).toBeNull()
  })

  // A second concurrent `brew services start` fails on the already-loaded job,
  // and the recovery's bootout stops the daemon the first wake just started.
  it('shares one service start between concurrent wakes', async () => {
    const state = { up: false }
    const body = { version: '0.24.0' }
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (!state.up) throw new Error('ECONNREFUSED')
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }
    }))
    let startAttempts = 0
    execMock.impl = (cmd, args, opts, cb) => {
      const a = (args || []).join(' ')
      if (cmd === 'brew' && a === '--version') return cb(null, { stdout: 'Homebrew 4.0.0', stderr: '' })
      if (cmd === 'brew' && a === 'services start ollama') {
        startAttempts++
        state.up = true
        return cb(null, { stdout: '', stderr: '' })
      }
      if (cmd === 'brew' && a === 'services list') return cb(null, { stdout: 'ollama started testuser ~/Library/LaunchAgents/homebrew.mxcl.ollama.plist\n', stderr: '' })
      return cb(new Error(`unexpected exec: ${cmd} ${a}`))
    }

    const { ensureRunning } = await loadManager()
    const [first, second] = await Promise.all([
      ensureRunning({ preferPersistent: true }),
      ensureRunning({ preferPersistent: true }),
    ])

    expect(startAttempts).toBe(1)
    expect(first).toMatchObject({ success: true, persistent: true })
    expect(second).toBe(first)
  })

  it.each([
    'Permission denied',
    'ollama: command not found',
    // A bare EIO or exit-5 with no bootstrap involved must not trip the bootout.
    'Error: write failed: Input/output error',
    'Error: `brew cleanup` exited with 5.',
  ])('does NOT bootout/retry when start fails for an unrelated reason: %j', async (failure) => {
    stubReachable()
    let startAttempts = 0
    let stopCalled = false
    execMock.impl = (cmd, args, opts, cb) => {
      const a = (args || []).join(' ')
      if (cmd === 'brew' && a === '--version') return cb(null, { stdout: 'Homebrew 4.0.0', stderr: '' })
      if (cmd === 'brew' && a === 'services start ollama') {
        startAttempts++
        const e = new Error(failure)
        e.stderr = failure
        return cb(e)
      }
      if (cmd === 'brew' && a === 'services stop ollama') { stopCalled = true; return cb(null, { stdout: '', stderr: '' }) }
      if (cmd === 'brew' && a === 'services list') return cb(null, { stdout: 'ollama started testuser ~/Library/LaunchAgents/homebrew.mxcl.ollama.plist\n', stderr: '' })
      return cb(new Error(`unexpected exec: ${cmd} ${a}`))
    }

    const { startPersistentService } = await loadManager()
    // The API is still reachable here (stubReachable), but the failed start with a
    // non-bootstrap error must not trigger the bootout-and-retry recovery path.
    await startPersistentService()

    expect(startAttempts).toBe(1)
    expect(stopCalled).toBe(false)
  })

  it('surfaces the retry error (not the stale first error) when bootout+retry still fails', async () => {
    // A non-successful start falls to the failure branch and reports result.error
    // regardless of reachability; keep the API reachable so the probe returns fast.
    stubReachable()
    let startAttempts = 0
    execMock.impl = (cmd, args, opts, cb) => {
      const a = (args || []).join(' ')
      if (cmd === 'brew' && a === '--version') return cb(null, { stdout: 'Homebrew 4.0.0', stderr: '' })
      if (cmd === 'brew' && a === 'services start ollama') {
        startAttempts++
        const e = new Error(startAttempts === 1 ? 'Bootstrap failed: 5: Input/output error' : 'launchctl bootstrap gui/501 still wedged')
        e.stderr = e.message
        return cb(e)
      }
      if (cmd === 'brew' && a === 'services stop ollama') return cb(null, { stdout: '', stderr: '' })
      if (cmd === 'brew' && a === 'services list') return cb(null, { stdout: 'ollama none\n', stderr: '' })
      return cb(new Error(`unexpected exec: ${cmd} ${a}`))
    }

    const { startPersistentService } = await loadManager()
    const result = await startPersistentService()

    expect(startAttempts).toBe(2) // recovery was attempted
    expect(result.success).toBe(false)
    expect(result.error).toContain('still wedged') // retry's error, not the first
  })
})

describe('ollamaManager context window', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  // Answers /api/version (reachable) and /api/ps with the given resident models.
  function stubPs(models) {
    const bodyFor = (url) => (String(url).endsWith('/api/ps')
      ? { models: typeof models === 'function' ? models() : models }
      : { version: '0.32.13' })
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const body = bodyFor(url)
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }
    }))
  }

  it('reports the smallest window across resident models when no model is selected', async () => {
    stubPs([{ name: 'a', context_length: 32768 }, { name: 'b', context_length: 131072 }])
    const { getRuntimeContextLength } = await loadManager()
    expect(await getRuntimeContextLength()).toBe(32768)
  })

  it('reports the selected model window instead of a larger resident sibling', async () => {
    stubPs([{ name: 'a', context_length: 32768 }, { name: 'b', context_length: 131072 }])
    const { getRuntimeContextLength } = await loadManager()
    expect(await getRuntimeContextLength('a')).toBe(32768)
    expect(await getRuntimeContextLength('b')).toBe(131072)
    expect(await getRuntimeContextLength('not-resident')).toBe(32768)
  })

  it('reports null when nothing is resident — Ollama has not committed to a window yet', async () => {
    stubPs([])
    const { getRuntimeContextLength } = await loadManager()
    expect(await getRuntimeContextLength()).toBeNull()
  })

  it('ignores models whose window Ollama did not report', async () => {
    stubPs([{ name: 'a' }, { name: 'b', context_length: 0 }])
    const { getRuntimeContextLength } = await loadManager()
    expect(await getRuntimeContextLength()).toBeNull()
  })

  it('does nothing when no window is configured', async () => {
    stubPs([{ name: 'a', context_length: 4096 }])
    const { ensureContextWindow } = await loadManager()
    expect(await ensureContextWindow(null)).toEqual({ applied: false, reason: 'not-configured', contextLength: null })
  })

  it('refuses a reload instead of restarting the daemon under in-flight work', async () => {
    vi.useFakeTimers()
    try {
      stubPs([{ name: 'a', context_length: 4096 }])
      const { ensureContextWindow, beginOllamaWork, CONTEXT_RELOAD_DRAIN_TIMEOUT_MS } = await loadManager()
      const release = beginOllamaWork()
      const pending = ensureContextWindow(131072, 'a')
      await vi.advanceTimersByTimeAsync(CONTEXT_RELOAD_DRAIN_TIMEOUT_MS + 1)
      expect(await pending).toMatchObject({ applied: false, reason: 'in-flight', contextLength: 131072 })
      release()
    } finally {
      vi.useRealTimers()
    }
  })

  // #17341: an agent harness registers through beginOllamaWorkAfterReload; the
  // registration must land in the same turn as the gate check, and a later
  // spawn's reload must then defer instead of restarting the daemon under it.
  it('registers agent work in the same turn as the reload-gate check, deferring a later reload', async () => {
    vi.useFakeTimers()
    try {
      stubPs([{ name: 'a', context_length: 4096 }])
      const { ensureContextWindow, beginOllamaWorkAfterReload, getInFlightOllamaWorkCount, CONTEXT_RELOAD_DRAIN_TIMEOUT_MS } = await loadManager()
      const registering = beginOllamaWorkAfterReload()
      expect(getInFlightOllamaWorkCount()).toBe(1)
      const release = await registering
      const pending = ensureContextWindow(131072, 'a')
      await vi.advanceTimersByTimeAsync(CONTEXT_RELOAD_DRAIN_TIMEOUT_MS + 1)
      expect(await pending).toMatchObject({ applied: false, reason: 'in-flight' })
      release()
      expect(getInFlightOllamaWorkCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('waitForOllamaDrain resolves once every in-flight run releases', async () => {
    const { beginOllamaWork, waitForOllamaDrain, getInFlightOllamaWorkCount } = await loadManager()
    const a = beginOllamaWork()
    const b = beginOllamaWork()
    const drained = waitForOllamaDrain(60_000)
    a()
    a() // idempotent
    expect(getInFlightOllamaWorkCount()).toBe(1)
    b()
    expect(await drained).toBe(true)
  })

  it('reads the window a specific resident model was loaded at', async () => {
    stubPs([{ name: 'mlx-model', context_length: 131072 }])
    const { getResidentModelContext } = await loadManager()
    expect(await getResidentModelContext('mlx-model')).toBe(131072)
    expect(await getResidentModelContext('other')).toBeNull()
  })

  it('leaves a daemon alone when it already loaded a large enough window', async () => {
    stubPs([{ name: 'a', context_length: 131072 }])
    const { ensureContextWindow } = await loadManager()
    expect(await ensureContextWindow(65536)).toMatchObject({ applied: false, reason: 'already-large-enough' })
  })

})

describe('ollamaManager.restartWithEnv', () => {
  let restorePlatform = null
  afterEach(() => { vi.unstubAllGlobals(); restorePlatform?.(); restorePlatform = null })

  // Reachability is a mutable flag so a test can model the daemon going down and
  // coming back — `restartWithEnv` reads it before and after every step.
  // A homebrew-managed, launch-at-login Ollama that answers every command the
  // set and clear paths issue. `calls` collects the command lines for assertion.
  const brewServiceImpl = (calls) => (cmd, args, opts, cb) => {
    const a = (args || []).join(' ')
    calls.push(`${cmd} ${a}`)
    if (cmd === 'brew' && a === '--version') return cb(null, { stdout: 'Homebrew 4.0.0', stderr: '' })
    if (cmd === 'brew' && a === 'services list') return cb(null, { stdout: 'ollama started testuser plist\n', stderr: '' })
    if (cmd === 'ps') return cb(null, { stdout: '101 /usr/local/bin/ollama serve\n', stderr: '' })
    if (cmd === 'launchctl') return cb(null, { stdout: '', stderr: '' })
    if (cmd === 'brew' && a === 'services restart ollama') return cb(null, { stdout: '', stderr: '' })
    return cb(new Error(`unexpected exec: ${cmd} ${a}`))
  }

  function stubReachable(state) {
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (!state.reachable) throw new Error('ECONNREFUSED')
      const body = String(url).endsWith('/api/ps') ? { models: [] } : { version: '0.32.13' }
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }
    }))
  }

  // `null`, not `false`: nothing was refused. The daemon already runs on its
  // ambient environment, which is exactly what an untuned assessment claims to
  // be measuring.
  it('does nothing when the tuning names no environment and PortOS applied none', async () => {
    stubReachable({ reachable: true })
    const { restartWithEnv } = await loadManager()
    expect(await restartWithEnv({})).toEqual({ applied: null, reason: 'already-untuned' })
  })

  // The bug: an untuned run following a tuned one sampled a daemon still
  // carrying `OLLAMA_FLASH_ATTENTION=1` and filed the reading as "Backend
  // defaults" — a record describing a configuration that never ran.
  // A stop-then-start clear, with no launch-at-login service in the way. The
  // daemon has to go DOWN between the two, so reachability is scripted: the
  // clear's own probe and stopServer's see it up, the stop's wait sees it gone,
  // and the fresh spawn brings it back. `pid: null` keeps
  // `terminateManagedProcess` from signalling a real process id.
  function stubSpawnRestart(state) {
    execMock.impl = (cmd, args, opts, cb) => cb(new Error(`no service manager: ${cmd}`))
    return import('../lib/childProcess.js').then(({ spawn }) => {
      spawn.mockReset().mockImplementation(() => {
        state.up = true
        return { pid: null, stderr: { on: () => {} }, on: () => {}, unref: () => {} }
      })
      return spawn
    })
  }

  it('restarts without the launch env it applied earlier', async () => {
    const state = { up: false, probesBeforeStop: 0 }
    stubReachable({ get reachable() { return state.up || state.probesBeforeStop-- > 0 } })
    const spawn = await stubSpawnRestart(state)
    const { restartWithEnv } = await loadManager()
    await restartWithEnv({ OLLAMA_FLASH_ATTENTION: '1' })

    // Model the daemon the tuned start left running, then let the stop take it
    // down: two probes answer "up" (the clear's check and stopServer's), the
    // third answers "gone".
    state.up = false
    state.probesBeforeStop = 2
    const cleared = await restartWithEnv({})

    expect(cleared).toMatchObject({ applied: null, reason: 'restarted-untuned' })
    const [, , options] = spawn.mock.calls[spawn.mock.calls.length - 1]
    expect(options.env.OLLAMA_FLASH_ATTENTION).toBeUndefined()
  })

  it('restarts nothing for a second clear once the daemon is already untuned', async () => {
    const state = { up: false, probesBeforeStop: 0 }
    stubReachable({ get reachable() { return state.up || state.probesBeforeStop-- > 0 } })
    const spawn = await stubSpawnRestart(state)
    const { restartWithEnv } = await loadManager()
    await restartWithEnv({ OLLAMA_FLASH_ATTENTION: '1' })
    state.up = false
    state.probesBeforeStop = 2
    await restartWithEnv({})
    const spawnsBefore = spawn.mock.calls.length

    expect(await restartWithEnv({})).toEqual({ applied: null, reason: 'already-untuned' })
    expect(spawn.mock.calls.length).toBe(spawnsBefore)
  })

  // `launchctl setenv` writes into the launchd domain, which outlives the daemon
  // that read it. Omitting the variable from the next restart is NOT clearing
  // it — every job launched afterwards would still inherit the tuning.
  it('unsets the launchd variables it exported before bouncing a homebrew service', async () => {
    restorePlatform = pinPlatform('darwin')
    stubReachable({ reachable: true })
    const calls = []
    execMock.impl = (cmd, args, opts, cb) => {
      const a = (args || []).join(' ')
      calls.push(`${cmd} ${a}`)
      if (cmd === 'brew' && a === '--version') return cb(null, { stdout: 'Homebrew 4.0.0', stderr: '' })
      if (cmd === 'brew' && a === 'services list') return cb(null, { stdout: 'ollama started testuser plist\n', stderr: '' })
      if (cmd === 'ps') return cb(null, { stdout: '101 /usr/local/bin/ollama serve\n', stderr: '' })
      if (cmd === 'launchctl') return cb(null, { stdout: '', stderr: '' })
      if (cmd === 'brew' && a === 'services restart ollama') return cb(null, { stdout: '', stderr: '' })
      return cb(new Error(`unexpected exec: ${cmd} ${a}`))
    }

    const { restartWithEnv } = await loadManager()
    await restartWithEnv({ OLLAMA_FLASH_ATTENTION: '1', OLLAMA_KV_CACHE_TYPE: 'q4_0' })
    const cleared = await restartWithEnv({})

    expect(cleared).toMatchObject({ applied: null, reason: 'service-restarted-untuned' })
    expect(calls).toContain('launchctl unsetenv OLLAMA_FLASH_ATTENTION')
    expect(calls).toContain('launchctl unsetenv OLLAMA_KV_CACHE_TYPE')
    expect(calls.filter((c) => c === 'brew services restart ollama')).toHaveLength(2)
  })

  // `launchctl setenv` is domain-wide, so a key the previous tuning exported and
  // this one does not name is STILL set. Leaving it there measures the second
  // tuning against half of the first one.
  it('unsets a launchd variable the next tuning stops naming', async () => {
    restorePlatform = pinPlatform('darwin')
    stubReachable({ reachable: true })
    const calls = []
    execMock.impl = brewServiceImpl(calls)

    const { restartWithEnv } = await loadManager()
    await restartWithEnv({ OLLAMA_FLASH_ATTENTION: '1', OLLAMA_KV_CACHE_TYPE: 'q4_0' })
    calls.length = 0
    await restartWithEnv({ OLLAMA_FLASH_ATTENTION: '1' })

    expect(calls).toContain('launchctl unsetenv OLLAMA_KV_CACHE_TYPE')
    expect(calls).not.toContain('launchctl unsetenv OLLAMA_FLASH_ATTENTION')
  })

  // The variables are in the domain the moment `setenv` returns. Recording them
  // only after a successful bounce leaves a failed restart with exported
  // variables nothing knows to clear — and the next untuned run reports
  // "backend defaults" over them.
  it('still clears variables it exported before a failed restart', async () => {
    restorePlatform = pinPlatform('darwin')
    stubReachable({ reachable: true })
    const calls = []
    let restartFails = true
    execMock.impl = (cmd, args, opts, cb) => {
      const a = (args || []).join(' ')
      calls.push(`${cmd} ${a}`)
      if (cmd === 'brew' && a === 'services restart ollama' && restartFails) {
        return cb(Object.assign(new Error('restart failed'), { stderr: 'brew: restart failed' }))
      }
      return brewServiceImpl([])(cmd, args, opts, cb)
    }

    const { restartWithEnv } = await loadManager()
    expect(await restartWithEnv({ OLLAMA_FLASH_ATTENTION: '1' })).toMatchObject({ reason: 'restart-failed' })
    restartFails = false
    calls.length = 0

    expect(await restartWithEnv({})).toMatchObject({ applied: null })
    expect(calls).toContain('launchctl unsetenv OLLAMA_FLASH_ATTENTION')
    // Unsetting the domain is not enough. The variable was in it, so whatever
    // daemon is up inherited it and holds it in its OWN process environment —
    // that one has to be restarted too, or this run measures a tuned daemon and
    // records it as backend defaults.
    expect(calls).toContain('brew services restart ollama')
  })

  // A key PortOS could not set is not PortOS's to unset: the name may belong to
  // a variable the user exported themselves.
  it('does not claim a launchd variable whose setenv failed', async () => {
    restorePlatform = pinPlatform('darwin')
    stubReachable({ reachable: true })
    const calls = []
    execMock.impl = (cmd, args, opts, cb) => {
      const a = (args || []).join(' ')
      calls.push(`${cmd} ${a}`)
      if (cmd === 'launchctl' && a.startsWith('setenv')) return cb(new Error('setenv refused'))
      return brewServiceImpl([])(cmd, args, opts, cb)
    }

    const { restartWithEnv } = await loadManager()
    expect(await restartWithEnv({ OLLAMA_FLASH_ATTENTION: '1' })).toMatchObject({ reason: 'setenv-failed' })
    calls.length = 0

    expect(await restartWithEnv({})).toEqual({ applied: null, reason: 'already-untuned' })
    expect(calls).toEqual([])
  })

  // A daemon PortOS just started carries exactly what it was handed, so a later
  // untuned run has nothing to undo — and must not bounce it (and cold-load the
  // model) to prove it. Same guarantee `llamaServerManager` gives.
  it('drops the baseline when a fresh daemon is started over a tuned one', async () => {
    const state = { up: false, probesBeforeStop: 0 }
    stubReachable({ get reachable() { return state.up || state.probesBeforeStop-- > 0 } })
    const spawn = await stubSpawnRestart(state)
    const { restartWithEnv, startServer, stopServer } = await loadManager()
    await restartWithEnv({ OLLAMA_FLASH_ATTENTION: '1' })

    // The user stops and restarts Ollama themselves — the daemon that comes back
    // was never handed a tuning.
    state.up = false
    state.probesBeforeStop = 1
    await stopServer()
    state.up = false
    await startServer()
    const spawnsBefore = spawn.mock.calls.length

    expect(await restartWithEnv({})).toEqual({ applied: null, reason: 'already-untuned' })
    expect(spawn.mock.calls.length).toBe(spawnsBefore)
  })

  // `stopServer` has three ways to bring the daemon down. A tuning outstanding
  // when it goes down the `pkill` fallback (the daemon was not PortOS-spawned)
  // must drop the baseline just the same, or the next untuned run kills the
  // user's daemon and cold-loads the model to "restore" a tuning already gone.
  it('drops the baseline however the daemon was stopped', async () => {
    const state = { up: false, probesBeforeStop: 0 }
    stubReachable({ get reachable() { return state.up || state.probesBeforeStop-- > 0 } })
    const spawn = await stubSpawnRestart(state)
    const { restartWithEnv, stopServer } = await loadManager()
    await restartWithEnv({ OLLAMA_FLASH_ATTENTION: '1' })

    // The managed-process path fails to take it down, so the pkill fallback does.
    execMock.impl = (cmd, args, opts, cb) => (cmd === 'pkill'
      ? cb(null, { stdout: '', stderr: '' })
      : cb(new Error(`no service manager: ${cmd}`)))
    state.up = false
    state.probesBeforeStop = 1
    expect(await stopServer()).toMatchObject({ success: true })
    const spawnsBefore = spawn.mock.calls.length

    expect(await restartWithEnv({})).toEqual({ applied: null, reason: 'already-untuned' })
    expect(spawn.mock.calls.length).toBe(spawnsBefore)
  })

  // `ensureContextWindow` puts the user's configured agent window on the same
  // OLLAMA_CONTEXT_LENGTH a tuning uses. Tearing the launch env down to nothing
  // in the name of measuring "backend defaults" would silently undo a setting
  // they chose on the LLMs page — the baseline is what the install runs by
  // default, not an empty environment.
  it('restores the pre-tuning env rather than stripping it', async () => {
    const state = { up: false, probesBeforeStop: 0 }
    stubReachable({ get reachable() { return state.up || state.probesBeforeStop-- > 0 } })
    const spawn = await stubSpawnRestart(state)
    const { ensureContextWindow, restartWithEnv } = await loadManager()
    await ensureContextWindow(131072)
    state.up = false
    state.probesBeforeStop = 2
    await restartWithEnv({ OLLAMA_CONTEXT_LENGTH: '131072', OLLAMA_FLASH_ATTENTION: '1' })
    state.up = false
    state.probesBeforeStop = 2

    expect(await restartWithEnv({})).toMatchObject({ applied: null })

    const [, , options] = spawn.mock.calls[spawn.mock.calls.length - 1]
    expect(options.env.OLLAMA_FLASH_ATTENTION).toBeUndefined()
    expect(options.env.OLLAMA_CONTEXT_LENGTH).toBe('131072')
  })

  // A context-window reload (e.g. Claude Code spawn needing numCtx 131072) must
  // compose on top of an active tuning's launch knobs (OLLAMA_FLASH_ATTENTION,
  // OLLAMA_KV_CACHE_TYPE) instead of wiping them, and the tuning's undo
  // bookkeeping must survive so clearLaunchEnv() can restore the untuned state.
  it('preserves an active tuning across ensureContextWindow on a spawned process', async () => {
    const state = { up: false, probesBeforeStop: 0 }
    stubReachable({ get reachable() { return state.up || state.probesBeforeStop-- > 0 } })
    const spawn = await stubSpawnRestart(state)
    const { ensureContextWindow, restartWithEnv } = await loadManager()

    await restartWithEnv({ OLLAMA_FLASH_ATTENTION: '1', OLLAMA_KV_CACHE_TYPE: 'q8_0' })
    state.up = false
    state.probesBeforeStop = 3

    const reload = await ensureContextWindow(131072)
    expect(reload).toMatchObject({ applied: true, reason: 'restarted', contextLength: 131072 })

    const lastSpawn = spawn.mock.calls[spawn.mock.calls.length - 1]
    expect(lastSpawn[2].env.OLLAMA_FLASH_ATTENTION).toBe('1')
    expect(lastSpawn[2].env.OLLAMA_KV_CACHE_TYPE).toBe('q8_0')
    expect(lastSpawn[2].env.OLLAMA_CONTEXT_LENGTH).toBe('131072')

    // Clearing the tuning removes tuning keys and preserves the context window
    state.up = false
    state.probesBeforeStop = 2
    expect(await restartWithEnv({})).toMatchObject({ applied: null })
    const clearedSpawn = spawn.mock.calls[spawn.mock.calls.length - 1]
    expect(clearedSpawn[2].env.OLLAMA_FLASH_ATTENTION).toBeUndefined()
    expect(clearedSpawn[2].env.OLLAMA_KV_CACHE_TYPE).toBeUndefined()
    expect(clearedSpawn[2].env.OLLAMA_CONTEXT_LENGTH).toBe('131072')
  })

  it('preserves an active tuning and its undo bookkeeping across a service context-window reload', async () => {
    restorePlatform = pinPlatform('darwin')
    stubReachable({ reachable: true })
    const calls = []
    execMock.impl = (cmd, args, opts, cb) => {
      const a = (args || []).join(' ')
      calls.push(`${cmd} ${a}`)
      if (cmd === 'brew' && a === '--version') return cb(null, { stdout: 'Homebrew 4.0.0', stderr: '' })
      if (cmd === 'brew' && a === 'services list') return cb(null, { stdout: 'ollama started testuser plist\n', stderr: '' })
      if (cmd === 'ps') return cb(null, { stdout: '101 /usr/local/bin/ollama serve\n', stderr: '' })
      if (cmd === 'launchctl') return cb(null, { stdout: '', stderr: '' })
      if (cmd === 'brew' && a === 'services restart ollama') return cb(null, { stdout: '', stderr: '' })
      return cb(new Error(`unexpected exec: ${cmd} ${a}`))
    }

    const { ensureContextWindow, restartWithEnv } = await loadManager()
    // 1. Apply tuning: flash attention + kv cache quantization
    await restartWithEnv({ OLLAMA_FLASH_ATTENTION: '1', OLLAMA_KV_CACHE_TYPE: 'q8_0' })

    // 2. Context window reload arrives for an agent spawn
    calls.length = 0
    const reloaded = await ensureContextWindow(131072)
    expect(reloaded).toMatchObject({ applied: true, reason: 'service-restarted' })

    // Both tuning knobs and the new context window are passed to the daemon
    expect(calls).toContain('launchctl setenv OLLAMA_FLASH_ATTENTION 1')
    expect(calls).toContain('launchctl setenv OLLAMA_KV_CACHE_TYPE q8_0')
    expect(calls).toContain('launchctl setenv OLLAMA_CONTEXT_LENGTH 131072')
    expect(calls).not.toContain('launchctl unsetenv OLLAMA_FLASH_ATTENTION')
    expect(calls).not.toContain('launchctl unsetenv OLLAMA_KV_CACHE_TYPE')

    // 3. Undo bookkeeping survived: clearing the tuning restores the baseline
    // context window while unsetting the tuning keys
    calls.length = 0
    const cleared = await restartWithEnv({})
    expect(cleared).toMatchObject({ applied: null })
    expect(calls).toContain('launchctl unsetenv OLLAMA_FLASH_ATTENTION')
    expect(calls).toContain('launchctl unsetenv OLLAMA_KV_CACHE_TYPE')
    expect(calls).toContain('launchctl setenv OLLAMA_CONTEXT_LENGTH 131072')
  })

  it('preserves an active tuning when ensureContextWindow starts an offline daemon', async () => {
    const state = { up: false, probesBeforeStop: 0 }
    stubReachable({ get reachable() { return state.up || state.probesBeforeStop-- > 0 } })
    const spawn = await stubSpawnRestart(state)
    const { ensureContextWindow, restartWithEnv } = await loadManager()

    await restartWithEnv({ OLLAMA_FLASH_ATTENTION: '1', OLLAMA_KV_CACHE_TYPE: 'q8_0' })

    // Daemon goes down
    state.up = false
    state.probesBeforeStop = 0

    // Calling ensureContextWindow when the daemon is unreachable should still
    // preserve the tuning knobs and start the daemon with them
    const result = await ensureContextWindow(131072)
    expect(result).toMatchObject({ applied: true, contextLength: 131072 })

    const lastSpawn = spawn.mock.calls[spawn.mock.calls.length - 1]
    expect(lastSpawn[2].env.OLLAMA_FLASH_ATTENTION).toBe('1')
    expect(lastSpawn[2].env.OLLAMA_KV_CACHE_TYPE).toBe('q8_0')
    expect(lastSpawn[2].env.OLLAMA_CONTEXT_LENGTH).toBe('131072')
  })

  // The test above only covers a probe that fails INSIDE the reload:
  // `ensureContextWindow` reads the applied env before it probes, so that call's
  // own failure can never reach it. A probe that failed EARLIER can — a status
  // poll while the daemon is down, or a reload that could not restart it — and
  // the record of what PortOS put in front of Ollama has to outlive that. If it
  // were dropped when the daemon record is, the retry would silently come up
  // untuned and the sweep would file its readings under a tuning that never ran.
  it('preserves the tuning across a reload attempt that failed to restart the daemon', async () => {
    const state = { up: false, probesBeforeStop: 0 }
    stubReachable({ get reachable() { return state.up || state.probesBeforeStop-- > 0 } })
    const spawn = await stubSpawnRestart(state)
    const { ensureContextWindow, restartWithEnv } = await loadManager()

    await restartWithEnv({ OLLAMA_FLASH_ATTENTION: '1', OLLAMA_KV_CACHE_TYPE: 'q8_0' })

    // The daemon goes down and the reload cannot bring it back. The spawn fails
    // outright so the attempt settles immediately rather than on the 12s probe
    // timeout — and the failed probe on the way in is what drops the daemon
    // record while the tuning is still outstanding.
    state.up = false
    spawn.mockImplementation(() => ({
      pid: null,
      stderr: { on: () => {} },
      on: (event, handler) => {
        if (event === 'error') queueMicrotask(() => handler(Object.assign(new Error('spawn ollama ENOENT'), { code: 'ENOENT' })))
      },
      unref: () => {}
    }))
    expect(await ensureContextWindow(131072)).toMatchObject({ applied: false, reason: 'start-failed' })

    // The retry succeeds, and still carries the knobs from before the daemon
    // was lost sight of.
    await stubSpawnRestart(state)
    expect(await ensureContextWindow(131072)).toMatchObject({ applied: true, contextLength: 131072 })
    const lastSpawn = spawn.mock.calls[spawn.mock.calls.length - 1]
    expect(lastSpawn[2].env.OLLAMA_FLASH_ATTENTION).toBe('1')
    expect(lastSpawn[2].env.OLLAMA_KV_CACHE_TYPE).toBe('q8_0')
    expect(lastSpawn[2].env.OLLAMA_CONTEXT_LENGTH).toBe('131072')
  })

  // The domain outlives the daemon, so a stopped Ollama is no reason to leave
  // the variables in it — the next login-launched one would inherit them.
  it('unsets exported variables even when Ollama is already down', async () => {
    restorePlatform = pinPlatform('darwin')
    const state = { reachable: true }
    stubReachable(state)
    const calls = []
    execMock.impl = brewServiceImpl(calls)

    const { restartWithEnv } = await loadManager()
    await restartWithEnv({ OLLAMA_FLASH_ATTENTION: '1' })
    state.reachable = false
    calls.length = 0

    expect(await restartWithEnv({})).toMatchObject({ applied: null, reason: 'not-running' })
    expect(calls).toContain('launchctl unsetenv OLLAMA_FLASH_ATTENTION')
    expect(calls).not.toContain('brew services restart ollama')
  })

  // The knobs only reach Ollama through the process environment, so the whole
  // point is that they land on the child `ollama serve` — not merely that the
  // daemon came back up.
  it('hands the knobs to the daemon it starts when Ollama is down', async () => {
    const state = { reachable: false }
    stubReachable(state)
    const { spawn } = await import('../lib/childProcess.js')
    spawn.mockReset().mockImplementation(() => {
      state.reachable = true
      return { pid: 4242, stderr: { on: () => {} }, on: () => {}, unref: () => {} }
    })

    const { restartWithEnv } = await loadManager()
    const result = await restartWithEnv({ OLLAMA_FLASH_ATTENTION: '1', OLLAMA_KV_CACHE_TYPE: 'q8_0' })

    expect(result).toEqual({ applied: true, reason: 'started' })
    const [, args, options] = spawn.mock.calls[0]
    expect(args).toEqual(['serve'])
    expect(options.env).toMatchObject({ OLLAMA_FLASH_ATTENTION: '1', OLLAMA_KV_CACHE_TYPE: 'q8_0' })
  })

  // Same rule as the context-window path: raising a knob must never cost the
  // user their launch-at-login registration.
  it('restarts a homebrew service in place rather than un-registering it', async () => {
    restorePlatform = pinPlatform('darwin')
    stubReachable({ reachable: true })
    const calls = []
    execMock.impl = (cmd, args, opts, cb) => {
      const a = (args || []).join(' ')
      calls.push(`${cmd} ${a}`)
      if (cmd === 'brew' && a === '--version') return cb(null, { stdout: 'Homebrew 4.0.0', stderr: '' })
      if (cmd === 'brew' && a === 'services list') return cb(null, { stdout: 'ollama started testuser plist\n', stderr: '' })
      if (cmd === 'launchctl') return cb(null, { stdout: '', stderr: '' })
      if (cmd === 'brew' && a === 'services restart ollama') return cb(null, { stdout: '', stderr: '' })
      return cb(new Error(`unexpected exec: ${cmd} ${a}`))
    }

    const { restartWithEnv } = await loadManager()
    const result = await restartWithEnv({ OLLAMA_FLASH_ATTENTION: '1', OLLAMA_KV_CACHE_TYPE: 'q4_0' })

    expect(result).toMatchObject({ applied: true, reason: 'service-restarted' })
    expect(calls).toContain('launchctl setenv OLLAMA_FLASH_ATTENTION 1')
    expect(calls).toContain('launchctl setenv OLLAMA_KV_CACHE_TYPE q4_0')
    expect(calls).toContain('brew services restart ollama')
    expect(calls.some((c) => c.includes('services stop'))).toBe(false)
  })

  // A restart that named no window leaves the daemon on its VRAM auto-pick. The
  // latch has to forget the old process's window, or the next agent spawn is
  // credited with a window nothing is holding.
  it('clears the context latch when the restart did not name a window', async () => {
    restorePlatform = pinPlatform('darwin')
    stubReachable({ reachable: true })
    let restarts = 0
    execMock.impl = (cmd, args, opts, cb) => {
      const a = (args || []).join(' ')
      if (cmd === 'brew' && a === '--version') return cb(null, { stdout: 'Homebrew 4.0.0', stderr: '' })
      if (cmd === 'brew' && a === 'services list') return cb(null, { stdout: 'ollama started testuser plist\n', stderr: '' })
      if (cmd === 'ps') return cb(null, { stdout: '101 /usr/local/bin/ollama serve\n', stderr: '' })
      if (cmd === 'launchctl') return cb(null, { stdout: '', stderr: '' })
      if (cmd === 'brew' && a === 'services restart ollama') { restarts++; return cb(null, { stdout: '', stderr: '' }) }
      return cb(new Error(`unexpected exec: ${cmd} ${a}`))
    }

    const { ensureContextWindow, restartWithEnv } = await loadManager()
    await ensureContextWindow(131072)
    await restartWithEnv({ OLLAMA_FLASH_ATTENTION: '1' })
    // Without the latch clear this returns 'already-applied' and never restarts.
    expect(await ensureContextWindow(131072)).toMatchObject({ applied: true, reason: 'service-restarted' })
    expect(restarts).toBe(3)
  })

  // A sweep measures every model under ONE tuning. Restarting per model would
  // cold-load each one and time the page-in as the model's throughput.
  it('does not restart again for a tuning the live daemon already holds', async () => {
    restorePlatform = pinPlatform('darwin')
    stubReachable({ reachable: true })
    let restarts = 0
    execMock.impl = (cmd, args, opts, cb) => {
      const a = (args || []).join(' ')
      if (cmd === 'brew' && a === '--version') return cb(null, { stdout: 'Homebrew 4.0.0', stderr: '' })
      if (cmd === 'brew' && a === 'services list') return cb(null, { stdout: 'ollama started testuser plist\n', stderr: '' })
      if (cmd === 'ps') return cb(null, { stdout: '101 /usr/local/bin/ollama serve\n', stderr: '' })
      if (cmd === 'launchctl') return cb(null, { stdout: '', stderr: '' })
      if (cmd === 'brew' && a === 'services restart ollama') { restarts++; return cb(null, { stdout: '', stderr: '' }) }
      return cb(new Error(`unexpected exec: ${cmd} ${a}`))
    }

    const { restartWithEnv } = await loadManager()
    const env = { OLLAMA_FLASH_ATTENTION: '1', OLLAMA_KV_CACHE_TYPE: 'q8_0' }
    await restartWithEnv(env)
    const second = await restartWithEnv({ OLLAMA_KV_CACHE_TYPE: 'q8_0', OLLAMA_FLASH_ATTENTION: '1' })

    // `applied: true` — the tuning IS in effect, which is what the caller records.
    expect(second).toEqual({ applied: true, reason: 'already-applied' })
    expect(restarts).toBe(1)
  })

  it('restarts again when the tuning differs by a single knob', async () => {
    restorePlatform = pinPlatform('darwin')
    stubReachable({ reachable: true })
    let restarts = 0
    execMock.impl = (cmd, args, opts, cb) => {
      const a = (args || []).join(' ')
      if (cmd === 'brew' && a === '--version') return cb(null, { stdout: 'Homebrew 4.0.0', stderr: '' })
      if (cmd === 'brew' && a === 'services list') return cb(null, { stdout: 'ollama started testuser plist\n', stderr: '' })
      if (cmd === 'ps') return cb(null, { stdout: '101 /usr/local/bin/ollama serve\n', stderr: '' })
      if (cmd === 'launchctl') return cb(null, { stdout: '', stderr: '' })
      if (cmd === 'brew' && a === 'services restart ollama') { restarts++; return cb(null, { stdout: '', stderr: '' }) }
      return cb(new Error(`unexpected exec: ${cmd} ${a}`))
    }

    const { restartWithEnv } = await loadManager()
    await restartWithEnv({ OLLAMA_KV_CACHE_TYPE: 'q8_0' })
    await restartWithEnv({ OLLAMA_KV_CACHE_TYPE: 'q4_0' })
    expect(restarts).toBe(2)
  })

  // systemd needs root for the equivalent drop-in. Reporting the exact edit beats
  // tearing the unit down to work around it.
  it('refuses a service manager it cannot hand environment to, naming the fix', async () => {
    restorePlatform = pinPlatform('linux')
    stubReachable({ reachable: true })
    execMock.impl = (cmd, args, opts, cb) => {
      const a = (args || []).join(' ')
      if (cmd === 'systemctl' && a === '--version') return cb(null, { stdout: 'systemd 250', stderr: '' })
      if (cmd === 'systemctl' && a.startsWith('is-enabled')) return cb(null, { stdout: 'enabled\n', stderr: '' })
      if (cmd === 'systemctl' && a.startsWith('is-active')) return cb(null, { stdout: 'active\n', stderr: '' })
      return cb(new Error(`unexpected exec: ${cmd} ${a}`))
    }

    const { restartWithEnv } = await loadManager()
    const result = await restartWithEnv({ OLLAMA_FLASH_ATTENTION: '1' })

    expect(result.applied).toBe(false)
    expect(result.reason).toBe('service-managed')
    expect(result.error).toContain('Environment="OLLAMA_FLASH_ATTENTION=1"')
  })
})

describe('ollamaManager context window — launch-at-login daemons', () => {
  let restorePlatform = null
  afterEach(() => { vi.unstubAllGlobals(); restorePlatform?.(); restorePlatform = null })

  function stubPs(models) {
    const bodyFor = (url) => (String(url).endsWith('/api/ps')
      ? { models: typeof models === 'function' ? models() : models }
      : { version: '0.32.13' })
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const body = bodyFor(url)
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }
    }))
  }

  // Reloading a registered service must NEVER route through `brew services stop`
  // / `systemctl disable` — that silently drops the user's launch-at-login
  // registration as a side effect of raising a context window.
  it('restarts a homebrew service in place, carrying the window via launchctl setenv', async () => {
    restorePlatform = pinPlatform('darwin')
    stubPs([{ name: 'a', context_length: 32768 }])
    const calls = []
    execMock.impl = (cmd, args, opts, cb) => {
      const a = (args || []).join(' ')
      calls.push(`${cmd} ${a}`)
      if (cmd === 'brew' && a === '--version') return cb(null, { stdout: 'Homebrew 4.0.0', stderr: '' })
      if (cmd === 'brew' && a === 'services list') return cb(null, { stdout: 'ollama started testuser plist\n', stderr: '' })
      if (cmd === 'launchctl' && a.startsWith('setenv OLLAMA_CONTEXT_LENGTH')) return cb(null, { stdout: '', stderr: '' })
      if (cmd === 'brew' && a === 'services restart ollama') return cb(null, { stdout: '', stderr: '' })
      return cb(new Error(`unexpected exec: ${cmd} ${a}`))
    }

    const { ensureContextWindow } = await loadManager()
    const result = await ensureContextWindow(131072)

    expect(result).toMatchObject({ applied: true, reason: 'service-restarted', contextLength: 131072 })
    expect(calls).toContain('launchctl setenv OLLAMA_CONTEXT_LENGTH 131072')
    expect(calls).toContain('brew services restart ollama')
    expect(calls.some((c) => c.includes('services stop'))).toBe(false)
  })

  it('reloads when the selected model is small even if another resident model is large', async () => {
    restorePlatform = pinPlatform('darwin')
    stubPs([{ name: 'small', context_length: 32768 }, { name: 'large', context_length: 131072 }])
    const calls = []
    execMock.impl = (cmd, args, opts, cb) => {
      const a = (args || []).join(' ')
      calls.push(`${cmd} ${a}`)
      if (cmd === 'brew' && a === '--version') return cb(null, { stdout: 'Homebrew 4.0.0', stderr: '' })
      if (cmd === 'brew' && a === 'services list') return cb(null, { stdout: 'ollama started testuser plist\n', stderr: '' })
      if (cmd === 'launchctl') return cb(null, { stdout: '', stderr: '' })
      if (cmd === 'brew' && a === 'services restart ollama') return cb(null, { stdout: '', stderr: '' })
      return cb(new Error(`unexpected exec: ${cmd} ${a}`))
    }

    const { ensureContextWindow } = await loadManager()
    const result = await ensureContextWindow(65536, 'small')

    expect(result).toMatchObject({ applied: true, reason: 'service-restarted', contextLength: 65536, runtimeContextLength: 32768 })
    expect(calls).toContain('launchctl setenv OLLAMA_CONTEXT_LENGTH 65536')
  })

  // An idle daemon (nothing resident) is the NORMAL state between runs. Skipping
  // it would make `numCtx` a no-op exactly when it matters: the window Ollama
  // picks when the harness loads its model is the VRAM-based default the setting
  // exists to override.
  it('applies the window to an idle daemon rather than waiting for a model to be resident', async () => {
    restorePlatform = pinPlatform('darwin')
    stubPs([])
    const calls = []
    execMock.impl = (cmd, args, opts, cb) => {
      const a = (args || []).join(' ')
      calls.push(`${cmd} ${a}`)
      if (cmd === 'brew' && a === '--version') return cb(null, { stdout: 'Homebrew 4.0.0', stderr: '' })
      if (cmd === 'brew' && a === 'services list') return cb(null, { stdout: 'ollama started testuser plist\n', stderr: '' })
      if (cmd === 'launchctl') return cb(null, { stdout: '', stderr: '' })
      if (cmd === 'brew' && a === 'services restart ollama') return cb(null, { stdout: '', stderr: '' })
      return cb(new Error(`unexpected exec: ${cmd} ${a}`))
    }

    const { ensureContextWindow } = await loadManager()
    const result = await ensureContextWindow(131072)

    expect(result).toMatchObject({ applied: true, reason: 'service-restarted' })
    expect(calls).toContain('launchctl setenv OLLAMA_CONTEXT_LENGTH 131072')
  })

  it('does not reload twice for the same window once it has been handed over', async () => {
    restorePlatform = pinPlatform('darwin')
    let models = [{ name: 'a', context_length: 32768 }]
    stubPs(() => models)
    let restarts = 0
    execMock.impl = (cmd, args, opts, cb) => {
      const a = (args || []).join(' ')
      if (cmd === 'brew' && a === '--version') return cb(null, { stdout: 'Homebrew 4.0.0', stderr: '' })
      if (cmd === 'brew' && a === 'services list') return cb(null, { stdout: 'ollama started testuser plist\n', stderr: '' })
      if (cmd === 'ps') return cb(null, { stdout: '101 /usr/local/bin/ollama serve\n', stderr: '' })
      if (cmd === 'launchctl') return cb(null, { stdout: '', stderr: '' })
      if (cmd === 'brew' && a === 'services restart ollama') { restarts++; return cb(null, { stdout: '', stderr: '' }) }
      return cb(new Error(`unexpected exec: ${cmd} ${a}`))
    }

    const { ensureContextWindow } = await loadManager()
    await ensureContextWindow(131072)
    // Ollama may evict the model immediately after the restart, leaving /api/ps
    // empty. Model absence is not daemon-identity evidence and must not bounce
    // the daemon before every agent spawn.
    models = []
    const second = await ensureContextWindow(131072)

    expect(restarts).toBe(1)
    expect(second).toMatchObject({ applied: false, reason: 'already-applied' })
  })

  it('reapplies the window when the daemon process identity changes', async () => {
    restorePlatform = pinPlatform('darwin')
    let models = [{ name: 'a', context_length: 32768 }]
    const identities = ['101 /usr/local/bin/ollama serve', '202 /usr/local/bin/ollama serve', '303 /usr/local/bin/ollama serve']
    let identityReads = 0
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const body = String(url).endsWith('/api/ps') ? { models } : { version: '0.32.13' }
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }
    }))
    let restarts = 0
    execMock.impl = (cmd, args, opts, cb) => {
      const a = (args || []).join(' ')
      if (cmd === 'brew' && a === '--version') return cb(null, { stdout: 'Homebrew 4.0.0', stderr: '' })
      if (cmd === 'brew' && a === 'services list') return cb(null, { stdout: 'ollama started testuser plist\n', stderr: '' })
      if (cmd === 'ps') {
        const identity = identities[Math.min(identityReads++, identities.length - 1)]
        return cb(null, { stdout: `${identity}\n`, stderr: '' })
      }
      if (cmd === 'launchctl') return cb(null, { stdout: '', stderr: '' })
      if (cmd === 'brew' && a === 'services restart ollama') { restarts++; return cb(null, { stdout: '', stderr: '' }) }
      return cb(new Error(`unexpected exec: ${cmd} ${a}`))
    }

    const { ensureContextWindow } = await loadManager()
    await ensureContextWindow(131072, 'a')
    models = []
    const result = await ensureContextWindow(131072, 'a')

    expect(restarts).toBe(2)
    expect(result).toMatchObject({ applied: true, reason: 'service-restarted' })
  })

  it('reports the systemd drop-in instead of tearing the unit down', async () => {
    restorePlatform = pinPlatform('linux')
    stubPs([{ name: 'a', context_length: 32768 }])
    const calls = []
    execMock.impl = (cmd, args, opts, cb) => {
      const a = (args || []).join(' ')
      calls.push(`${cmd} ${a}`)
      if (cmd === 'systemctl' && a === '--version') return cb(null, { stdout: 'systemd 250', stderr: '' })
      if (cmd === 'systemctl' && a === 'is-active ollama') return cb(null, { stdout: 'active\n', stderr: '' })
      if (cmd === 'systemctl' && a === 'is-enabled ollama') return cb(null, { stdout: 'enabled\n', stderr: '' })
      return cb(new Error(`unexpected exec: ${cmd} ${a}`))
    }

    const { ensureContextWindow } = await loadManager()
    const result = await ensureContextWindow(131072)

    expect(result).toMatchObject({ applied: false, reason: 'service-managed' })
    expect(result.error).toContain('systemctl edit ollama')
    expect(calls.some((c) => c.includes('disable'))).toBe(false)
  })
})

describe('ollamaManager service status cache (homebrew)', () => {
  let restorePlatform = () => {}
  let listCalls
  let listOutput
  let ollamaManager

  beforeEach(async () => {
    vi.useFakeTimers()
    restorePlatform = pinPlatform('darwin')
    listCalls = 0
    listOutput = 'ollama started testuser plist\n'
    execMock.impl = (cmd, args, opts, cb) => {
      const a = (args || []).join(' ')
      if (cmd === 'brew' && a === '--version') return cb(null, { stdout: 'Homebrew 4.0.0', stderr: '' })
      if (cmd === 'brew' && a === 'services list') { listCalls++; return cb(null, { stdout: listOutput, stderr: '' }) }
      if (cmd === 'brew' && a === 'services stop ollama') { listOutput = 'ollama none\n'; return cb(null, { stdout: '', stderr: '' }) }
      return cb(new Error(`unexpected ${cmd} ${a}`))
    }
    ollamaManager = await loadManager()
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED') }))
  })
  afterEach(() => {
    restorePlatform()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    execMock.impl = () => {}
  })

  // The service state is private to getStatus(), which reports it as `service`.
  const serviceStatus = async () => (await ollamaManager.getStatus()).service

  it('spawns brew services list once within the TTL and again after it expires', async () => {
    const [a, b] = await Promise.all([serviceStatus(), serviceStatus()])
    await serviceStatus()
    expect(a.running).toBe(true)
    expect(b).toBe(a)
    expect(listCalls).toBe(1)

    vi.advanceTimersByTime(10_001)
    await serviceStatus()
    expect(listCalls).toBe(2)
  })

  it('drops the cache after stopPersistentService', async () => {
    await serviceStatus()
    expect(listCalls).toBe(1)

    const result = await ollamaManager.stopPersistentService()
    expect(result.service.running).toBe(false)
    expect((await serviceStatus()).running).toBe(false)
  })
})
