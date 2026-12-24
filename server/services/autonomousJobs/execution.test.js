/**
 * Regression tests for autonomousJobs/execution.js.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { loadJobs, saveJobs } from './store.js'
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
vi.mock('./crud.js', async (importOriginal) => ({
  clearTransientJobStatus: (await importOriginal()).clearTransientJobStatus,
  recordJobExecution: vi.fn(async () => {}),
}))
const resolveJobIncidentsMock = vi.fn(async () => [])
vi.mock('./incidents.js', () => ({ resolveJobIncidents: (...args) => resolveJobIncidentsMock(...args) }))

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

describe('executeShellJob — success and failure recovery state', () => {
  const stale = () => ({
    id: 'job-blocked',
    name: 'Blocked Shell',
    lastStatus: 'blocked_config',
    lastStatusReason: 'missing config',
    lastStatusCode: 'EXAMPLE_CODE',
    unreachableRetryStep: 2,
  })

  beforeEach(() => {
    vi.clearAllMocks()
  })

  const run = async (exitCode, options) => {
    const data = { jobs: [stale()] }
    loadJobs.mockResolvedValueOnce(data)
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.exitCode = null
    child.pid = 1234
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => queueMicrotask(() => child.emit('close', exitCode, null)))
      return child
    })
    await executeShellJob({ id: 'job-blocked', name: 'Blocked Shell', command: 'pm2 jlist' }, options).catch(() => {})
    return data.jobs[0]
  }

  it.each([
    ['manual', { manual: true }],
    ['scheduled', undefined],
  ])('a successful %s run clears stale status, resolving incidents only when manual', async (_, options) => {
    const job = await run(0, options)

    expect(job).not.toHaveProperty('lastStatus')
    expect(job).not.toHaveProperty('lastStatusReason')
    expect(job).not.toHaveProperty('lastStatusCode')
    expect(job).not.toHaveProperty('unreachableRetryStep')
    expect(resolveJobIncidentsMock.mock.calls).toEqual(options ? [['job-blocked']] : [])
  })

  it('a failed manual run keeps the stale status and open incidents', async () => {
    const job = await run(1, { manual: true })

    expect(job).toMatchObject({ lastStatus: 'blocked_config', unreachableRetryStep: 2 })
    expect(resolveJobIncidentsMock).not.toHaveBeenCalled()
  })
})
