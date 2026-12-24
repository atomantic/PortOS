import { describe, it, expect, beforeEach, vi } from 'vitest'
import { join } from 'node:path'

// This suite owns scheduler time, not settings or credential I/O.
vi.mock('./userTimezone.js', () => ({ getUserTimezone: vi.fn(async () => 'UTC') }))

// Mock modules before import
vi.mock('./cos/cosEvents.js', () => ({
  cosEvents: { emit: vi.fn() }
}))

vi.mock('../lib/fileUtils.js', () => ({
sleep: vi.fn().mockResolvedValue(),
tryReadFile: vi.fn().mockResolvedValue(null),
  // Strict twin (#4115) — `services/settings.js#readSettingsStrict` reads through
  // it, and this factory is exhaustive (no `importActual` spread), so an omitted
  // export is a hard "not defined on the mock" throw. `ok: true, value: null` is
  // the absent-file shape, matching `tryReadFile`'s null above.
  tryReadFileStrict: vi.fn().mockResolvedValue({ ok: true, value: null }),
  readJSONFile: vi.fn(),
  // Strict twin of readJSONFile (#4115). Same exhaustive-factory constraint as
  // tryReadFileStrict above. Left un-stubbed by default (undefined value) to
  // match readJSONFile's bare vi.fn(); tests that need a value set it per case.
  readJSONFileStrict: vi.fn().mockResolvedValue({ ok: true, value: undefined }),
  ensureDir: vi.fn().mockResolvedValue(),
  atomicWrite: vi.fn().mockResolvedValue(),
  safeJSONParse: (raw, fallback) => { try { return JSON.parse(raw) } catch { return fallback } },
  PATHS: { cos: '/mock/data/cos', digitalTwin: '/mock/data/digital-twin', data: '/mock/data', root: '/mock/root' },
  // github.js builds its repository cache with createCachedStore at module load; an inert store keeps this suite off real IO.
  createCachedStore: () => ({
    load: async () => ({ repos: {}, secrets: {} }),
    save: async (data) => data,
    mutate: async (fn) => { const data = { repos: {}, secrets: {} }; return (await fn(data)) ?? data; },
    invalidateCache: () => {},
  }),
  HOUR: 60 * 60 * 1000,
  DAY: 24 * 60 * 60 * 1000
}))

vi.mock('node:fs/promises', () => ({
  writeFile: vi.fn().mockResolvedValue(),
  readFile: vi.fn().mockResolvedValue('{}'),
  rename: vi.fn().mockResolvedValue(),
  readdir: vi.fn().mockResolvedValue([]),
  stat: vi.fn().mockResolvedValue({ isDirectory: () => false, mtimeMs: 0 }),
  rm: vi.fn().mockResolvedValue()
}))

vi.mock('node:fs', () => ({
  existsSync: vi.fn().mockReturnValue(false)
}))

// The sentinel sweep in agentDataCleanup lists apps through getAllApps. Mock that
// boundary with a successful inventory so ordinary cleanup cases never reach the
// production catch (which turns a failed list into [] and hides the mock gap).
vi.mock('./apps.js', () => ({ getAllApps: vi.fn(async () => []) }))

vi.mock('./retirementAppScope.js', () => ({ resolveRetirementApp: vi.fn(async () => ({ app: { id: 'app-1', repoPath: '/mock/root' } })) }))

vi.mock('./worktreeManager.js', () => ({
  reapMergedWorktrees: vi.fn().mockResolvedValue({ reaped: [] }),
  cleanupOrphanedWorktrees: vi.fn().mockResolvedValue(0)
}))

// The daily job's merged-branch retirement (#17377). Mocked at the entry point:
// branchReconcile.retirement.test.js pins the holds behind retireMergedCheckouts itself.
vi.mock('./branchReconcile.js', async () => ({
  buildActiveOwnerIds: (await vi.importActual('./branchRetirementDecision.js')).buildActiveOwnerIds,
  retireMergedCheckouts: vi.fn(async () => ({ cleaned: [], skipped: [], inFlight: [] }))
}))
vi.mock('./cos/cosClaimOwnershipState.js', () => ({ readClaimOwnershipAgents: vi.fn(async () => []) }))
vi.mock('./mergeQueue.js', () => ({ readPendingMergePrs: (app) => app.pendingMergePrs }))

vi.mock('./cos/cosAgentRepository.js', () => ({ listStoredAgentStatuses: vi.fn(async () => []) }))
vi.mock('./agent/agentState.js', () => ({
  getActiveAgentIds: vi.fn().mockReturnValue([])
}))

vi.mock('./autobiography.js', () => ({
  checkAndPrompt: vi.fn().mockResolvedValue({ prompted: true, prompt: { id: 'test-1', text: 'test' } })
}))

// Import after mocks
import { computeNextJobRun } from './autonomousJobs/scheduler.js'
import { ON_DEMAND_INTERVAL, resolveIntervalMs } from '../lib/autonomousJobIntervals.js'
import {
  agentDataCleanup,
  getAllJobs,
  getJob,
  createJob,
  updateJob,
  deleteJob,
  recordJobExecution,
  toggleJob,
  generateTaskFromJob,
  getJobStats,
  INTERVAL_OPTIONS,
  isScriptJob,
  executeScriptJob,
  initJobs
} from './autonomousJobs.js'
import { readJSONFile, atomicWrite, PATHS } from '../lib/fileUtils.js'
import { JOBS_FILE } from './autonomousJobs/constants.js'
import { getJobNotepad } from './autonomousJobs/notepad.js'
import { listStoredAgentStatuses } from './cos/cosAgentRepository.js'
import { cosEvents } from './cos/cosEvents.js'
import { checkAndPrompt } from './autobiography.js'
import { reapMergedWorktrees, cleanupOrphanedWorktrees } from './worktreeManager.js'
import { getActiveAgentIds } from './agent/agentState.js'
import { retireMergedCheckouts } from './branchReconcile.js'
import { readClaimOwnershipAgents } from './cos/cosClaimOwnershipState.js'
import { resolveRetirementApp } from './retirementAppScope.js'

describe('autonomousJobs', () => {
  const mockJobsData = {
    version: 1,
    lastUpdated: '2025-01-01T00:00:00.000Z',
    jobs: [
      {
        id: 'job-test-1',
        name: 'Test Job',
        description: 'A test job',
        category: 'test',
        interval: 'daily',
        intervalMs: 86400000,
        enabled: true,
        priority: 'MEDIUM',
        autonomyLevel: 'manager',
        promptTemplate: 'Do the test thing',
        lastRun: null,
        runCount: 0,
        createdAt: '2025-01-01T00:00:00.000Z',
        updatedAt: '2025-01-01T00:00:00.000Z'
      }
    ]
  }

  beforeEach(() => {
    vi.clearAllMocks()
    readJSONFile.mockResolvedValue(JSON.parse(JSON.stringify(mockJobsData)))
  })

  describe('generateTaskFromJob', () => {
    it('returns correct task structure with metadata', async () => {
      const job = mockJobsData.jobs[0]
      const task = await generateTaskFromJob(job)

      expect(task).toMatchObject({
        priority: job.priority,
        metadata: {
          autonomousJob: true,
          jobId: job.id,
          jobName: job.name,
          jobCategory: job.category,
          autonomyLevel: job.autonomyLevel
        },
        taskType: 'internal'
      })
      expect(task.id).toContain(job.id)
      expect(task.description).toBeTruthy()
      expect(task.metadata.prompt).toBe('Do the test thing')
    })

    it('stores a multiline generated body in metadata.prompt and keeps the row summary one-line', async () => {
      const task = await generateTaskFromJob({
        ...mockJobsData.jobs[0],
        promptTemplate: 'Review the app\n\n## Context\nUse the configured inputs.',
      })
      expect(task.description).toBe('Review the app')
      expect(task.metadata.prompt).toBe('Review the app\n\n## Context\nUse the configured inputs.')
    })

    it('preserves a legacy autonomy level in generated metadata', async () => {
      const yoloJob = {
        ...mockJobsData.jobs[0],
        autonomyLevel: 'yolo'
      }

      const task = await generateTaskFromJob(yoloJob)

      expect(task).not.toHaveProperty('autoApprove')
      expect(task.metadata.autonomyLevel).toBe('yolo')
    })

    it('omits app + git options when job has no appId/taskMetadata', async () => {
      const task = await generateTaskFromJob(mockJobsData.jobs[0])
      expect(task.metadata.app).toBeUndefined()
      expect(task.metadata.useWorktree).toBeUndefined()
      expect(task.metadata.openPR).toBeUndefined()
      expect(task.metadata.simplify).toBeUndefined()
    })

    it('app-scoped job sets metadata.app and forwards git options', async () => {
      const appJob = {
        ...mockJobsData.jobs[0],
        appId: 'app-xyz',
        taskMetadata: { useWorktree: true, openPR: true, simplify: false }
      }
      const task = await generateTaskFromJob(appJob)
      expect(task.metadata.app).toBe('app-xyz')
      expect(task.metadata.useWorktree).toBe(true)
      expect(task.metadata.openPR).toBe(true)
      expect(task.metadata.simplify).toBe(false)
    })

    it('forwards providerId/model into metadata.provider/metadata.model', async () => {
      const job = { ...mockJobsData.jobs[0], providerId: 'anthropic', model: 'claude-opus-4-8' }
      const task = await generateTaskFromJob(job)
      expect(task.metadata.provider).toBe('anthropic')
      expect(task.metadata.model).toBe('claude-opus-4-8')
    })

    it('omits provider/model when job has no override', async () => {
      const task = await generateTaskFromJob(mockJobsData.jobs[0])
      expect(task.metadata.provider).toBeUndefined()
      expect(task.metadata.model).toBeUndefined()
    })

    it('forwards effort into metadata.effort', async () => {
      const job = { ...mockJobsData.jobs[0], providerId: 'claude-code', effort: 'max' }
      const task = await generateTaskFromJob(job)
      expect(task.metadata.effort).toBe('max')
    })

    it('omits effort when job has no override', async () => {
      const task = await generateTaskFromJob(mockJobsData.jobs[0])
      expect(task.metadata.effort).toBeUndefined()
    })

    it('appends the configuration form values to the dispatched prompt', async () => {
      const task = await generateTaskFromJob({
        ...mockJobsData.jobs[0],
        formFields: [
          { key: 'subject', label: 'Subject', type: 'text' },
          { key: 'skipped', label: 'Skipped', type: 'text' },
        ],
        formValues: { subject: 'tides', skipped: '' },
      })
      expect(task.metadata.prompt).toContain('Do the test thing')
      expect(task.metadata.prompt).toContain('## Run configuration')
      expect(task.metadata.prompt).toContain('- Subject: tides')
      // A blank field must not reach the agent as an empty parameter.
      expect(task.metadata.prompt).not.toContain('Skipped')
      // The row summary is still the prompt's first line, not the appended block.
      expect(task.description).toBe('Do the test thing')
    })

    it('leaves the prompt untouched when the job declares no configuration form', async () => {
      const task = await generateTaskFromJob(mockJobsData.jobs[0])
      expect(task.metadata.prompt).toBe('Do the test thing')
    })
  })

  describe('createJob with resolveIntervalMs', () => {
    it('hourly interval produces correct intervalMs', async () => {
      const jobData = {
        name: 'Hourly Job',
        interval: 'hourly',
        promptTemplate: 'Do hourly thing'
      }

      const job = await createJob(jobData)

      expect(job.intervalMs).toBe(60 * 60 * 1000)
      expect(job.interval).toBe('hourly')
    })

    it('daily interval produces correct intervalMs', async () => {
      const jobData = {
        name: 'Daily Job',
        interval: 'daily',
        promptTemplate: 'Do daily thing'
      }

      const job = await createJob(jobData)

      expect(job.intervalMs).toBe(24 * 60 * 60 * 1000)
      expect(job.interval).toBe('daily')
    })

    it('weekly interval produces correct intervalMs', async () => {
      const jobData = {
        name: 'Weekly Job',
        interval: 'weekly',
        promptTemplate: 'Do weekly thing'
      }

      const job = await createJob(jobData)

      expect(job.intervalMs).toBe(7 * 24 * 60 * 60 * 1000)
      expect(job.interval).toBe('weekly')
    })

    it('every-2-hours interval produces correct intervalMs', async () => {
      const jobData = {
        name: 'Bi-Hourly Job',
        interval: 'every-2-hours',
        promptTemplate: 'Do bi-hourly thing'
      }

      const job = await createJob(jobData)

      expect(job.intervalMs).toBe(2 * 60 * 60 * 1000)
      expect(job.interval).toBe('every-2-hours')
    })
  })

  // #6375 — the on-demand cadence. Its whole contract is negative (never fires
  // on a clock) and it is enforced in three separate places, so each is pinned.
  describe('on-demand cadence (#6375)', () => {
    const onDemandJob = (overrides = {}) => ({
      ...mockJobsData.jobs[0],
      id: 'job-on-demand',
      interval: ON_DEMAND_INTERVAL,
      intervalMs: null,
      enabled: true,
      ...overrides
    })

    it('resolveIntervalMs returns the no-interval sentinel, not DAY and not NaN', () => {
      const resolved = resolveIntervalMs(ON_DEMAND_INTERVAL)
      expect(resolved).toBeNull()
      expect(resolved).not.toBe(24 * 60 * 60 * 1000)
      expect(Number.isNaN(resolved)).toBe(false)
    })

    it('does not fall through to DAY for a cadence outside the vocabulary', () => {
      // The old `default: return DAY` silently rescheduled a typo'd cadence daily.
      expect(resolveIntervalMs('dailyy')).toBeNull()
    })

    it('computeNextJobRun returns null rather than an Invalid Date', () => {
      const next = computeNextJobRun(onDemandJob({ lastRun: '2025-01-01T00:00:00.000Z' }), 'UTC')
      expect(next).toBeNull()
      // The regression this closes: lastRun + null === lastRun, a finite past
      // timestamp that reads as permanently overdue.
      expect(next).not.toBe(Date.parse('2025-01-01T00:00:00.000Z'))
    })

    it('createJob stores the sentinel and drops a pinned time-of-day', async () => {
      const job = await createJob({
        name: 'Manual only',
        interval: ON_DEMAND_INTERVAL,
        scheduledTime: '09:00',
        promptTemplate: 'Only when asked'
      })

      expect(job.interval).toBe(ON_DEMAND_INTERVAL)
      expect(job.intervalMs).toBeNull()
      expect(job.scheduledTime).toBeNull()
    })

    it('updateJob switching an existing recurring job to on-demand clears its interval', async () => {
      const updated = await updateJob('job-test-1', { interval: ON_DEMAND_INTERVAL })

      expect(updated.interval).toBe(ON_DEMAND_INTERVAL)
      expect(updated.intervalMs).toBeNull()
    })

    it('updateJob keeps the canonical intervalMs when a duration is sent without a cadence', async () => {
      // `intervalMs` alone must not override a non-custom cadence's canonical duration.
      const updated = await updateJob('job-test-1', { intervalMs: 60000 })

      expect(updated.interval).toBe('daily')
      expect(updated.intervalMs).toBe(24 * 60 * 60 * 1000)
    })

    it('updateJob drops a scheduledTime sent to an on-demand job without a cadence', async () => {
      readJSONFile.mockResolvedValue({
        ...JSON.parse(JSON.stringify(mockJobsData)),
        jobs: [{ ...mockJobsData.jobs[0], interval: ON_DEMAND_INTERVAL, intervalMs: null, scheduledTime: null }]
      })

      const updated = await updateJob('job-test-1', { scheduledTime: '09:00' })

      expect(updated.interval).toBe(ON_DEMAND_INTERVAL)
      expect(updated.scheduledTime).toBeNull()
    })

    it('updateJob keeps a stored custom duration when only a new one is not sent', async () => {
      readJSONFile.mockResolvedValue({
        ...JSON.parse(JSON.stringify(mockJobsData)),
        jobs: [{ ...mockJobsData.jobs[0], interval: 'custom', intervalMs: 90_000 }]
      })

      const updated = await updateJob('job-test-1', { name: 'Renamed' })
      expect(updated.intervalMs).toBe(90_000)

      const resized = await updateJob('job-test-1', { intervalMs: 120_000 })
      expect(resized.intervalMs).toBe(120_000)
    })

    it('every recurring cadence still round-trips to a finite interval', async () => {
      for (const opt of INTERVAL_OPTIONS.filter(o => o.value !== ON_DEMAND_INTERVAL)) {
        const job = await createJob({ name: opt.value, interval: opt.value, promptTemplate: 'x' })
        expect(job.interval, opt.value).toBe(opt.value)
        expect(job.intervalMs, opt.value).toBe(opt.ms)
      }
      const custom = await createJob({ name: 'custom', interval: 'custom', intervalMs: 90_000, promptTemplate: 'x' })
      expect(custom.intervalMs).toBe(90_000)
    })
  })

  describe('INTERVAL_OPTIONS', () => {
    it('has expected options', () => {
      expect(INTERVAL_OPTIONS).toContainEqual({
        value: 'hourly',
        label: 'Every Hour',
        ms: 60 * 60 * 1000
      })

      expect(INTERVAL_OPTIONS).toContainEqual({
        value: 'daily',
        label: 'Daily',
        ms: 24 * 60 * 60 * 1000
      })

      expect(INTERVAL_OPTIONS).toContainEqual({
        value: 'weekly',
        label: 'Weekly',
        ms: 7 * 24 * 60 * 60 * 1000
      })

      expect(INTERVAL_OPTIONS.length).toBeGreaterThan(3)
    })
  })

  describe('mergeWithDefaults (tested indirectly via loadJobs)', () => {
    it('missing default jobs get added', async () => {
      readJSONFile.mockResolvedValueOnce({
        version: 1,
        lastUpdated: '2025-01-01T00:00:00.000Z',
        jobs: [
          {
            id: 'job-custom-only',
            name: 'Custom Job',
            description: 'Only custom job',
            category: 'custom',
            interval: 'daily',
            intervalMs: 86400000,
            enabled: false,
            priority: 'MEDIUM',
            autonomyLevel: 'manager',
            promptTemplate: 'Custom work',
            lastRun: null,
            runCount: 0,
            createdAt: '2025-01-01T00:00:00.000Z',
            updatedAt: '2025-01-01T00:00:00.000Z'
          }
        ]
      })

      const jobs = await getAllJobs()

      expect(jobs.length).toBeGreaterThan(1)
      expect(jobs.find(j => j.id === 'job-custom-only')).toBeDefined()
      expect(jobs.find(j => j.id === 'job-github-repo-maintenance')).toBeDefined()
      expect(jobs.find(j => j.id === 'job-wiki-maintenance')).toBeDefined()
    })

    it('drops a stored job whose integration was removed', async () => {
      readJSONFile.mockResolvedValueOnce({
        version: 1,
        lastUpdated: '2025-01-01T00:00:00.000Z',
        jobs: [{
          id: 'job-moltworld-exploration',
          name: 'Moltworld Exploration',
          category: 'moltworld-exploration',
          interval: 'daily',
          intervalMs: 86400000,
          enabled: true,
          priority: 'LOW',
          type: 'script',
          scriptHandler: 'moltworld-exploration'
        }]
      })

      const jobs = await getAllJobs()

      expect(jobs.find(j => j.id === 'job-moltworld-exploration')).toBeUndefined()
      expect(jobs.find(j => j.id === 'job-github-repo-maintenance')).toBeDefined()
    })

    it('drops stored copies of the jobs retired in #25790 and keeps custom jobs', async () => {
      const retired = ['job-self-diagnostics', 'job-portos-claim-workflow-audit', 'job-brain-parity-sweep', 'job-jira-app-maintenance', 'job-jira-ticket-implementation']
      readJSONFile.mockResolvedValue({
        version: 1,
        lastUpdated: '2025-01-01T00:00:00.000Z',
        jobs: [
          ...retired.map(id => ({ id, name: id, category: 'retired', interval: 'daily', intervalMs: 86400000, enabled: true, priority: 'LOW', type: 'script', scriptHandler: id })),
          { id: 'job-custom-keep', name: 'Custom keep', category: 'custom', interval: 'daily', intervalMs: 86400000, enabled: true, priority: 'LOW', type: 'agent', promptTemplate: 'mine' }
        ]
      })

      const jobs = await getAllJobs()

      for (const id of retired) expect(jobs.find(j => j.id === id), id).toBeUndefined()
      expect(jobs.map(j => j.id)).toEqual(expect.arrayContaining(['job-custom-keep', 'job-eidoverse-projection']))
      expect(jobs.find(j => j.id === 'job-eidoverse-projection')).toBeDefined()
    })

    it('user-edited fields on a built-in job are NOT overwritten on restart', async () => {
      readJSONFile.mockResolvedValue({
        version: 1,
        lastUpdated: '2025-01-01T00:00:00.000Z',
        jobs: [
          {
            id: 'job-datadog-error-monitor',
            name: 'DataDog Error Monitor',
            description: 'Old description',
            category: 'datadog-error-monitor',
            interval: 'weekly',
            intervalMs: 7 * 24 * 60 * 60 * 1000,
            scheduledTime: '09:00',
            enabled: true,
            priority: 'LOW',
            autonomyLevel: 'manager',
            promptTemplate: 'My custom Datadog prompt',
            lastRun: '2025-01-02T00:00:00.000Z',
            runCount: 7,
            createdAt: '2025-01-01T00:00:00.000Z',
            updatedAt: '2025-01-01T00:00:00.000Z'
          }
        ]
      })

      const jobs = await getAllJobs()
      const datadog = jobs.find(j => j.id === 'job-datadog-error-monitor')

      // User-edited additive fields must be preserved
      expect(datadog.scheduledTime).toBe('09:00')
      expect(datadog.interval).toBe('weekly')
      expect(datadog.priority).toBe('LOW')
      expect(datadog.promptTemplate).toBe('My custom Datadog prompt')
      // Runtime state not touched
      expect(datadog.enabled).toBe(true)
      expect(datadog.lastRun).toBe('2025-01-02T00:00:00.000Z')
      expect(datadog.runCount).toBe(7)
    })

    it('a new field missing on an existing job IS populated from defaults', async () => {
      readJSONFile.mockResolvedValue({
        version: 1,
        lastUpdated: '2025-01-01T00:00:00.000Z',
        jobs: [
          {
            id: 'job-datadog-error-monitor',
            name: 'DataDog Error Monitor',
            // intentionally omit scheduledTime to simulate an older stored record
            category: 'datadog-error-monitor',
            interval: 'daily',
            intervalMs: 86400000,
            enabled: false,
            priority: 'MEDIUM',
            autonomyLevel: 'manager',
            promptTemplate: 'My custom Datadog prompt',
            lastRun: null,
            runCount: 0,
            createdAt: '2025-01-01T00:00:00.000Z',
            updatedAt: '2025-01-01T00:00:00.000Z'
          }
        ]
      })

      const jobs = await getAllJobs()
      const datadog = jobs.find(j => j.id === 'job-datadog-error-monitor')

      // Missing field should be filled in from the default
      expect(datadog.scheduledTime).toBe('08:00')
      // Existing user-set fields remain untouched
      expect(datadog.promptTemplate).toBe('My custom Datadog prompt')
    })

    it('structural field changes (type/scriptHandler) ARE synced regardless of stored value', async () => {
      readJSONFile.mockResolvedValue({
        version: 1,
        lastUpdated: '2025-01-01T00:00:00.000Z',
        jobs: [
          {
            id: 'job-agent-data-cleanup',
            name: 'Agent Data Cleanup',
            description: 'Cleans up old agent data',
            category: 'maintenance',
            interval: 'daily',
            intervalMs: 86400000,
            enabled: false,
            priority: 'LOW',
            autonomyLevel: 'manager',
            promptTemplate: 'Clean up agent data',
            type: 'script',
            scriptHandler: 'STALE_HANDLER', // stale value — should be overwritten
            lastRun: null,
            runCount: 0,
            createdAt: '2025-01-01T00:00:00.000Z',
            updatedAt: '2025-01-01T00:00:00.000Z'
          }
        ]
      })

      const jobs = await getAllJobs()
      const cleanup = jobs.find(j => j.id === 'job-agent-data-cleanup')

      // Structural field must be corrected to the shipped value
      expect(cleanup.scriptHandler).toBe('agent-data-cleanup')
      expect(cleanup.type).toBe('script')
    })

    it('shipped default update reaches an untouched built-in job', async () => {
      // Existing job has scheduledTime matching its shipped snapshot → untouched
      readJSONFile.mockResolvedValue({
        version: 1,
        lastUpdated: '2025-01-01T00:00:00.000Z',
        jobs: [
          {
            id: 'job-datadog-error-monitor',
            name: 'DataDog Error Monitor',
            description: 'Monitors errors',
            category: 'datadog-error-monitor',
            interval: 'daily',
            intervalMs: 86400000,
            scheduledTime: '06:00',
            enabled: false,
            priority: 'MEDIUM',
            autonomyLevel: 'manager',
            promptTemplate: 'Default datadog prompt',
            lastRun: null,
            runCount: 0,
            createdAt: '2025-01-01T00:00:00.000Z',
            updatedAt: '2025-01-01T00:00:00.000Z',
            // Snapshot says '06:00' was the previously shipped value
            _shippedDefaults: { scheduledTime: '06:00' }
          }
        ]
      })

      const jobs = await getAllJobs()
      const datadog = jobs.find(j => j.id === 'job-datadog-error-monitor')

      // The current DEFAULT_JOBS ships scheduledTime '08:00' for datadog-error-monitor.
      // Since existing matches snapshot ('06:00' === '06:00') and differs from new default,
      // the value should be updated to the new shipped default.
      expect(datadog.scheduledTime).toBe('08:00')
      expect(datadog._shippedDefaults.scheduledTime).toBe('08:00')
    })

    it('user customization is preserved when snapshot differs from stored value', async () => {
      // User changed scheduledTime to '09:00' but snapshot records '06:00' as the shipped value
      readJSONFile.mockResolvedValue({
        version: 1,
        lastUpdated: '2025-01-01T00:00:00.000Z',
        jobs: [
          {
            id: 'job-datadog-error-monitor',
            name: 'DataDog Error Monitor',
            description: 'Monitors errors',
            category: 'datadog-error-monitor',
            interval: 'daily',
            intervalMs: 86400000,
            scheduledTime: '09:00',
            enabled: false,
            priority: 'MEDIUM',
            autonomyLevel: 'manager',
            promptTemplate: 'Default datadog prompt',
            lastRun: null,
            runCount: 0,
            createdAt: '2025-01-01T00:00:00.000Z',
            updatedAt: '2025-01-01T00:00:00.000Z',
            // Snapshot says '06:00' — user edited to '09:00'
            _shippedDefaults: { scheduledTime: '06:00' }
          }
        ]
      })

      const jobs = await getAllJobs()
      const datadog = jobs.find(j => j.id === 'job-datadog-error-monitor')

      // User's '09:00' must be preserved; snapshot stays '06:00'
      expect(datadog.scheduledTime).toBe('09:00')
      expect(datadog._shippedDefaults.scheduledTime).toBe('06:00')
    })

    it('pre-snapshot job bootstraps _shippedDefaults but preserves value', async () => {
      // Existing job has scheduledTime but NO _shippedDefaults at all
      readJSONFile.mockResolvedValue({
        version: 1,
        lastUpdated: '2025-01-01T00:00:00.000Z',
        jobs: [
          {
            id: 'job-datadog-error-monitor',
            name: 'DataDog Error Monitor',
            description: 'Monitors errors',
            category: 'datadog-error-monitor',
            interval: 'daily',
            intervalMs: 86400000,
            scheduledTime: '06:00',
            enabled: false,
            priority: 'MEDIUM',
            autonomyLevel: 'manager',
            promptTemplate: 'Default datadog prompt',
            lastRun: null,
            runCount: 0,
            createdAt: '2025-01-01T00:00:00.000Z',
            updatedAt: '2025-01-01T00:00:00.000Z'
            // No _shippedDefaults — this job predates the mechanism
          }
        ]
      })

      const jobs = await getAllJobs()
      const datadog = jobs.find(j => j.id === 'job-datadog-error-monitor')

      // Value is preserved (conservative — can't tell if user edited or if it's old shipped)
      expect(datadog.scheduledTime).toBe('06:00')
      // Snapshot is bootstrapped to the CURRENT shipped default so next release can compare
      expect(datadog._shippedDefaults).toBeDefined()
      expect(datadog._shippedDefaults.scheduledTime).toBe('08:00')
    })

    it('new additive field on existing job is populated and snapshot set', async () => {
      // Existing job has no priority field (simulates an old record missing a new field)
      readJSONFile.mockResolvedValue({
        version: 1,
        lastUpdated: '2025-01-01T00:00:00.000Z',
        jobs: [
          {
            id: 'job-datadog-error-monitor',
            name: 'DataDog Error Monitor',
            description: 'Monitors errors',
            category: 'datadog-error-monitor',
            interval: 'daily',
            intervalMs: 86400000,
            enabled: false,
            autonomyLevel: 'manager',
            promptTemplate: 'Default datadog prompt',
            lastRun: null,
            runCount: 0,
            createdAt: '2025-01-01T00:00:00.000Z',
            updatedAt: '2025-01-01T00:00:00.000Z',
            _shippedDefaults: {}
            // No priority field — should be added from default
          }
        ]
      })

      const jobs = await getAllJobs()
      const datadog = jobs.find(j => j.id === 'job-datadog-error-monitor')

      // Missing field gets populated from default
      expect(datadog.priority).toBe('MEDIUM')
      // Snapshot is set so future changes can be detected
      expect(datadog._shippedDefaults.priority).toBe('MEDIUM')
    })
  })

  describe('initJobs save-gating', () => {
    it('persists when shipped-default update reaches an untouched built-in job', async () => {
      // Job has scheduledTime matching snapshot → untouched, default ships new value → dirty
      readJSONFile.mockResolvedValue({
        version: 1,
        lastUpdated: '2025-01-01T00:00:00.000Z',
        jobs: [
          {
            id: 'job-datadog-error-monitor',
            name: 'DataDog Error Monitor',
            description: 'Monitors errors',
            category: 'datadog-error-monitor',
            interval: 'daily',
            intervalMs: 86400000,
            scheduledTime: '06:00',
            enabled: false,
            priority: 'MEDIUM',
            autonomyLevel: 'manager',
            promptTemplate: 'Default datadog prompt',
            lastRun: null,
            runCount: 0,
            createdAt: '2025-01-01T00:00:00.000Z',
            updatedAt: '2025-01-01T00:00:00.000Z',
            _shippedDefaults: { scheduledTime: '06:00' }
          }
        ]
      })

      atomicWrite.mockClear()
      const data = await initJobs()

      // The in-memory value is updated to the new shipped default
      const datadog = data.jobs.find(j => j.id === 'job-datadog-error-monitor')
      expect(datadog.scheduledTime).toBe('08:00')
      expect(datadog._shippedDefaults.scheduledTime).toBe('08:00')

      // The updated data was persisted to disk
      expect(atomicWrite).toHaveBeenCalled()
      const [, savedData] = atomicWrite.mock.calls[0]
      const savedDatadog = savedData.jobs.find(j => j.id === 'job-datadog-error-monitor')
      expect(savedDatadog.scheduledTime).toBe('08:00')
      expect(savedDatadog._shippedDefaults.scheduledTime).toBe('08:00')
    })

    it('does not persist when no changes are needed', async () => {
      // Construct a payload that exactly matches all shipped defaults so mergeWithDefaults is a no-op.
      // Use an unrecognized ID so it gets added as a new job — but then use a second call
      // to simulate a restart where nothing changed.
      // Simplest approach: provide a data set where all existing jobs already match defaults exactly.
      readJSONFile.mockResolvedValue({
        version: 1,
        lastUpdated: '2025-01-01T00:00:00.000Z',
        jobs: [] // no existing jobs; only new ones will be added (dirty = true on first call)
      })

      // First call seeds defaults → dirty, saves
      atomicWrite.mockClear()
      await initJobs()
      const firstSaveCount = atomicWrite.mock.calls.length
      expect(firstSaveCount).toBeGreaterThan(0)

      // Second call with the same data that was just "saved" — nothing changed
      // Simulate the re-read returning the exact same merged data (all snapshots bootstrapped)
      const savedData = atomicWrite.mock.calls[0][1]
      readJSONFile.mockResolvedValue(JSON.parse(JSON.stringify(savedData)))

      atomicWrite.mockClear()
      await initJobs()

      // No further saves needed — data is already up to date
      expect(atomicWrite).not.toHaveBeenCalled()
    })

    it('persists when user-edited field leaves snapshot intact on a different field', async () => {
      // User changed scheduledTime (preserves '09:00'), but priority is missing entirely → dirty
      readJSONFile.mockResolvedValue({
        version: 1,
        lastUpdated: '2025-01-01T00:00:00.000Z',
        jobs: [
          {
            id: 'job-datadog-error-monitor',
            name: 'DataDog Error Monitor',
            description: 'Monitors errors',
            category: 'datadog-error-monitor',
            interval: 'daily',
            intervalMs: 86400000,
            scheduledTime: '09:00',
            enabled: false,
            autonomyLevel: 'manager',
            promptTemplate: 'Default datadog prompt',
            lastRun: null,
            runCount: 0,
            createdAt: '2025-01-01T00:00:00.000Z',
            updatedAt: '2025-01-01T00:00:00.000Z',
            _shippedDefaults: { scheduledTime: '06:00' }
            // No priority — brand-new field → dirty
          }
        ]
      })

      atomicWrite.mockClear()
      const data = await initJobs()

      // User's scheduledTime must still be '09:00'
      const datadog = data.jobs.find(j => j.id === 'job-datadog-error-monitor')
      expect(datadog.scheduledTime).toBe('09:00')
      // New priority field is populated
      expect(datadog.priority).toBe('MEDIUM')
      // Data was persisted because a new field was added
      expect(atomicWrite).toHaveBeenCalled()
    })
  })

  describe('getAllJobs', () => {
    it('returns all jobs from storage', async () => {
      const jobs = await getAllJobs()

      expect(jobs.length).toBeGreaterThan(0)
      expect(jobs.find(j => j.id === 'job-test-1')).toBeDefined()
    })
  })

  describe('getJob', () => {
    it('returns job by ID', async () => {
      const job = await getJob('job-test-1')

      expect(job).toBeDefined()
      expect(job.id).toBe('job-test-1')
    })

    it('returns null for non-existent job', async () => {
      const job = await getJob('nonexistent')

      expect(job).toBeNull()
    })
  })

  describe('createJob', () => {
    it('creates job with defaults', async () => {
      const newJob = {
        name: 'New Job',
        promptTemplate: 'Do new thing'
      }

      const job = await createJob(newJob)

      expect(job.name).toBe('New Job')
      expect(job.priority).toBe('MEDIUM')
      expect(job.autonomyLevel).toBe('manager')
      expect(job.enabled).toBe(false)
      expect(job.interval).toBe('weekly')
      expect(cosEvents.emit).toHaveBeenCalledWith('jobs:created', {
        id: expect.any(String),
        name: 'New Job'
      })
    })

    it('defaults appId/taskMetadata to null when omitted', async () => {
      const job = await createJob({ name: 'Global Job', promptTemplate: 'do it' })
      expect(job.appId).toBeNull()
      expect(job.taskMetadata).toBeNull()
    })

    it('persists appId + taskMetadata when provided', async () => {
      const job = await createJob({
        name: 'App Job',
        promptTemplate: 'do it',
        appId: 'app-xyz',
        taskMetadata: { useWorktree: true, openPR: true, simplify: false }
      })
      expect(job.appId).toBe('app-xyz')
      expect(job.taskMetadata).toEqual({ useWorktree: true, openPR: true, simplify: false })
    })

    it('defaults providerId/model to null when omitted', async () => {
      const job = await createJob({ name: 'Default AI Job', promptTemplate: 'do it' })
      expect(job.providerId).toBeNull()
      expect(job.model).toBeNull()
    })

    it('persists providerId + model when provided', async () => {
      const job = await createJob({
        name: 'Pinned AI Job',
        promptTemplate: 'do it',
        providerId: 'anthropic',
        model: 'claude-opus-4-8'
      })
      expect(job.providerId).toBe('anthropic')
      expect(job.model).toBe('claude-opus-4-8')
    })

    it('defaults effort to null when omitted', async () => {
      const job = await createJob({ name: 'No Effort Job', promptTemplate: 'do it' })
      expect(job.effort).toBeNull()
    })

    it('persists effort when provided', async () => {
      const job = await createJob({
        name: 'Effort Job',
        promptTemplate: 'do it',
        providerId: 'claude-code',
        effort: 'xhigh'
      })
      expect(job.effort).toBe('xhigh')
    })

    it('stores configured data input ids and defaults to an empty selection', async () => {
      const configured = await createJob({
        name: 'Context Job',
        promptTemplate: 'do it',
        dataInputs: ['project-goals', 'open-issues']
      })
      expect(configured.dataInputs).toEqual(['project-goals', 'open-issues'])

      const plain = await createJob({ name: 'Plain Job', promptTemplate: 'do it' })
      expect(plain.dataInputs).toEqual([])
    })
  })

  describe('updateJob', () => {
    it('updates existing job', async () => {
      const updates = {
        name: 'Updated Name',
        enabled: true
      }

      const job = await updateJob('job-test-1', updates)

      expect(job.name).toBe('Updated Name')
      expect(job.enabled).toBe(true)
      expect(cosEvents.emit).toHaveBeenCalledWith('jobs:updated', {
        id: 'job-test-1',
        updates
      })
    })

    it('returns null for non-existent job', async () => {
      const job = await updateJob('nonexistent', { name: 'Updated' })

      expect(job).toBeNull()
    })

    it('updates appId + taskMetadata, and can clear appId', async () => {
      const scoped = await updateJob('job-test-1', { appId: 'app-abc', taskMetadata: { openPR: true } })
      expect(scoped.appId).toBe('app-abc')
      expect(scoped.taskMetadata).toEqual({ openPR: true })

      const cleared = await updateJob('job-test-1', { appId: null })
      expect(cleared.appId).toBeNull()
    })

    it('updates providerId + model, and can clear them', async () => {
      const pinned = await updateJob('job-test-1', { providerId: 'anthropic', model: 'claude-opus-4-8' })
      expect(pinned.providerId).toBe('anthropic')
      expect(pinned.model).toBe('claude-opus-4-8')

      const cleared = await updateJob('job-test-1', { providerId: null, model: null })
      expect(cleared.providerId).toBeNull()
      expect(cleared.model).toBeNull()
    })
  })

  describe('scheduleAnchor (#15395)', () => {
    const weeklyJob = (overrides = {}) => ({
      ...mockJobsData.jobs[0],
      id: 'job-weekly-anchor',
      interval: 'weekly',
      intervalMs: 7 * 24 * 60 * 60 * 1000,
      scheduledTime: '03:00',
      ...overrides
    })

    it('createJob keeps the weekday the user picked and defaults one from now otherwise', async () => {
      const picked = await createJob({ name: 'Picked', interval: 'weekly', scheduledTime: '03:00', scheduleAnchor: 3, promptTemplate: 'x' })
      expect(picked.scheduleAnchor).toBe(3)

      vi.useFakeTimers({ toFake: ['Date'] })
      try {
        vi.setSystemTime(Date.parse('2026-10-28T12:30:00.000Z')) // Wednesday; the mocked user timezone is UTC
        const defaulted = await createJob({ name: 'Defaulted', interval: 'weekly', scheduledTime: '12:00', promptTemplate: 'x' })
        expect(defaulted.scheduleAnchor).toBe(3)
      } finally {
        vi.useRealTimers()
      }
    })

    it('createJob leaves jobs without a multi-day clock cadence unanchored', async () => {
      const daily = await createJob({ name: 'Daily', interval: 'daily', scheduledTime: '03:00', scheduleAnchor: 2, promptTemplate: 'x' })
      const noTime = await createJob({ name: 'No time', interval: 'weekly', promptTemplate: 'x' })
      expect(daily.scheduleAnchor).toBeNull()
      expect(noTime.scheduleAnchor).toBeNull()
    })

    it('createJob and updateJob reject an anchor that does not fit the cadence', async () => {
      await expect(createJob({ name: 'Bad', interval: 'weekly', scheduledTime: '03:00', scheduleAnchor: 9, promptTemplate: 'x' }))
        .rejects.toMatchObject({ status: 400 })
      readJSONFile.mockResolvedValue({ ...mockJobsData, jobs: [weeklyJob({ scheduleAnchor: 1 })] })
      await expect(updateJob('job-weekly-anchor', { scheduleAnchor: 8 })).rejects.toMatchObject({ status: 400 })
    })

    it('updateJob re-derives the anchor from lastRun when the cadence changes, and clears it for on-demand', async () => {
      // Monday 2026-10-26 03:01 UTC run: nearest slot is Monday, so a monthly job anchors on the 26th.
      readJSONFile.mockResolvedValue({ ...mockJobsData, jobs: [weeklyJob({ scheduleAnchor: 1, lastRun: '2026-10-26T03:01:00.000Z' })] })
      const monthly = await updateJob('job-weekly-anchor', { interval: 'monthly' })
      expect(monthly.scheduleAnchor).toBe(26)

      // Weekly -> biweekly is still a weekday, so the user's pick survives the change.
      readJSONFile.mockResolvedValue({ ...mockJobsData, jobs: [weeklyJob({ scheduleAnchor: 4, lastRun: '2026-10-26T03:01:00.000Z' })] })
      expect((await updateJob('job-weekly-anchor', { interval: 'biweekly' })).scheduleAnchor).toBe(4)

      readJSONFile.mockResolvedValue({ ...mockJobsData, jobs: [weeklyJob({ scheduleAnchor: 1 })] })
      const onDemand = await updateJob('job-weekly-anchor', { interval: ON_DEMAND_INTERVAL })
      expect(onDemand.scheduleAnchor).toBeNull()
    })

    it('updateJob treats a null pick as "default it" and an unrelated edit as "keep it"', async () => {
      readJSONFile.mockResolvedValue({ ...mockJobsData, jobs: [weeklyJob({ scheduleAnchor: 4, lastRun: '2026-10-26T20:00:00.000Z' })] })
      const kept = await updateJob('job-weekly-anchor', { name: 'Renamed' })
      expect(kept.scheduleAnchor).toBe(4)

      // Monday 20:00 UTC: nearest 03:00 slot is Tuesday.
      const defaulted = await updateJob('job-weekly-anchor', { scheduleAnchor: null })
      expect(defaulted.scheduleAnchor).toBe(2)
    })

    it('initJobs anchors shipped and older-build weekly jobs from their lastRun', async () => {
      readJSONFile.mockResolvedValue({ ...mockJobsData, jobs: [weeklyJob({ lastRun: '2026-10-26T03:01:00.000Z' })] })
      const data = await initJobs()
      expect(data.jobs.find(j => j.id === 'job-weekly-anchor').scheduleAnchor).toBe(1)
    })
  })

  describe('deleteJob', () => {
    it('refuses to delete a built-in job before reading or writing its record or notepad', async () => {
      const id = 'job-system-health-check'
      const updatedAt = '2025-02-01T00:00:00.000Z'
      const settings = { enabled: false, interval: 'weekly', intervalMs: 604_800_000, runCount: 3, lastRun: updatedAt }
      const defaults = await getJob(id)
      const jobs = { ...mockJobsData, jobs: [{ ...defaults, ...settings, updatedAt }] }
      const notepadFile = join(PATHS.data, 'autonomous-job-notepads.json')
      const note = { value: 'Keep this cursor', updatedAt }
      readJSONFile.mockImplementation(async file => structuredClone(file === notepadFile ? { [id]: { cursor: note } } : jobs))
      const jobBefore = await getJob(id)
      const notepadBefore = await getJobNotepad(id)
      expect(jobBefore).toMatchObject(settings)
      expect(notepadBefore.notes).toEqual([{ key: 'cursor', ...note }])
      vi.clearAllMocks()

      await expect(deleteJob(id)).rejects.toMatchObject({ status: 400, code: 'BUILTIN_JOB_NOT_DELETABLE' })

      expect(readJSONFile).not.toHaveBeenCalled()
      expect(atomicWrite).not.toHaveBeenCalled()
      expect(cosEvents.emit).not.toHaveBeenCalled()
      expect(await getJob(id)).toEqual(jobBefore)
      expect(await getJobNotepad(id)).toEqual(notepadBefore)
    })

    it('deletes an existing custom job', async () => {
      const id = 'job-test-1'
      const result = await deleteJob(id)

      expect(result).toBe(true)
      expect(atomicWrite).toHaveBeenCalledWith(JOBS_FILE, expect.objectContaining({ jobs: expect.any(Array) }))
      const [, savedJobs] = atomicWrite.mock.calls.find(([file]) => file === JOBS_FILE)
      expect(savedJobs.jobs.some(job => job.id === id)).toBe(false)
      expect(cosEvents.emit).toHaveBeenCalledWith('jobs:deleted', { id })
    })

    it('returns false for non-existent job', async () => {
      const result = await deleteJob('nonexistent')

      expect(result).toBe(false)
    })
  })

  describe('recordJobExecution', () => {
    it('updates lastRun and increments runCount', async () => {
      const job = await recordJobExecution('job-test-1')

      expect(job.lastRun).toBeDefined()
      expect(job.runCount).toBe(1)
    })

    it('returns null for non-existent job', async () => {
      const job = await recordJobExecution('nonexistent')

      expect(job).toBeNull()
    })
  })

  describe('toggleJob', () => {
    it('toggles enabled state from true to false', async () => {
      const job = await toggleJob('job-test-1')

      expect(job.enabled).toBe(false)
      expect(cosEvents.emit).toHaveBeenCalledWith('jobs:toggled', {
        id: 'job-test-1',
        enabled: false
      })
    })

    it('toggles enabled state from false to true', async () => {
      readJSONFile.mockResolvedValue({
        ...mockJobsData,
        jobs: [{
          ...mockJobsData.jobs[0],
          enabled: false
        }]
      })

      const job = await toggleJob('job-test-1')

      expect(job.enabled).toBe(true)
    })

    it('returns null for non-existent job', async () => {
      const job = await toggleJob('nonexistent')

      expect(job).toBeNull()
    })
  })

  describe('getJobStats', () => {
    it('returns correct statistics', async () => {
      readJSONFile.mockResolvedValueOnce({
        version: 1,
        lastUpdated: '2025-01-01T00:00:00.000Z',
        jobs: [
          {
            id: 'job-1',
            name: 'Job 1',
            description: '',
            category: 'test',
            interval: 'daily',
            intervalMs: 86400000,
            enabled: true,
            priority: 'MEDIUM',
            autonomyLevel: 'manager',
            promptTemplate: '',
            lastRun: null,
            runCount: 5,
            createdAt: '2025-01-01T00:00:00.000Z',
            updatedAt: '2025-01-01T00:00:00.000Z'
          },
          {
            id: 'job-2',
            name: 'Job 2',
            description: '',
            category: 'brain-processing',
            interval: 'daily',
            intervalMs: 86400000,
            enabled: false,
            priority: 'MEDIUM',
            autonomyLevel: 'manager',
            promptTemplate: '',
            lastRun: null,
            runCount: 3,
            createdAt: '2025-01-01T00:00:00.000Z',
            updatedAt: '2025-01-01T00:00:00.000Z'
          }
        ]
      })

      const stats = await getJobStats()

      expect(stats.total).toBeGreaterThan(0)
      expect(stats.enabled).toBeGreaterThanOrEqual(1)
      expect(stats.disabled).toBeGreaterThanOrEqual(1)
      expect(stats.byCategory.test).toBe(1)
      expect(stats.totalRuns).toBeGreaterThanOrEqual(8)
    })
  })

  describe('script jobs', () => {
    it('isScriptJob returns true for script-type jobs', () => {
      const scriptJob = {
        id: 'job-test',
        type: 'script',
        scriptHandler: 'autobiography-prompt'
      }
      expect(isScriptJob(scriptJob)).toBe(true)
    })

    it('isScriptJob returns false for regular jobs', () => {
      const regularJob = {
        id: 'job-test',
        name: 'Regular Job',
        promptTemplate: 'Do something'
      }
      expect(isScriptJob(regularJob)).toBe(false)
    })

    it('isScriptJob returns false if handler not registered', () => {
      const invalidJob = {
        id: 'job-test',
        type: 'script',
        scriptHandler: 'nonexistent-handler'
      }
      expect(isScriptJob(invalidJob)).toBe(false)
    })

    it('executeScriptJob calls the handler and records execution', async () => {
      readJSONFile.mockResolvedValueOnce({
        version: 1,
        lastUpdated: '2025-01-01T00:00:00.000Z',
        jobs: [
          {
            id: 'job-autobiography-prompt',
            name: 'Autobiography Story Prompt',
            type: 'script',
            scriptHandler: 'autobiography-prompt',
            enabled: true,
            intervalMs: 86400000,
            lastRun: null,
            runCount: 0
          }
        ]
      })

      const scriptJob = {
        id: 'job-autobiography-prompt',
        name: 'Autobiography Story Prompt',
        type: 'script',
        scriptHandler: 'autobiography-prompt'
      }

      const result = await executeScriptJob(scriptJob)

      expect(checkAndPrompt).toHaveBeenCalled()
      expect(result).toEqual({ prompted: true, prompt: { id: 'test-1', text: 'test' } })
    })

    it('classifies a handler rejection as a job execution failure', async () => {
      checkAndPrompt.mockRejectedValueOnce(new Error('Handler failed'))

      await expect(executeScriptJob({
        id: 'job-autobiography-prompt',
        name: 'Autobiography Story Prompt',
        type: 'script',
        scriptHandler: 'autobiography-prompt'
      })).rejects.toMatchObject({ code: 'JOB_EXECUTION_FAILED', message: 'Handler failed' })
    })

    it('executeScriptJob throws for non-script jobs', async () => {
      const regularJob = {
        id: 'job-test',
        name: 'Regular Job',
        promptTemplate: 'Do something'
      }

      await expect(executeScriptJob(regularJob)).rejects.toThrow('not a script job')
    })
  })

  describe('agentDataCleanup — paused agent protection', () => {
    beforeEach(() => {
      vi.clearAllMocks()
      reapMergedWorktrees.mockResolvedValue({ reaped: [] })
      cleanupOrphanedWorktrees.mockResolvedValue(0)
      // No active in-memory agents by default
      getActiveAgentIds.mockReturnValue([])
    })

    it('paused agent id is in the activeAgentIds set passed to reapMergedWorktrees', async () => {
      // agentDataCleanup reads the stored agent statuses once
      listStoredAgentStatuses.mockResolvedValueOnce([{ id: 'paused-agent-1', status: 'paused' }, { id: 'running-agent-2', status: 'running' }])

      await agentDataCleanup()

      expect(reapMergedWorktrees).toHaveBeenCalledOnce()
      const [, opts] = reapMergedWorktrees.mock.calls[0]
      expect(opts.activeAgentIds().has('paused-agent-1')).toBe(true)
    })

    it('paused agent id is in the set passed to cleanupOrphanedWorktrees', async () => {
      listStoredAgentStatuses.mockResolvedValueOnce([{ id: 'paused-agent-1', status: 'paused' }, { id: 'running-agent-2', status: 'running' }])

      await agentDataCleanup()

      expect(cleanupOrphanedWorktrees).toHaveBeenCalledOnce()
      const [, getActiveIds] = cleanupOrphanedWorktrees.mock.calls[0]
      expect(getActiveIds().has('paused-agent-1')).toBe(true)
    })

    it('both reap passes see an agent dispatched after the job took its snapshot', async () => {
      listStoredAgentStatuses.mockResolvedValueOnce([{ id: 'paused-agent-1', status: 'paused' }])
      // Empty when the job starts; agent-x registers while the earlier passes run.
      getActiveAgentIds.mockReturnValueOnce([]).mockReturnValue(['agent-x'])

      await agentDataCleanup()

      const [, opts] = reapMergedWorktrees.mock.calls[0]
      const [, getActiveIds] = cleanupOrphanedWorktrees.mock.calls[0]
      for (const ids of [opts.activeAgentIds(), getActiveIds()]) {
        expect(ids.has('agent-x')).toBe(true)
        expect(ids.has('paused-agent-1')).toBe(true)
      }
    })

    it('non-paused agent is NOT added to the protect set via the stored statuses', async () => {
      listStoredAgentStatuses.mockResolvedValueOnce([{ id: 'paused-agent-1', status: 'paused' }, { id: 'running-agent-2', status: 'running' }])

      await agentDataCleanup()

      const [, opts] = reapMergedWorktrees.mock.calls[0]
      // running-agent-2 is not paused and not in getActiveAgentIds() → NOT in protect set
      expect(opts.activeAgentIds().has('running-agent-2')).toBe(false)
    })

    it('in-memory active agents are also protected alongside paused agents', async () => {
      getActiveAgentIds.mockReturnValue(['live-agent-99'])
      listStoredAgentStatuses.mockResolvedValueOnce([{ id: 'paused-agent-1', status: 'paused' }])

      await agentDataCleanup()

      const [, opts] = reapMergedWorktrees.mock.calls[0]
      expect(opts.activeAgentIds().has('paused-agent-1')).toBe(true)
      expect(opts.activeAgentIds().has('live-agent-99')).toBe(true)
    })

    it('skips every reap when the stored statuses cannot be read (a paused agent could look orphaned)', async () => {
      listStoredAgentStatuses.mockRejectedValueOnce(new Error('database unavailable'))

      await expect(agentDataCleanup()).resolves.toMatchObject({ cleaned: 0, mergedReaped: 0, worktreesReaped: 0 })
      expect(reapMergedWorktrees).not.toHaveBeenCalled()
      expect(cleanupOrphanedWorktrees).not.toHaveBeenCalled()
    })
  })

  // Shipped `/claim` checkouts are held by the merged-worktree reap and only
  // branch-reconcile's merged retirement can prove them done (#17377).
  describe('agentDataCleanup — merged-branch retirement', () => {
    beforeEach(() => {
      vi.clearAllMocks()
      reapMergedWorktrees.mockResolvedValue({ reaped: [], skipped: [] })
      cleanupOrphanedWorktrees.mockResolvedValue(0)
      getActiveAgentIds.mockReturnValue([])
      readClaimOwnershipAgents.mockResolvedValue([])
      retireMergedCheckouts.mockResolvedValue({ cleaned: ['claim/issue-1'], skipped: [], inFlight: [{ branch: 'claim/issue-2', state: 'NEEDS_PR' }] })
    })

    it('retires merged checkouts for the retirement app with the live owners, and dispatches nothing', async () => {
      listStoredAgentStatuses.mockResolvedValueOnce([{ id: 'paused-agent-1', status: 'paused' }])
      getActiveAgentIds.mockReturnValue(['agent-live'])
      const claimRun = { id: 'agent-claim', status: 'running', workspacePath: '/mock/root/data/cos/worktrees/claim-issue-9' }
      readClaimOwnershipAgents.mockResolvedValue([claimRun])

      const result = await agentDataCleanup()

      expect(retireMergedCheckouts).toHaveBeenCalledOnce()
      const [repoPath, opts] = retireMergedCheckouts.mock.calls[0]
      expect(repoPath).toBe('/mock/root')
      expect(opts).toMatchObject({ appId: 'app-1', forgeAccount: null, claimOwners: { agents: [claimRun], readAgents: readClaimOwnershipAgents } })
      expect(opts).not.toHaveProperty('pendingMergeBranches')
      expect([...opts.activeAgentIds]).toEqual(expect.arrayContaining(['agent-live', 'paused-agent-1', 'agent-claim', 'claim-issue-9']))
      expect(result).toMatchObject({ branchesRetired: 1 })
      expect(result).not.toHaveProperty('branchRetirementHold')
      // The in-flight branch is information only: no coordinator task is queued.
      expect(cosEvents.emit).not.toHaveBeenCalled()
    })

    it('holds queued merges and pins the app forge account', async () => {
      resolveRetirementApp.mockResolvedValueOnce({ app: { id: 'app-1', repoPath: '/mock/root', forgeAccount: 'octo', pendingMergePrs: [{ prBranch: 'claim/issue-3' }] } })

      await agentDataCleanup()

      const [, opts] = retireMergedCheckouts.mock.calls[0]
      expect(opts.forgeAccount).toBe('octo')
      expect([...opts.pendingMergeBranches]).toEqual(['claim/issue-3'])
    })

    it('retires nothing when the claim registry is unreadable', async () => {
      readClaimOwnershipAgents.mockResolvedValueOnce(null)

      await expect(agentDataCleanup()).resolves.toMatchObject({ branchesRetired: 0, branchRetirementHold: 'claim-ownership-unreadable' })
      expect(retireMergedCheckouts).not.toHaveBeenCalled()
    })

    it('reports a skipped forge cycle and a failed retirement as holds', async () => {
      retireMergedCheckouts.mockResolvedValueOnce({ cleaned: [], inFlight: [], forgeUnavailable: true })
      await expect(agentDataCleanup()).resolves.toMatchObject({ branchesRetired: 0, branchRetirementHold: 'forge-unavailable' })

      retireMergedCheckouts.mockRejectedValueOnce(new Error('git unavailable'))
      await expect(agentDataCleanup()).resolves.toMatchObject({ branchesRetired: 0, branchRetirementHold: 'merged-branch-retirement-failed' })
    })

    it('leaves worktrees alone when no retirement app resolves', async () => {
      resolveRetirementApp.mockResolvedValueOnce({ reason: 'retirement-app-unavailable' })

      await agentDataCleanup()

      expect(retireMergedCheckouts).not.toHaveBeenCalled()
    })
  })

  describe('maintenance job metadata and upgrade safety', () => {
    it('marks the housekeeping jobs and syncs metadata without changing enabled or lastRun', async () => {
      const { DEFAULT_JOBS, mergeWithDefaults } = await import('./autonomousJobs/defaults.js')
      const expectedIds = [
        'job-agent-data-cleanup',
        'job-system-health-check',
      ]
      for (const id of expectedIds) {
        const def = DEFAULT_JOBS.find(j => j.id === id)
        expect(def?.maintenance).toBe(true)
        expect(typeof def?.whenDisabled).toBe('string')
        expect(def.whenDisabled.length).toBeGreaterThan(10)
      }

      const persisted = {
        version: 1,
        jobs: [
          {
            id: 'job-agent-data-cleanup',
            name: 'Agent Data Cleanup',
            enabled: false,
            lastRun: '2026-01-01T00:00:00.000Z',
            runCount: 4,
          },
        ],
      }
      const { data, dirty } = mergeWithDefaults(persisted)
      expect(dirty).toBe(true)
      const merged = data.jobs.find(j => j.id === 'job-agent-data-cleanup')
      expect(merged.maintenance).toBe(true)
      expect(merged.whenDisabled).toContain('7 days')
      // User's disabled state and run history remain untouched by upgrade.
      expect(merged.enabled).toBe(false)
      expect(merged.lastRun).toBe('2026-01-01T00:00:00.000Z')
    })
  })

  describe('retired jobs', () => {
    it('drops stored copies, even enabled ones, so the scheduler never fires them', async () => {
      const { mergeWithDefaults } = await import('./autonomousJobs/defaults.js')
      const retired = ['job-skill-curator', 'job-daily-briefing', 'job-brain-review', 'job-goal-check-in', 'job-brain-processing', 'job-project-review']
      const { data, dirty } = mergeWithDefaults({
        version: 1,
        jobs: [...retired, 'job-custom'].map(id => ({ id, enabled: true, type: 'script', scriptHandler: 'gone' })),
      })
      expect(dirty).toBe(true)
      const ids = data.jobs.map(job => job.id)
      expect(ids).toContain('job-custom')
      expect(ids.filter(id => retired.includes(id))).toEqual([])
    })
  })
})
