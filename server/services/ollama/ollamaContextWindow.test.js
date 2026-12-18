import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('./ollamaDaemon.js', () => ({
  appliedEnvCopy: vi.fn(() => ({})),
  checkOllamaAvailable: vi.fn(),
  daemonStillLatched: vi.fn(),
  getAppliedContextLength: vi.fn(),
  ollamaRequest: vi.fn(),
  restartWithEnv: vi.fn()
}))

import {
  checkOllamaAvailable,
  daemonStillLatched,
  getAppliedContextLength,
  ollamaRequest,
  restartWithEnv
} from './ollamaDaemon.js'
import { beginOllamaWorkAfterReload, ensureContextWindow } from './ollamaContextWindow.js'

const deferred = () => {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}
const tick = () => new Promise((r) => setTimeout(r, 0))

describe('ensureContextWindow concurrency', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.spyOn(console, 'log').mockImplementation(() => {})
    ollamaRequest.mockResolvedValue({ models: [] })
  })

  it('never overlaps restarts and skips the redundant one once latched', async () => {
    checkOllamaAvailable.mockResolvedValue(true)
    let applied = 0
    getAppliedContextLength.mockImplementation(() => applied)
    daemonStillLatched.mockResolvedValue(true)
    let active = 0
    let maxActive = 0
    const first = deferred()
    restartWithEnv.mockImplementation(async () => {
      active++
      maxActive = Math.max(maxActive, active)
      await first.promise
      applied = 8192
      active--
      return { applied: true, reason: 'restarted' }
    })

    const a = ensureContextWindow(8192)
    const b = ensureContextWindow(8192)
    await tick()
    expect(restartWithEnv).toHaveBeenCalledTimes(1)
    first.resolve()
    const [ra, rb] = await Promise.all([a, b])
    expect(ra.reason).toBe('restarted')
    expect(rb.reason).toBe('already-applied')
    expect(restartWithEnv).toHaveBeenCalledTimes(1)
    expect(maxActive).toBe(1)
  })

  it('holds the reload gate for the stopped-daemon start path', async () => {
    checkOllamaAvailable.mockResolvedValue(false)
    const restart = deferred()
    restartWithEnv.mockImplementation(() => restart.promise)

    const call = ensureContextWindow(8192)
    await tick()
    let started = false
    const work = beginOllamaWorkAfterReload().then((release) => { started = true; return release })
    await tick()
    expect(started).toBe(false)
    restart.resolve({ applied: true, reason: 'started' })
    await call
    ;(await work)()
    expect(started).toBe(true)
  })

  it('a queued caller does not start its restart until the first restart settles', async () => {
    checkOllamaAvailable.mockResolvedValue(true)
    getAppliedContextLength.mockReturnValue(0)
    daemonStillLatched.mockResolvedValue(false)
    const restarts = [deferred(), deferred()]
    let n = 0
    restartWithEnv.mockImplementation(() => restarts[n++].promise)

    const a = ensureContextWindow(8192)
    const b = ensureContextWindow(16384)
    await tick()
    await tick()
    expect(restartWithEnv).toHaveBeenCalledTimes(1)
    restarts[0].resolve({ applied: true })
    await a
    await tick()
    expect(restartWithEnv).toHaveBeenCalledTimes(2)
    restarts[1].resolve({ applied: true })
    expect((await b).contextLength).toBe(16384)
  })
})
