import { describe, it, expect, vi, beforeEach } from 'vitest';
import { errorMiddleware } from '../lib/errorHandler.js';
import express from '../lib/http/index.js';
import { PR_COMPLETIONS, resolvePrCompletion } from '../lib/prDisposition.js';
import { request } from '../lib/testHelper.js';
import { currentWriteOrigin } from '../lib/writeOrigin.js';
import { generateTaskFromJob } from '../services/autonomousJobs/skillTemplates.js';
import { buildQueuedTask } from '../services/cos/cosTaskIntake.js';
import jobRoutes from './cosJobRoutes.js';

vi.mock('../services/cos/cosTaskStore.js', () => ({
  addTask: vi.fn(),
  getTaskById: vi.fn(),
  reviveBlockedTask: vi.fn()
}));
vi.mock('../services/cos/cos.js', () => ({
  forceSpawnTask: vi.fn()
}));

vi.mock('../services/autonomousJobs.js', () => ({
  getAllJobs: vi.fn(),
  getJobStats: vi.fn(),
  getJobPromptOverride: vi.fn(async () => null),
  getJob: vi.fn(),
  createJob: vi.fn(),
  updateJob: vi.fn(),
  toggleJob: vi.fn(),
  deleteJob: vi.fn(),
  isShellJob: vi.fn(),
  isScriptJob: vi.fn(),
  executeShellJob: vi.fn(),
  executeScriptJob: vi.fn(),
  generateTaskFromJob: vi.fn()
}));

vi.mock('../services/autonomousJobs/notepad.js', () => ({ buildJobNotepadPromptSection: async () => '' }));

vi.mock('../services/autonomousJobs/incidents.js', () => ({
  listJobIncidents: vi.fn(async () => []),
  acknowledgeJobIncident: vi.fn(),
}));

vi.mock('../services/jobGates.js', () => ({
  hasGate: vi.fn(),
  getRegisteredGates: vi.fn()
}));

vi.mock('../services/eventScheduler.js', () => ({
  isValidRecurrence: vi.fn(() => true),
}));

vi.mock('../services/autonomousJobs/scheduler.js', () => ({
  computeNextJobRun: vi.fn(),
}));

vi.mock('../services/userTimezone.js', () => ({
  getUserTimezone: vi.fn(),
}));

import { addTask, getTaskById, reviveBlockedTask } from '../services/cos/cosTaskStore.js';
import { forceSpawnTask } from '../services/cos/cos.js';
import * as autonomousJobs from '../services/autonomousJobs.js';
import { hasGate, getRegisteredGates } from '../services/jobGates.js';
import { computeNextJobRun } from '../services/autonomousJobs/scheduler.js';
import { getUserTimezone } from '../services/userTimezone.js';
import { listJobIncidents, acknowledgeJobIncident } from '../services/autonomousJobs/incidents.js';

describe('CoS Job Routes', () => {
  let app;

  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use('/api/cos', jobRoutes);
    app.use(errorMiddleware);
    vi.clearAllMocks();
  });

  describe('GET /api/cos/jobs', () => {
    it('should return all jobs with gates and stats', async () => {
      autonomousJobs.getAllJobs.mockResolvedValue([{ id: 'j1', name: 'Review' }]);
    autonomousJobs.getJobStats.mockResolvedValue({ total: 1 });
    hasGate.mockReturnValue(false);
    getRegisteredGates.mockReturnValue([]);

      const response = await request(app).get('/api/cos/jobs');

      expect(response.status).toBe(200);
      expect(response.body.jobs).toHaveLength(1);
      expect(response.body.jobs[0].hasGate).toBe(false);
      expect(response.body.stats).toHaveProperty('total');
      expect(response.body.dataInputCatalog.map(({ id }) => id)).toContain('project-goals');
    });

    it('flags only the job whose markdown override is active and exposes the prompt that runs', async () => {
      autonomousJobs.getAllJobs.mockResolvedValue([
        { id: 'j1', name: 'Overridden', promptTemplate: 'own prompt' },
        { id: 'j2', name: 'Plain', promptTemplate: 'own prompt' },
      ]);
      autonomousJobs.getJobStats.mockResolvedValue({ total: 2 });
      autonomousJobs.getJobPromptOverride.mockImplementation(async job => (
        job.id === 'j1' ? { skill: 'daily-briefing', prompt: 'override prompt' } : null
      ));
      hasGate.mockReturnValue(false);
      getRegisteredGates.mockReturnValue([]);

      const { body } = await request(app).get('/api/cos/jobs');

      expect(body.jobs[0]).toMatchObject({ promptOverride: true, promptOverrideSkill: 'daily-briefing', effectivePrompt: 'override prompt' });
      expect(body.jobs[1].promptOverride).toBe(false);
      expect(body.jobs[1]).not.toHaveProperty('effectivePrompt');
      autonomousJobs.getJobPromptOverride.mockImplementation(async () => null);
    });

    it('flags an override with no usable section as unusable and exposes no override prompt', async () => {
      autonomousJobs.getAllJobs.mockResolvedValue([{ id: 'j1', name: 'Overridden', promptTemplate: 'own prompt' }]);
      autonomousJobs.getJobStats.mockResolvedValue({ total: 1 });
      autonomousJobs.getJobPromptOverride.mockImplementation(async () => ({ skill: 'daily-briefing', prompt: null }));
      hasGate.mockReturnValue(false);
      getRegisteredGates.mockReturnValue([]);

      const { body } = await request(app).get('/api/cos/jobs');

      expect(body.jobs[0]).toMatchObject({ promptOverride: true, promptOverrideUnusable: true, promptOverrideSkill: 'daily-briefing' });
      expect(body.jobs[0]).not.toHaveProperty('effectivePrompt');
      autonomousJobs.getJobPromptOverride.mockImplementation(async () => null);
    });

    it('projects the next run for rich recurrence jobs', async () => {
      const cronSchedule = { frequency: 'weekly', interval: 2, weekdays: [1], time: '02:00', anchorDate: '2026-08-31' };
      autonomousJobs.getAllJobs.mockResolvedValue([{ id: 'j1', name: 'Biweekly', cronSchedule }]);
      autonomousJobs.getJobStats.mockResolvedValue({ total: 1 });
      getUserTimezone.mockResolvedValue('UTC');
      computeNextJobRun.mockReturnValue(Date.parse('2026-08-31T02:00:00.000Z'));
      hasGate.mockReturnValue(false);
      getRegisteredGates.mockReturnValue([]);

      const response = await request(app).get('/api/cos/jobs');

      expect(response.status).toBe(200);
      expect(computeNextJobRun).toHaveBeenCalledWith(expect.objectContaining({ id: 'j1' }), 'UTC');
      expect(response.body.jobs[0].nextRunAt).toBe('2026-08-31T02:00:00.000Z');
    });

    it('serves list rows without prompts, investigations or editor catalogs for view=summary', async () => {
      autonomousJobs.getAllJobs.mockResolvedValue([
        { id: 'j1', name: 'Overridden', enabled: true, promptTemplate: 'own prompt' },
        { id: 'j2', name: 'Plain', enabled: false, promptTemplate: 'own prompt' },
      ]);
      autonomousJobs.getJobStats.mockResolvedValue({ total: 2 });
      autonomousJobs.getJobPromptOverride.mockImplementation(async () => ({ skill: 'daily-briefing', prompt: 'override prompt' }));
      hasGate.mockReturnValue(false);
      getRegisteredGates.mockReturnValue([{ id: 'gate' }]);
      listJobIncidents.mockResolvedValueOnce([{ id: 'i1', jobId: 'j1', state: 'alerted', sampleError: 'boom' }]);

      const full = await request(app).get('/api/cos/jobs');
      expect(full.body.jobs[0]).toMatchObject({ effectivePrompt: 'override prompt', promptTemplate: 'own prompt' });
      expect(full.body.jobs[0].openIncident.investigation).toBeDefined();
      expect(full.body).toHaveProperty('registeredGates');

      listJobIncidents.mockResolvedValueOnce([{ id: 'i1', jobId: 'j1', state: 'alerted', sampleError: 'boom' }]);
      const { status, body } = await request(app).get('/api/cos/jobs?view=summary');

      expect(status).toBe(200);
      expect(Object.keys(body).sort()).toEqual(['jobs', 'stats']);
      expect(body.jobs.map(({ id, name, enabled }) => ({ id, name, enabled }))).toEqual([
        { id: 'j1', name: 'Overridden', enabled: true },
        { id: 'j2', name: 'Plain', enabled: false },
      ]);
      for (const job of body.jobs) {
        expect(job).not.toHaveProperty('effectivePrompt');
        expect(job).not.toHaveProperty('promptTemplate');
      }
      expect(body.jobs[0].openIncident).toEqual({ id: 'i1', jobId: 'j1', state: 'alerted', sampleError: 'boom' });
      autonomousJobs.getJobPromptOverride.mockImplementation(async () => null);
    });

    it('rejects an unknown list view or query key', async () => {
      for (const query of ['view=full', 'limit=5']) {
        const response = await request(app).get(`/api/cos/jobs?${query}`);
        expect(response.status, query).toBe(400);
      }
      expect(autonomousJobs.getAllJobs).not.toHaveBeenCalled();
    });
  });

  describe('autonomous job incidents', () => {
    it('attaches the most recent open incident to its job in the list', async () => {
      autonomousJobs.getAllJobs.mockResolvedValue([{ id: 'j1', name: 'A' }, { id: 'j2', name: 'B' }]);
      autonomousJobs.getJobStats.mockResolvedValue({ total: 2 });
      hasGate.mockReturnValue(false);
      getRegisteredGates.mockReturnValue([]);
      listJobIncidents.mockResolvedValueOnce([
        { id: 'new', jobId: 'j1', state: 'alerted' },
        { id: 'old', jobId: 'j1', state: 'acknowledged' },
      ]);

      const response = await request(app).get('/api/cos/jobs');

      expect(listJobIncidents).toHaveBeenCalledWith({ openOnly: true });
      expect(response.body.jobs.map(job => job.openIncident?.id ?? null)).toEqual(['new', null]);
    });

    it('acknowledges an open incident and 404s an unknown one', async () => {
      acknowledgeJobIncident.mockResolvedValueOnce({ id: 'i1', state: 'acknowledged' });
      const ok = await request(app).post('/api/cos/jobs/incidents/i1/ack');
      expect(ok.status).toBe(200);
      expect(acknowledgeJobIncident).toHaveBeenCalledWith('i1');
      expect(ok.body.incident.state).toBe('acknowledged');

      acknowledgeJobIncident.mockResolvedValueOnce(null);
      const missing = await request(app).post('/api/cos/jobs/incidents/nope/ack');
      expect(missing.status).toBe(404);
    });
  });

  describe('GET /api/cos/jobs nextRunAt for interval jobs', () => {
    it('projects the server fire time for interval jobs in the user timezone, null when none', async () => {
      const weekly = { id: 'j1', name: 'Weekly', interval: 'weekly', intervalMs: 7 * 86_400_000, scheduledTime: '03:00', lastRun: '2026-11-02T11:01:00.000Z' };
      const onDemand = { id: 'j2', name: 'Manual', interval: 'on-demand' };
      autonomousJobs.getAllJobs.mockResolvedValue([weekly, onDemand]);
      autonomousJobs.getJobStats.mockResolvedValue({ total: 2 });
      getUserTimezone.mockResolvedValue('America/Los_Angeles');
      computeNextJobRun.mockImplementation(job => (job.id === 'j1' ? Date.parse('2026-11-09T11:00:00.000Z') : null));
      hasGate.mockReturnValue(false);
      getRegisteredGates.mockReturnValue([]);

      const response = await request(app).get('/api/cos/jobs');

      expect(computeNextJobRun).toHaveBeenCalledWith(expect.objectContaining({ id: 'j1' }), 'America/Los_Angeles');
      expect(response.body.jobs.map(j => j.nextRunAt)).toEqual(['2026-11-09T11:00:00.000Z', null]);
    });
  });

  describe('GET /api/cos/jobs/:id', () => {
    it('should return a single job', async () => {
      autonomousJobs.getJob.mockResolvedValue({ id: 'j1', name: 'Review' });

      const response = await request(app).get('/api/cos/jobs/j1');

      expect(response.status).toBe(200);
      expect(autonomousJobs.getJob.mock.calls[0][0]).toBe('j1');
    });

    it('reports the structural fields a built-in job locks, and none for a custom job', async () => {
      autonomousJobs.getJob.mockResolvedValueOnce({ id: 'job-system-health-check', type: 'shell' });
      const builtIn = await request(app).get('/api/cos/jobs/job-system-health-check');
      expect(builtIn.body.builtIn).toBe(true);
      expect(builtIn.body.lockedFields).toEqual(expect.arrayContaining(['type', 'maintenance', 'whenDisabled']));
      expect(builtIn.body.lockedFields).not.toContain('appId');

      autonomousJobs.getJob.mockResolvedValueOnce({ id: 'j1', type: 'agent' });
      const custom = await request(app).get('/api/cos/jobs/j1');
      expect(custom.body.lockedFields).toEqual([]);
    });

    it('should return 404 if job not found', async () => {
      autonomousJobs.getJob.mockResolvedValue(null);

      const response = await request(app).get('/api/cos/jobs/j999');

      expect(response.status).toBe(404);
    });
  });

  describe('POST /api/cos/jobs', () => {
    it('should create an agent job', async () => {
      autonomousJobs.createJob.mockResolvedValue({ id: 'j1', name: 'Review' });

      const response = await request(app)
        .post('/api/cos/jobs')
        .send({ name: 'Review', type: 'agent', promptTemplate: 'Review code' });

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
    });

    it('rejects unknown config keys', async () => {
      const response = await request(app)
        .post('/api/cos/jobs')
        .send({ name: 'Briefing', type: 'agent', promptTemplate: 'x', config: { bogus: true } });

      expect(response.status).toBe(400);
    });

    it('should return 400 if name is missing', async () => {
      const response = await request(app)
        .post('/api/cos/jobs')
        .send({ type: 'agent', promptTemplate: 'test' });

      expect(response.status).toBe(400);
    });

    it('should return 400 for invalid job type', async () => {
      const response = await request(app)
        .post('/api/cos/jobs')
        .send({ name: 'Test', type: 'invalid' });

      expect(response.status).toBe(400);
    });

    it('forwards service validation errors as 400 on create', async () => {
      const { ServerError } = await import('../lib/http/serverError.js');
      autonomousJobs.createJob.mockRejectedValueOnce(
        new ServerError('Script job types cannot be created through the jobs API', { status: 400, code: 'VALIDATION_ERROR' })
      );
      const response = await request(app).post('/api/cos/jobs').send({ name: 'Script', type: 'script' });
      expect(response.status).toBe(400);
      expect(autonomousJobs.createJob).toHaveBeenCalledWith({ name: 'Script', type: 'script' });
    });

    it.each(['9:00', '25:00'])('rejects invalid scheduledTime %s on create', async (scheduledTime) => {
      const response = await request(app).post('/api/cos/jobs').send({ name: 'Timed', type: 'agent', promptTemplate: 'x', scheduledTime })
      expect(response.status).toBe(400)
      expect(autonomousJobs.createJob).not.toHaveBeenCalled()
    })

    it.each(['', null])('accepts empty scheduledTime %s as no time on create', async (scheduledTime) => {
      autonomousJobs.createJob.mockResolvedValue({ id: 'j1' })
      const response = await request(app).post('/api/cos/jobs').send({ name: 'Timed', type: 'agent', promptTemplate: 'x', scheduledTime })
      expect(response.status).toBe(200)
      expect(autonomousJobs.createJob).toHaveBeenCalledWith(expect.objectContaining({ scheduledTime: null }))
    })

    it('forwards cron expression and anchored calendar recurrence to createJob', async () => {
      autonomousJobs.createJob.mockResolvedValue({ id: 'j1' });

      const cronSchedule = { frequency: 'weekly', interval: 2, weekdays: [1], time: '02:00', anchorDate: '2026-08-31' };
      const response = await request(app)
        .post('/api/cos/jobs')
        .send({ name: 'Biweekly Job', promptTemplate: 'test', cronExpression: '0 2 * * 1', cronSchedule });

      expect(response.status).toBe(200);
      expect(autonomousJobs.createJob).toHaveBeenCalledWith(expect.objectContaining({ cronExpression: '0 2 * * 1', cronSchedule }));
    });

    it('should accept appId + taskMetadata and forward them to createJob', async () => {
      autonomousJobs.createJob.mockResolvedValue({ id: 'j1' });

      const response = await request(app)
        .post('/api/cos/jobs')
        .send({ name: 'App Task', type: 'agent', promptTemplate: 'test', appId: 'app-xyz', taskMetadata: { useWorktree: true, openPR: true } });

      expect(response.status).toBe(200);
      expect(autonomousJobs.createJob).toHaveBeenCalledWith(
        expect.objectContaining({ appId: 'app-xyz', taskMetadata: { useWorktree: true, openPR: true } })
      );
    });

    it('should coerce empty-string appId to null (global job)', async () => {
      autonomousJobs.createJob.mockResolvedValue({ id: 'j1' });

      const response = await request(app)
        .post('/api/cos/jobs')
        .send({ name: 'Global Task', type: 'agent', promptTemplate: 'test', appId: '' });

      expect(response.status).toBe(200);
      expect(autonomousJobs.createJob).toHaveBeenCalledWith(
        expect.objectContaining({ appId: null })
      );
    });

    it('should accept providerId + model and forward them to createJob', async () => {
      autonomousJobs.createJob.mockResolvedValue({ id: 'j1' });

      const response = await request(app)
        .post('/api/cos/jobs')
        .send({ name: 'Pinned Task', type: 'agent', promptTemplate: 'test', providerId: 'anthropic', model: 'claude-opus-4-8' });

      expect(response.status).toBe(200);
      expect(autonomousJobs.createJob).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: 'anthropic', model: 'claude-opus-4-8' })
      );
    });

    it('should coerce empty-string providerId/model to null', async () => {
      autonomousJobs.createJob.mockResolvedValue({ id: 'j1' });

      const response = await request(app)
        .post('/api/cos/jobs')
        .send({ name: 'Default AI Task', type: 'agent', promptTemplate: 'test', providerId: '', model: '' });

      expect(response.status).toBe(200);
      expect(autonomousJobs.createJob).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: null, model: null })
      );
    });

    it('should accept effort and forward it to createJob', async () => {
      autonomousJobs.createJob.mockResolvedValue({ id: 'j1' });

      const response = await request(app)
        .post('/api/cos/jobs')
        .send({ name: 'Effort Task', type: 'agent', promptTemplate: 'test', providerId: 'claude-code', effort: 'xhigh' });

      expect(response.status).toBe(200);
      expect(autonomousJobs.createJob).toHaveBeenCalledWith(
        expect.objectContaining({ effort: 'xhigh' })
      );
    });

    it('should accept registered data inputs and forward them to createJob', async () => {
      autonomousJobs.createJob.mockResolvedValue({ id: 'j1' });

      const response = await request(app)
        .post('/api/cos/jobs')
        .send({ name: 'Context Task', type: 'agent', promptTemplate: 'test', dataInputs: ['project-goals', 'open-issues'] });

      expect(response.status).toBe(200);
      expect(autonomousJobs.createJob).toHaveBeenCalledWith(
        expect.objectContaining({ dataInputs: ['project-goals', 'open-issues'] })
      );
    });

    it('rejects a malformed configuration form', async () => {
      const bad = [{ key: 'size', label: 'Size', type: 'select' }]; // a choice field with no choices
      const response = await request(app)
        .post('/api/cos/jobs')
        .send({ name: 'Parameterized', type: 'agent', promptTemplate: 'test', formFields: bad });

      expect(response.status).toBe(400);
      expect(autonomousJobs.createJob).not.toHaveBeenCalled();
    });

    it('should reject unknown data input ids', async () => {
      const response = await request(app)
        .post('/api/cos/jobs')
        .send({ name: 'Bad Context Task', type: 'agent', promptTemplate: 'test', dataInputs: ['unknown'] });

      expect(response.status).toBe(400);
      expect(autonomousJobs.createJob).not.toHaveBeenCalled();
    });

    it('should reject an effort value outside EFFORT_LEVELS', async () => {
      const response = await request(app)
        .post('/api/cos/jobs')
        .send({ name: 'Bad Effort', type: 'agent', promptTemplate: 'test', effort: 'bogus' });

      expect(response.status).toBe(400);
      expect(autonomousJobs.createJob).not.toHaveBeenCalled();
    });
  });

  describe('PUT /api/cos/jobs/:id', () => {
    it('should update a job', async () => {
      autonomousJobs.updateJob.mockResolvedValue({ id: 'j1', name: 'Updated' });

      const response = await request(app)
        .put('/api/cos/jobs/j1')
        .send({ name: 'Updated' });

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(autonomousJobs.updateJob.mock.calls[0][0]).toBe('j1');
    });

    it.each(['9:00', '25:00'])('rejects invalid scheduledTime %s on update', async (scheduledTime) => {
      const response = await request(app).put('/api/cos/jobs/j1').send({ scheduledTime })
      expect(response.status).toBe(400)
      expect(autonomousJobs.updateJob).not.toHaveBeenCalled()
    })

    it.each(['', null])('accepts empty scheduledTime %s as no time on update', async (scheduledTime) => {
      autonomousJobs.updateJob.mockResolvedValue({ id: 'j1' })
      const response = await request(app).put('/api/cos/jobs/j1').send({ scheduledTime })
      expect(response.status).toBe(200)
      expect(autonomousJobs.updateJob).toHaveBeenCalledWith('j1', expect.objectContaining({ scheduledTime: null }))
    })

    it('accepts a well-formed scheduledTime on create and update', async () => {
      autonomousJobs.createJob.mockResolvedValue({ id: 'j1' })
      autonomousJobs.updateJob.mockResolvedValue({ id: 'j1' })
      const created = await request(app).post('/api/cos/jobs').send({ name: 'Timed', type: 'agent', promptTemplate: 'x', scheduledTime: '09:00' })
      const updated = await request(app).put('/api/cos/jobs/j1').send({ scheduledTime: '09:00' })
      expect(created.status).toBe(200)
      expect(updated.status).toBe(200)
    })

    it('forwards config and executionOptions to updateJob, including null config clear', async () => {
      autonomousJobs.updateJob.mockResolvedValue({ id: 'j1' });
      const config = { dailyJoke: true };

      await request(app).put('/api/cos/jobs/j1').send({ config, executionOptions: { serviceTier: 'standard' } });
      expect(autonomousJobs.updateJob.mock.calls[0][1]).toMatchObject({ config, executionOptions: { serviceTier: 'standard' } });

      autonomousJobs.updateJob.mockClear();
      await request(app).put('/api/cos/jobs/j1').send({ config: null });
      expect(autonomousJobs.updateJob.mock.calls[0][1].config).toBeNull();
    });

    it('returns 400 when the service refuses a script type conversion', async () => {
      const error = Object.assign(new Error('Script job types cannot be changed through the jobs API'), { status: 400 })
      autonomousJobs.updateJob.mockRejectedValue(error)
      const response = await request(app).put('/api/cos/jobs/j1').send({ type: 'script' })
      expect(response.status).toBe(400)
    })

    it('should return 404 if job not found', async () => {
      autonomousJobs.updateJob.mockResolvedValue(null);

      const response = await request(app)
        .put('/api/cos/jobs/j999')
        .send({ name: 'Fail' });

      expect(response.status).toBe(404);
    });

    it('re-aims a job by sending values alone, without restating the field design', async () => {
      // `updateJob` skips only `undefined`, so the stored definitions survive an
      // update that names just the values — which is what editing one knob sends.
      autonomousJobs.updateJob.mockResolvedValue({ id: 'j1' });

      const response = await request(app)
        .put('/api/cos/jobs/j1')
        .send({ formValues: { topic: 'a different subject' } });

      expect(response.status).toBe(200);
      expect(autonomousJobs.updateJob).toHaveBeenCalledWith('j1', { formValues: { topic: 'a different subject' } });
    });

    it('un-scopes a job to global when the client sends empty appId', async () => {
      autonomousJobs.updateJob.mockResolvedValue({ id: 'j1', appId: null });

      // The Global picker sends appId:'' (or null); the schema maps '' → null so
      // updateJob actually clears the scope (it only skips `undefined`).
      const response = await request(app)
        .put('/api/cos/jobs/j1')
        .send({ name: 'Now Global', appId: '' });

      expect(response.status).toBe(200);
      expect(autonomousJobs.updateJob).toHaveBeenCalledWith(
        'j1',
        expect.objectContaining({ appId: null })
      );
    });

    it('clears cron timing when switching a job back to interval mode', async () => {
      autonomousJobs.updateJob.mockResolvedValue({ id: 'j1', cronExpression: null });

      const response = await request(app)
        .put('/api/cos/jobs/j1')
        .send({ interval: 'daily', cronExpression: null, scheduledTime: '09:00' });

      expect(response.status).toBe(200);
      expect(autonomousJobs.updateJob).toHaveBeenCalledWith(
        'j1',
        expect.objectContaining({ interval: 'daily', cronExpression: null, scheduledTime: '09:00' })
      );
    });

    it('forwards scheduleAnchor on create and update, and rejects a non-integer weekday', async () => {
      autonomousJobs.updateJob.mockResolvedValue({ id: 'j1' });
      autonomousJobs.createJob.mockResolvedValue({ id: 'j2' });

      const put = (body) => request(app).put('/api/cos/jobs/j1').send(body);
      expect((await put({ scheduleAnchor: 4 })).status).toBe(200);
      expect(autonomousJobs.updateJob).toHaveBeenCalledWith('j1', expect.objectContaining({ scheduleAnchor: 4 }));

      const created = await request(app).post('/api/cos/jobs')
        .send({ name: 'W', type: 'agent', interval: 'weekly', scheduledTime: '03:00', scheduleAnchor: 1, promptTemplate: 'x' });
      expect(created.status).toBe(200);
      expect(autonomousJobs.createJob).toHaveBeenCalledWith(expect.objectContaining({ scheduleAnchor: 1 }));

      expect((await put({ scheduleAnchor: 1.5 })).status).toBe(400);
    });
  });

  describe('POST /api/cos/jobs/:id/toggle', () => {
    it('should toggle job enabled state', async () => {
      autonomousJobs.toggleJob.mockImplementationOnce(async (id) => {
        expect(currentWriteOrigin()).toBe('this-tab');
        return { id, enabled: false };
      });

      const response = await request(app).post('/api/cos/jobs/j1/toggle').set('X-PortOS-Origin', 'this-tab');

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(autonomousJobs.toggleJob.mock.calls[0][0]).toBe('j1');
    });

    it('should return 404 if job not found', async () => {
      autonomousJobs.toggleJob.mockResolvedValue(null);

      const response = await request(app).post('/api/cos/jobs/j999/toggle');

      expect(response.status).toBe(404);
    });
  });

  describe('POST /api/cos/jobs/:id/trigger', () => {
    it('should trigger a shell job', async () => {
      autonomousJobs.getJob.mockResolvedValue({ id: 'j1', type: 'shell' });
      autonomousJobs.isShellJob.mockReturnValue(true);
      autonomousJobs.executeShellJob.mockResolvedValue({ success: true, output: 'ok' });

      const response = await request(app).post('/api/cos/jobs/j1/trigger');

      expect(response.status).toBe(200);
      expect(response.body.type).toBe('shell');
      expect(response.body.status).toBe('completed');
      expect(autonomousJobs.executeShellJob).toHaveBeenCalledWith(expect.objectContaining({ id: 'j1' }), { manual: true });
    });

    it('preserves the standard server error for unexpected shell job faults', async () => {
      autonomousJobs.getJob.mockResolvedValue({ id: 'j1', type: 'shell' });
      autonomousJobs.isShellJob.mockReturnValue(true);
      autonomousJobs.executeShellJob.mockRejectedValue(new Error('command failed'));

      const response = await request(app).post('/api/cos/jobs/j1/trigger');

      expect(response.status).toBe(500);
      expect(response.body).toMatchObject({ error: 'command failed', code: 'INTERNAL_ERROR' });
      expect(response.body).not.toHaveProperty('success');
    });

    it.each([
      ['shell', { success: false, error: 'command failed', reason: 'fallback', exitCode: 7 }, 'command failed', 7],
      ['script', { success: false, reason: 'handler refused' }, 'handler refused', null],
    ])('returns 502 for a reported %s execution failure', async (type, result, error, exitCode) => {
      autonomousJobs.getJob.mockResolvedValue({ id: 'j1', type });
      autonomousJobs.isShellJob.mockReturnValue(type === 'shell');
      autonomousJobs.isScriptJob.mockReturnValue(type === 'script');
      const execute = type === 'shell' ? autonomousJobs.executeShellJob : autonomousJobs.executeScriptJob;
      execute.mockResolvedValue(result);

      const response = await request(app).post('/api/cos/jobs/j1/trigger');

      expect(response.status).toBe(502);
      expect(response.body).toMatchObject({
        error,
        code: 'JOB_EXECUTION_FAILED',
        context: { exitCode, type }
      });
    });

    it.each([
      ['shell', 'command exited with code 7', 7],
      ['script', 'handler failed', null],
    ])('returns 502 for a rejected %s execution failure', async (type, message, exitCode) => {
      autonomousJobs.getJob.mockResolvedValue({ id: 'j1', type });
      autonomousJobs.isShellJob.mockReturnValue(type === 'shell');
      autonomousJobs.isScriptJob.mockReturnValue(type === 'script');
      const execute = type === 'shell' ? autonomousJobs.executeShellJob : autonomousJobs.executeScriptJob;
      execute.mockRejectedValue(Object.assign(new Error(message), { code: 'JOB_EXECUTION_FAILED', exitCode: exitCode ?? undefined }));

      const response = await request(app).post('/api/cos/jobs/j1/trigger');

      expect(response.status).toBe(502);
      expect(response.body).toMatchObject({
        error: message,
        code: 'JOB_EXECUTION_FAILED',
        context: { exitCode, type }
      });
    });

    it('should trigger a script job', async () => {
      autonomousJobs.getJob.mockResolvedValue({ id: 'j1', type: 'script' });
      autonomousJobs.isShellJob.mockReturnValue(false);
      autonomousJobs.isScriptJob.mockReturnValue(true);
      autonomousJobs.executeScriptJob.mockResolvedValue({ success: true });

      const response = await request(app).post('/api/cos/jobs/j1/trigger');

      expect(response.status).toBe(200);
      expect(response.body.type).toBe('script');
      expect(response.body.status).toBe('completed');
    });

    it('preserves the standard server error for unexpected script job faults', async () => {
      autonomousJobs.getJob.mockResolvedValue({ id: 'j1', type: 'script' });
      autonomousJobs.isShellJob.mockReturnValue(false);
      autonomousJobs.isScriptJob.mockReturnValue(true);
      autonomousJobs.executeScriptJob.mockRejectedValue(new Error('handler failed'));

      const response = await request(app).post('/api/cos/jobs/j1/trigger');

      expect(response.status).toBe(500);
      expect(response.body).toMatchObject({ error: 'handler failed', code: 'INTERNAL_ERROR' });
      expect(response.body).not.toHaveProperty('success');
    });

    it('should trigger an agent job', async () => {
      autonomousJobs.getJob.mockResolvedValue({ id: 'j1', type: 'agent', name: 'Review' });
      autonomousJobs.isShellJob.mockReturnValue(false);
      autonomousJobs.isScriptJob.mockReturnValue(false);
      autonomousJobs.generateTaskFromJob.mockResolvedValue({ description: 'Review', priority: 'MEDIUM' });
      addTask.mockResolvedValue({ id: 'task-1' });
      forceSpawnTask.mockResolvedValue({ success: true, taskId: 'task-1' });

      const response = await request(app).post('/api/cos/jobs/j1/trigger');

      expect(response.status).toBe(200);
      expect(response.body.type).toBe('agent');
      expect(response.body.status).toBe('queued');
      expect(response.body.started).toBe(true);
      expect(response.body.taskId).toBe('task-1');
      expect(forceSpawnTask).toHaveBeenCalledWith('task-1');
    });

    it('carries the job executionOptions onto the queued task', async () => {
      autonomousJobs.getJob.mockResolvedValue({ id: 'j1', type: 'agent', name: 'Review' });
      autonomousJobs.isShellJob.mockReturnValue(false);
      autonomousJobs.isScriptJob.mockReturnValue(false);
      autonomousJobs.generateTaskFromJob.mockResolvedValue({ description: 'Review', priority: 'MEDIUM', metadata: { executionOptions: { serviceTier: 'fast' } } });
      addTask.mockResolvedValue({ id: 'task-1' });
      forceSpawnTask.mockResolvedValue({ success: true, taskId: 'task-1' });

      await request(app).post('/api/cos/jobs/j1/trigger');

      expect(addTask.mock.calls[0][0]).toMatchObject({ executionOptions: { serviceTier: 'fast' } });
    });

    it.each([
      [PR_COMPLETIONS.LEAVE_OPEN, PR_COMPLETIONS.LEAVE_OPEN],
      [PR_COMPLETIONS.DRAFT, PR_COMPLETIONS.LEAVE_OPEN],
      [PR_COMPLETIONS.REVIEW_THEN_MERGE, PR_COMPLETIONS.REVIEW_THEN_MERGE],
    ])('queues the stored %s PR policy on Run now', async (prCompletion, completion) => {
      autonomousJobs.getJob.mockResolvedValue({
        id: 'j1', type: 'agent', name: 'Review', promptTemplate: 'Review the changes',
        taskMetadata: { useWorktree: true, openPR: true, prCompletion }
      });
      autonomousJobs.isShellJob.mockReturnValue(false);
      autonomousJobs.isScriptJob.mockReturnValue(false);
      autonomousJobs.generateTaskFromJob.mockImplementationOnce(generateTaskFromJob);
      addTask.mockImplementationOnce((data, type) => buildQueuedTask(data, type));
      forceSpawnTask.mockResolvedValue({ success: true });

      const response = await request(app).post('/api/cos/jobs/j1/trigger');

      expect(response.status).toBe(200);
      expect(addTask).toHaveBeenCalledWith(expect.objectContaining({ prCompletion }), 'internal', { suppressDequeue: true });
      const queued = await addTask.mock.results[0].value;
      expect(queued.metadata.prCompletion).toBe(prCompletion);
      expect(resolvePrCompletion(queued.metadata)).toBe(completion);
    });

    it('records the file-issues mode on the Run now task', async () => {
      autonomousJobs.getJob.mockResolvedValue({
        id: 'j1', type: 'agent', name: 'Audit', promptTemplate: 'Audit the changes',
        taskMetadata: { fileIssues: true }
      });
      autonomousJobs.isShellJob.mockReturnValue(false);
      autonomousJobs.isScriptJob.mockReturnValue(false);
      autonomousJobs.generateTaskFromJob.mockImplementationOnce(generateTaskFromJob);
      addTask.mockImplementationOnce((data, type) => buildQueuedTask(data, type));
      forceSpawnTask.mockResolvedValue({ success: true });

      const response = await request(app).post('/api/cos/jobs/j1/trigger');

      expect(response.status).toBe(200);
      const queued = await addTask.mock.results[0].value;
      expect(queued.metadata.fileIssues).toBe(true);
    });

    it('re-aims one run with the request body values without touching the stored job', async () => {
      const storedJob = {
        id: 'j1',
        type: 'agent',
        name: 'Review',
        formFields: [
          { key: 'subject', label: 'Subject', type: 'text' },
          { key: 'depth', label: 'Depth', type: 'text' }
        ],
        formValues: { subject: 'Saved subject', depth: 'shallow' }
      };
      autonomousJobs.getJob.mockResolvedValue(storedJob);
      autonomousJobs.isShellJob.mockReturnValue(false);
      autonomousJobs.isScriptJob.mockReturnValue(false);
      autonomousJobs.generateTaskFromJob.mockResolvedValue({ description: 'Review', priority: 'MEDIUM' });
      addTask.mockResolvedValue({ id: 'task-1' });
      forceSpawnTask.mockResolvedValue({ success: true, taskId: 'task-1' });

      const response = await request(app)
        .post('/api/cos/jobs/j1/trigger')
        .send({ formValues: { subject: 'One-off subject' } });

      expect(response.status).toBe(200);
      // Merged over the stored values for THIS run: the untouched field keeps
      // its saved value, and nothing is written back to the job.
      expect(autonomousJobs.generateTaskFromJob).toHaveBeenCalledWith(expect.objectContaining({
        formValues: { subject: 'One-off subject', depth: 'shallow' }
      }));
      expect(storedJob.formValues).toEqual({ subject: 'Saved subject', depth: 'shallow' });
      expect(autonomousJobs.updateJob).not.toHaveBeenCalled();
    });

    it('names the re-aimed values in the description so a second aim is not deduped away', async () => {
      const storedJob = {
        id: 'j1',
        type: 'agent',
        name: 'Review',
        formFields: [
          { key: 'subject', label: 'Subject', type: 'text' },
          { key: 'depth', label: 'Depth', type: 'text' }
        ],
        formValues: { subject: 'Saved subject', depth: 'shallow' }
      };
      autonomousJobs.getJob.mockResolvedValue(storedJob);
      autonomousJobs.isShellJob.mockReturnValue(false);
      autonomousJobs.isScriptJob.mockReturnValue(false);
      autonomousJobs.generateTaskFromJob.mockResolvedValue({ description: 'Review', priority: 'MEDIUM' });
      addTask.mockResolvedValue({ id: 'task-1' });
      forceSpawnTask.mockResolvedValue({ success: true, taskId: 'task-1' });

      await request(app).post('/api/cos/jobs/j1/trigger').send({ formValues: { subject: 'One-off subject' } });

      // addTask dedupes on the description's FIRST LINE + app, and the run
      // configuration rides at the end of the prompt where that key never
      // reaches it — so without the changed value named here, aiming this job
      // somewhere else while the first run is still queued is silently dropped.
      expect(addTask).toHaveBeenCalledWith(
        expect.objectContaining({ description: expect.stringContaining('Review — Subject: One-off subject') }),
        'internal',
        expect.anything()
      );
    });

    it('leaves the description alone when the run matches the saved configuration', async () => {
      autonomousJobs.getJob.mockResolvedValue({
        id: 'j1',
        type: 'agent',
        name: 'Review',
        formFields: [{ key: 'subject', label: 'Subject', type: 'text' }],
        formValues: { subject: 'Saved subject' }
      });
      autonomousJobs.isShellJob.mockReturnValue(false);
      autonomousJobs.isScriptJob.mockReturnValue(false);
      autonomousJobs.generateTaskFromJob.mockResolvedValue({ description: 'Review', priority: 'MEDIUM' });
      addTask.mockResolvedValue({ id: 'task-1' });
      forceSpawnTask.mockResolvedValue({ success: true, taskId: 'task-1' });

      await request(app).post('/api/cos/jobs/j1/trigger').send({ formValues: { subject: 'Saved subject' } });

      // Re-running a job as saved is the SAME piece of work, so it must keep the
      // plain description and stay dedupable against the run already queued.
      expect(addTask).toHaveBeenCalledWith(
        expect.objectContaining({ description: 'Review' }),
        'internal',
        expect.anything()
      );
    });

    it('rejects a malformed one-off run configuration', async () => {
      autonomousJobs.getJob.mockResolvedValue({ id: 'j1', type: 'agent', name: 'Review' });
      autonomousJobs.isShellJob.mockReturnValue(false);
      autonomousJobs.isScriptJob.mockReturnValue(false);

      const response = await request(app)
        .post('/api/cos/jobs/j1/trigger')
        .send({ formValues: { subject: { nested: true } } });

      expect(response.status).toBe(400);
      expect(autonomousJobs.generateTaskFromJob).not.toHaveBeenCalled();
    });

    it('should forward app scope + git options into addTask for an app-scoped agent job', async () => {
      autonomousJobs.getJob.mockResolvedValue({ id: 'j1', type: 'agent', name: 'App Review' });
      autonomousJobs.isShellJob.mockReturnValue(false);
      autonomousJobs.isScriptJob.mockReturnValue(false);
      autonomousJobs.generateTaskFromJob.mockResolvedValue({
        description: 'Review',
        priority: 'MEDIUM',
        metadata: {
          autonomousJob: true,
          jobId: 'j1',
          app: 'app-xyz',
          useWorktree: true,
          openPR: true,
          simplify: false,
          provider: 'anthropic',
          model: 'claude-opus-4-8',
          effort: 'high',
          prompt: 'Review\n\n## Preloaded task data\nSnapshot'
        }
      });
      addTask.mockResolvedValue({ id: 'task-2' });
      forceSpawnTask.mockResolvedValue({ success: true, taskId: 'task-2' });

      const response = await request(app).post('/api/cos/jobs/j1/trigger');

      expect(response.status).toBe(200);
      expect(addTask).toHaveBeenCalledWith(
        expect.objectContaining({
          app: 'app-xyz',
          useWorktree: true,
          openPR: true,
          simplify: false,
          provider: 'anthropic',
          model: 'claude-opus-4-8',
          effort: 'high',
          prompt: 'Review\n\n## Preloaded task data\nSnapshot',
          autonomousJob: true,
          jobId: 'j1'
        }),
        'internal',
        { suppressDequeue: true }
      );
      expect(forceSpawnTask).toHaveBeenCalledWith('task-2');
    });

    it('should preserve the no-change success contract when Run now queues an agent job', async () => {
      autonomousJobs.getJob.mockResolvedValue({ id: 'j1', type: 'agent', name: 'Catalog audit' });
      autonomousJobs.isShellJob.mockReturnValue(false);
      autonomousJobs.isScriptJob.mockReturnValue(false);
      autonomousJobs.generateTaskFromJob.mockResolvedValue({
        description: 'Audit catalogs',
        priority: 'MEDIUM',
        metadata: {
          autonomousJob: true,
          jobId: 'j1',
          useWorktree: true,
          openPR: true,
          noChangeSuccess: true,
        }
      });
      addTask.mockResolvedValue({ id: 'task-no-change' });
      forceSpawnTask.mockResolvedValue({ success: true, taskId: 'task-no-change' });

      const response = await request(app).post('/api/cos/jobs/j1/trigger');

      expect(response.status).toBe(200);
      expect(addTask).toHaveBeenCalledWith(
        expect.objectContaining({ autonomousJob: true, jobId: 'j1', noChangeSuccess: true }),
        'internal',
        { suppressDequeue: true }
      );
    });

    it('should forward provider + model overrides into addTask', async () => {
      autonomousJobs.getJob.mockResolvedValue({ id: 'j1', type: 'agent', name: 'Pinned Review' });
      autonomousJobs.isShellJob.mockReturnValue(false);
      autonomousJobs.isScriptJob.mockReturnValue(false);
      autonomousJobs.generateTaskFromJob.mockResolvedValue({
        description: 'Review',
        priority: 'MEDIUM',
        metadata: { provider: 'anthropic', model: 'claude-opus-4-8', effort: 'high' }
      });
      addTask.mockResolvedValue({ id: 'task-3' });
      forceSpawnTask.mockResolvedValue({ success: true, taskId: 'task-3' });

      const response = await request(app).post('/api/cos/jobs/j1/trigger');

      expect(response.status).toBe(200);
      expect(addTask).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'anthropic', model: 'claude-opus-4-8', effort: 'high' }),
        'internal',
        { suppressDequeue: true }
      );
      expect(forceSpawnTask).toHaveBeenCalledWith('task-3');
    });

    it.each([
      ['stays queued', 'No available agent slots (1/1)', 'pending', 'No available agent slots (1/1). The task stays in the queue.'],
      ['was started meanwhile', 'Task is in_progress, not pending', 'in_progress', 'Task is in_progress, not pending'],
    ])('reports a refused start, and where a task that %s is', async (_case, refusal, status, error) => {
      autonomousJobs.getJob.mockResolvedValue({ id: 'j1', type: 'agent', name: 'Review' });
      autonomousJobs.isShellJob.mockReturnValue(false);
      autonomousJobs.isScriptJob.mockReturnValue(false);
      autonomousJobs.generateTaskFromJob.mockResolvedValue({ description: 'Review', priority: 'MEDIUM' });
      addTask.mockResolvedValue({ id: 'task-4' });
      forceSpawnTask.mockResolvedValue({ error: refusal });
      getTaskById.mockResolvedValue({ id: 'task-4', status });

      const response = await request(app).post('/api/cos/jobs/j1/trigger');

      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({
        error,
        code: 'JOB_SPAWN_REFUSED',
        context: { taskId: 'task-4', status }
      });
    });

    it('should return 404 if job not found', async () => {
      autonomousJobs.getJob.mockResolvedValue(null);

      const response = await request(app).post('/api/cos/jobs/j999/trigger');

      expect(response.status).toBe(404);
    });

    it('should handle failed agent task queuing', async () => {
      autonomousJobs.getJob.mockResolvedValue({ id: 'j1', type: 'agent', name: 'Review' });
      autonomousJobs.isShellJob.mockReturnValue(false);
      autonomousJobs.isScriptJob.mockReturnValue(false);
      autonomousJobs.generateTaskFromJob.mockResolvedValue({ description: 'Review', priority: 'MEDIUM' });
      addTask.mockResolvedValue(null);

      const response = await request(app).post('/api/cos/jobs/j1/trigger');

      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({
        error: 'Task was not queued',
        code: 'JOB_NOT_QUEUED',
        context: { taskId: null, status: 'skipped' }
      });
      expect(forceSpawnTask).not.toHaveBeenCalled();
    });

    it('returns success for an equivalent queued task without spawning again', async () => {
      autonomousJobs.getJob.mockResolvedValue({ id: 'j1', type: 'agent', name: 'Review' });
      autonomousJobs.isShellJob.mockReturnValue(false);
      autonomousJobs.isScriptJob.mockReturnValue(false);
      autonomousJobs.generateTaskFromJob.mockResolvedValue({ description: 'Review', priority: 'MEDIUM' });
      addTask.mockResolvedValue({ id: 'task-1', status: 'pending', duplicate: true });

      const response = await request(app).post('/api/cos/jobs/j1/trigger');

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ success: true, duplicate: true, taskId: 'task-1' });
      expect(forceSpawnTask).not.toHaveBeenCalled();
    });

    it('reports a blocked task that could not be requeued', async () => {
      autonomousJobs.getJob.mockResolvedValue({ id: 'j1', type: 'agent', name: 'Review' });
      autonomousJobs.isShellJob.mockReturnValue(false);
      autonomousJobs.isScriptJob.mockReturnValue(false);
      autonomousJobs.generateTaskFromJob.mockResolvedValue({ description: 'Review', priority: 'MEDIUM' });
      addTask.mockResolvedValue({ id: 'task-1', status: 'blocked', duplicate: true });
      reviveBlockedTask.mockResolvedValue({ error: 'Task changed before retry' });

      const response = await request(app).post('/api/cos/jobs/j1/trigger');

      expect(reviveBlockedTask).toHaveBeenCalledWith('task-1', expect.any(Object), 'internal', { expectedStatus: 'blocked' });
      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({
        error: 'Task changed before retry',
        code: 'JOB_NOT_QUEUED',
        context: { taskId: 'task-1', status: 'blocked' }
      });
    });
  });

  describe('DELETE /api/cos/jobs/:id', () => {
    it('should delete a job', async () => {
      autonomousJobs.deleteJob.mockResolvedValue(true);

      const response = await request(app).delete('/api/cos/jobs/j1');

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(autonomousJobs.deleteJob.mock.calls[0][0]).toBe('j1');
    });

    it('should return 404 if job not found', async () => {
      autonomousJobs.deleteJob.mockResolvedValue(false);

      const response = await request(app).delete('/api/cos/jobs/j999');

      expect(response.status).toBe(404);
    });
  });
});
