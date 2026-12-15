/**
 * Regression tests for autonomousJobs/execution.js.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'events'
import { saveJobs } from './store.js'
import { cosEvents } from '../cos/cosEvents.js'
import { maintenance } from '../../lib/maintenanceAdmission.js'

const spawnMock = vi.fn()

// Partial mock — other modules in this import graph (fileUtils) need the real
// execFile/exec exports at load time.
vi.mock('../../lib/childProcess.js', async (importOriginal) => ({
  ...(await importOriginal()),
  spawn: (...args) => spawnMock(...args),
}))
vi.mock('../../lib/bufferedSpawn.js', async (importOriginal) => ({
  ...(await importOriginal()),
  prepareCliSpawn: vi.fn((command, args) => ({ command, args })),
  killProcessTree: vi.fn(),
}))
vi.mock('./store.js', () => ({
  loadJobs: vi.fn(async () => ({ jobs: [{ id: 'job-enoent', name: 'Missing Binary' }] })),
  saveJobs: vi.fn(async () => {}),
}))
vi.mock('../cos/cosEvents.js', () => ({ cosEvents: { emit: vi.fn() } }))
vi.mock('./crud.js', () => ({ recordJobExecution: vi.fn(async () => {}) }))

const { executeShellJob } = await import('./execution.js')

describe('executeShellJob — pre-spawn error handling', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('settles promptly, persists error, clears/unrefs timer, and releases maintenance slot on pre-spawn ENOENT without close', async () => {
    vi.useFakeTimers()
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')

    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.exitCode = null
    child.pid = undefined
    spawnMock.mockReturnValueOnce(child)

    const result = executeShellJob({ id: 'job-enoent', name: 'Missing Binary', command: 'pm2 jlist' })
    const rejected = expect(result).rejects.toMatchObject({
      code: 'JOB_EXECUTION_FAILED',
      exitCode: -1,
      message: expect.stringContaining('spawn error: spawn pm2 ENOENT'),
    })

    // Allow maintenance.run -> executeShellJobAdmitted to invoke spawn() and attach listeners
    await vi.waitFor(() => {
      expect(spawnMock).toHaveBeenCalledTimes(1)
      expect(child.listenerCount('error')).toBeGreaterThan(0)
    })

    const shellTimeoutTimer = setTimeoutSpy.mock.results.at(-1)?.value
    expect(shellTimeoutTimer).toBeDefined()

    // Emit pre-spawn ENOENT without emitting 'close'
    const enoent = Object.assign(new Error('spawn pm2 ENOENT'), { code: 'ENOENT' })
    child.emit('error', enoent)

    await rejected

    expect(clearTimeoutSpy).toHaveBeenCalledWith(shellTimeoutTimer)
    expect(saveJobs).toHaveBeenCalledExactlyOnceWith({
      jobs: [expect.objectContaining({
        id: 'job-enoent',
        lastExitCode: -1,
        lastResult: 'error',
        lastOutput: expect.stringContaining('spawn pm2 ENOENT'),
      })],
    })
    expect(cosEvents.emit).toHaveBeenCalledExactlyOnceWith('jobs:ran', { id: 'job-enoent', origin: null })
    expect(maintenance.operations().filter(op => op.kind === 'shell-job' && op.resource === 'job-enoent')).toEqual([])
  })
})
