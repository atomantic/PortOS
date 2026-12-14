import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawn } from '../../lib/childProcess.js'
import { pinPlatform } from '../../lib/testHelper.js'

vi.mock('../../lib/childProcess.js', async (importOriginal) => ({
  ...await importOriginal(),
  spawn: vi.fn(),
}))
vi.mock('../../lib/commandExists.js', () => ({ commandExists: async () => false }))

const PID = 4242

function stubDaemon({ ready = false, ignoresTerm = false, runnerIgnoresTerm = false } = {}) {
  const child = Object.assign(new EventEmitter(), {
    pid: PID,
    exitCode: null,
    signalCode: null,
    unref: vi.fn(),
  })
  let groupAlive = false
  let reachable = false
  vi.mocked(spawn).mockImplementation(() => {
    groupAlive = true
    reachable = ready
    return child
  })
  vi.stubGlobal('fetch', vi.fn(async () => {
    if (!reachable) throw new Error('ECONNREFUSED')
    return Response.json({ version: '0.24.0' })
  }))

  const signals = []
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    expect(pid).toBe(-PID)
    if (!groupAlive) throw Object.assign(new Error('no such process group'), { code: 'ESRCH' })
    if (signal === 0) return true
    signals.push(signal)
    if (signal === 'SIGTERM' && ignoresTerm) return true
    if (signal === 'SIGKILL' || !runnerIgnoresTerm) groupAlive = false
    if (child.signalCode === null) {
      child.signalCode = signal
      reachable = false
      child.emit('exit', null, signal)
    }
    return true
  })
  return signals
}

describe('Ollama daemon process ownership', () => {
  let restorePlatform

  beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    restorePlatform = pinPlatform('darwin')
  })

  afterEach(() => {
    restorePlatform()
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.mocked(spawn).mockReset()
  })

  it('terminates a detached child before reporting startup timeout', async () => {
    const signals = stubDaemon()
    const { startServer } = await import('./ollamaDaemon.js')
    const starting = startServer()

    await vi.advanceTimersByTimeAsync(11_999)
    expect(signals).toEqual([])
    expect(spawn).toHaveBeenCalledWith('ollama', ['serve'], expect.objectContaining({ detached: true }))
    await vi.advanceTimersByTimeAsync(1)

    await expect(starting).resolves.toEqual({ success: false, running: false, error: 'Ollama did not become reachable' })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(signals).toEqual(['SIGTERM'])
  })

  it.each([
    ['daemon', { ignoresTerm: true }],
    ['runner left by the daemon', { runnerIgnoresTerm: true }],
  ])('waits for SIGKILL escalation when a managed %s ignores SIGTERM', async (_target, behavior) => {
    const signals = stubDaemon({ ready: true, ...behavior })
    const { startServer, stopServer } = await import('./ollamaDaemon.js')
    await expect(startServer()).resolves.toEqual({ success: true, running: true, pid: PID })

    const finished = vi.fn()
    const stopping = stopServer().then(finished)
    await vi.advanceTimersByTimeAsync(1_999)
    expect(signals).toEqual(['SIGTERM'])
    expect(finished).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(101)
    await stopping
    expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
    expect(finished).toHaveBeenCalledWith({ success: true, running: false })
  })
})
