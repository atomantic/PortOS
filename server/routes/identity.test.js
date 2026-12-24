import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware, ServerError } from '../lib/errorHandler.js';

vi.mock('../services/identity.js', async (importOriginal) => ({
  ...await importOriginal(),
  getGoals: vi.fn(),
  getGoalsTree: vi.fn(),
  setBirthDate: vi.fn(),
  createGoal: vi.fn(),
  updateGoal: vi.fn(),
  deleteGoal: vi.fn(),
  addMilestone: vi.fn(),
  updateMilestone: vi.fn(),
  deleteMilestone: vi.fn(),
  completeMilestone: vi.fn(),
  addProgressEntry: vi.fn(),
  deleteProgressEntry: vi.fn(),
  linkActivity: vi.fn(),
  unlinkActivity: vi.fn(),
  linkCalendarToGoal: vi.fn(),
  unlinkCalendarFromGoal: vi.fn(),
  updateGoalProgress: vi.fn(),
  addTodo: vi.fn(),
  updateTodo: vi.fn(),
  deleteTodo: vi.fn(),
  completeMilestoneTask: vi.fn(),
  updateMilestoneTask: vi.fn(),
  addMilestoneTask: vi.fn(),
  deleteMilestoneTask: vi.fn(),
  updateProgressEntry: vi.fn(),
  checkInGoal: vi.fn(),
}));
vi.mock('../services/tracks/index.js', () => ({ listTrackSummaries: async () => [{ id: 't1', title: 'Example track', audioFilename: 't1.mp3', createdAt: '2026-02-01T10:00:00.000Z' }] }));
vi.mock('../services/goalCalendarScheduler.js', () => ({
  scheduleTimeBlocks: vi.fn(), removeScheduledEvents: vi.fn(), rescheduleTimeBlocks: vi.fn(),
}));

import * as identityService from '../services/identity.js';
import { removeScheduledEvents } from '../services/goalCalendarScheduler.js';
import identityRoutes from './identity.js';

const app = express();
app.use(express.json());
app.use('/api/digital-twin/identity', identityRoutes);
app.use(errorMiddleware);
const BASE = '/api/digital-twin/identity';

beforeEach(() => vi.clearAllMocks());

describe('/api/digital-twin/identity goals', () => {
  const mutationCases = [
    { method: 'updateGoal', request: () => request(app).put(`${BASE}/goals/g1`).send({ title: 'Updated' }), invalid: () => request(app).put(`${BASE}/goals/g1`).send({ title: '' }), status: 200 },
    { method: 'addMilestone', request: () => request(app).post(`${BASE}/goals/g1/milestones`).send({ title: 'Milestone' }), invalid: () => request(app).post(`${BASE}/goals/g1/milestones`).send({}), status: 201 },
    { method: 'updateMilestone', request: () => request(app).put(`${BASE}/goals/g1/milestones/m1`).send({ title: 'Draft two' }), invalid: () => request(app).put(`${BASE}/goals/g1/milestones/m1`).send({ title: ' ' }), status: 200 },
    { method: 'completeMilestone', request: () => request(app).put(`${BASE}/goals/g1/milestones/m1/complete`), status: 200 },
    { method: 'addProgressEntry', request: () => request(app).post(`${BASE}/goals/g1/progress`).send({ date: '2026-01-01', note: 'Progress' }), invalid: () => request(app).post(`${BASE}/goals/g1/progress`).send({ date: 'bad', note: '' }), status: 201 },
    { method: 'deleteProgressEntry', request: () => request(app).delete(`${BASE}/goals/g1/progress/p1`), status: 204 },
    { method: 'linkActivity', request: () => request(app).post(`${BASE}/goals/g1/activities`).send({ activityName: 'Running', requiredFrequency: null }), invalid: () => request(app).post(`${BASE}/goals/g1/activities`).send({ activityName: '' }), status: 200 },
    { method: 'unlinkActivity', request: () => request(app).delete(`${BASE}/goals/g1/activities/Running`), status: 200 },
    { method: 'linkCalendarToGoal', request: () => request(app).post(`${BASE}/goals/g1/calendars`).send({ subcalendarId: 'cal1', subcalendarName: 'Calendar' }), invalid: () => request(app).post(`${BASE}/goals/g1/calendars`).send({ subcalendarId: '' }), status: 200 },
    { method: 'unlinkCalendarFromGoal', request: () => request(app).delete(`${BASE}/goals/g1/calendars/cal1`), status: 200 },
    { method: 'updateGoalProgress', request: () => request(app).put(`${BASE}/goals/g1/progress`).send({ value: 50 }), invalid: () => request(app).put(`${BASE}/goals/g1/progress`).send({ value: 101 }), status: 200 },
    { method: 'addTodo', request: () => request(app).post(`${BASE}/goals/g1/todos`).send({ title: 'Task' }), invalid: () => request(app).post(`${BASE}/goals/g1/todos`).send({ title: '' }), status: 201 },
    { method: 'updateTodo', request: () => request(app).put(`${BASE}/goals/g1/todos/t1`).send({ status: 'done' }), invalid: () => request(app).put(`${BASE}/goals/g1/todos/t1`).send({ status: 'invalid' }), status: 200 },
    { method: 'deleteTodo', request: () => request(app).delete(`${BASE}/goals/g1/todos/t1`), status: 200 },
    { method: 'updateMilestoneTask', request: () => request(app).put(`${BASE}/goals/g1/milestones/m1/tasks/t1`).send({ title: 'Measure', priority: 'high', estimateMinutes: null }), invalid: () => request(app).put(`${BASE}/goals/g1/milestones/m1/tasks/t1`).send({ title: '' }), status: 200 },
    { method: 'addMilestoneTask', request: () => request(app).post(`${BASE}/goals/g1/milestones/m1/tasks`).send({ title: 'Measure' }), invalid: () => request(app).post(`${BASE}/goals/g1/milestones/m1/tasks`).send({ title: '' }), status: 201 },
    { method: 'deleteMilestoneTask', request: () => request(app).delete(`${BASE}/goals/g1/milestones/m1/tasks/t1`), status: 200 },
    { method: 'updateProgressEntry', request: () => request(app).put(`${BASE}/goals/g1/progress/p1`).send({ note: 'Practised', durationMinutes: null }), invalid: () => request(app).put(`${BASE}/goals/g1/progress/p1`).send({ note: ' ' }), status: 200 },
    { method: 'completeMilestoneTask', request: () => request(app).put(`${BASE}/goals/g1/milestones/m1/tasks/t1/complete`), status: 200 },
  ];

  it.each(mutationCases)('$method returns 404 for a missing record and its success status otherwise', async ({ method, request: makeRequest, status }) => {
    identityService[method].mockResolvedValueOnce(null);
    expect((await makeRequest()).status).toBe(404);

    identityService[method].mockResolvedValueOnce({ id: 'result' });
    expect((await makeRequest()).status).toBe(status);
    expect(identityService[method]).toHaveBeenCalledTimes(2);
  });

  it.each(mutationCases.filter(({ invalid }) => invalid))('$method rejects invalid input before calling the service', async ({ method, invalid }) => {
    const res = await invalid();
    expect(res.status).toBe(400);
    expect(identityService[method]).not.toHaveBeenCalled();
  });

  it('creates a check-in with status 201 and rejects invalid input before calling the service', async () => {
    identityService.checkInGoal.mockResolvedValue({ id: 'check-in' });
    expect((await request(app).post(`${BASE}/goals/g1/check-in`).send({})).status).toBe(201);

    identityService.checkInGoal.mockClear();
    expect((await request(app).post(`${BASE}/goals/g1/check-in`).send({ providerId: '' })).status).toBe(400);
    expect(identityService.checkInGoal).not.toHaveBeenCalled();
  });

  it('serves the goals tree with what PortOS recorded for each goal, and leaves the goals as they are', async () => {
    const flat = [
      { id: 'g1', status: 'active', category: 'creative', featureAreas: ['music'], createdDate: '2026-01-01', progress: 10 },
      { id: 'g2', status: 'active', category: 'family', createdDate: '2026-01-01', progress: 10 },
    ];
    identityService.getGoalsTree.mockResolvedValue({ roots: flat, flat });
    const { body } = await request(app).get(`${BASE}/goals/tree`);
    expect(body).toEqual({ roots: flat, flat, evidence: {
      g1: { sinceCheckIn: false, areas: [{ area: 'music', count: 1, newest: { title: 'Example track', to: '/music/tracks/t1' } }] },
    } });
  });

  it('creates a goal with the schema defaults filled in', async () => {
    identityService.createGoal.mockImplementation(async (data) => ({ id: 'g1', ...data }));
    const res = await request(app).post(`${BASE}/goals`).send({ title: 'Run a marathon' });
    expect(res.status).toBe(201);
    expect(identityService.createGoal).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Run a marathon', horizon: '5-year', category: 'mastery', goalType: 'standard', parentId: null, tags: [],
    }));
  });

  it('refuses a goal without a title and a birth date in the future', async () => {
    expect((await request(app).post(`${BASE}/goals`).send({ description: 'x' })).status).toBe(400);
    expect(identityService.createGoal).not.toHaveBeenCalled();

    const future = await request(app).put(`${BASE}/goals/birth-date`).send({ birthDate: '2999-01-01' });
    expect(future.status).toBe(400);
    expect(identityService.setBirthDate).not.toHaveBeenCalled();

    identityService.setBirthDate.mockResolvedValue({ goals: [] });
    expect((await request(app).put(`${BASE}/goals/birth-date`).send({ birthDate: '1980-02-03' })).status).toBe(200);
    expect(identityService.setBirthDate).toHaveBeenCalledWith('1980-02-03');
  });

  it('answers 404 deleting a goal that does not exist and 204 for one that does', async () => {
    identityService.getGoals.mockResolvedValue({ goals: [{ id: 'g1', scheduledEvents: [] }] });
    identityService.deleteGoal.mockResolvedValue(false);
    expect((await request(app).delete(`${BASE}/goals/missing`)).status).toBe(404);
    identityService.deleteGoal.mockResolvedValue(true);
    expect((await request(app).delete(`${BASE}/goals/g1`)).status).toBe(204);
    expect(removeScheduledEvents).not.toHaveBeenCalled();
  });

  it('removes all time blocks, or only the coming ones of a goal or a milestone', async () => {
    removeScheduledEvents.mockResolvedValue({ deleted: 1 });
    const remove = async (query) => (await request(app).delete(`${BASE}/goals/g1/schedule${query}`)).status;
    expect(await remove('')).toBe(200);
    expect(removeScheduledEvents).toHaveBeenLastCalledWith('g1', { milestoneId: undefined, comingOnly: false });
    expect(await remove('?comingOnly=true&milestoneId=m1')).toBe(200);
    expect(removeScheduledEvents).toHaveBeenLastCalledWith('g1', { milestoneId: 'm1', comingOnly: true });
    // A misspelled option must not take out every block.
    expect(await remove('?coming=true')).toBe(400);
    expect(removeScheduledEvents).toHaveBeenCalledTimes(2);
  });

  describe('deleting a goal with time blocks in Google Calendar', () => {
    beforeEach(() => {
      identityService.getGoals.mockResolvedValue({ goals: [{ id: 'g1', scheduledEvents: [{ id: 's1' }, { id: 's2' }] }] });
      identityService.deleteGoal.mockResolvedValue(true);
    });

    it('removes the blocks, then the goal', async () => {
      removeScheduledEvents.mockResolvedValue({ deleted: 2 });
      expect((await request(app).delete(`${BASE}/goals/g1`)).status).toBe(204);
      expect(removeScheduledEvents).toHaveBeenCalledWith('g1', { milestoneId: undefined });
      expect(removeScheduledEvents.mock.invocationCallOrder[0]).toBeLessThan(identityService.deleteGoal.mock.invocationCallOrder[0]);
    });

    it('deletes the goal without a Google connection and says how many blocks stay', async () => {
      removeScheduledEvents.mockRejectedValue(new ServerError('Google OAuth not configured', { status: 401, code: 'NO_AUTH' }));
      const res = await request(app).delete(`${BASE}/goals/g1`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ timeBlocksLeft: 2 });
      expect(identityService.deleteGoal).toHaveBeenCalledWith('g1');
    });

    it('deletes one milestone with only its own blocks, and says how many stay without a Google connection', async () => {
      identityService.getGoals.mockResolvedValue({ goals: [{ id: 'g1', scheduledEvents: [{ id: 's1', milestoneId: 'm1' }, { id: 's2', milestoneId: 'm2' }] }] });
      identityService.deleteMilestone.mockResolvedValue({ id: 'g1', milestones: [] });
      removeScheduledEvents.mockResolvedValueOnce({ deleted: 1 });
      const removed = await request(app).delete(`${BASE}/goals/g1/milestones/m1`);
      expect(removed.body).toEqual({ goal: { id: 'g1', milestones: [] }, timeBlocksLeft: 0 });
      expect(removeScheduledEvents).toHaveBeenCalledExactlyOnceWith('g1', { milestoneId: 'm1' });

      removeScheduledEvents.mockRejectedValueOnce(new ServerError('Google OAuth not configured', { status: 401, code: 'NO_AUTH' }));
      expect((await request(app).delete(`${BASE}/goals/g1/milestones/m1`)).body.timeBlocksLeft).toBe(1);

      identityService.deleteMilestone.mockResolvedValue(null);
      expect((await request(app).delete(`${BASE}/goals/g1/milestones/gone`)).status).toBe(404);
    });

    it('keeps the goal when the calendar call fails', async () => {
      removeScheduledEvents.mockRejectedValue(new ServerError('1 calendar events could not be removed.', { code: 'CALENDAR_CLEANUP_FAILED' }));
      const res = await request(app).delete(`${BASE}/goals/g1`);
      expect(res.status).toBe(500);
      expect(res.body.error).toContain('could not be removed');
      expect(identityService.deleteGoal).not.toHaveBeenCalled();
    });
  });

  it('passes Express-decoded activity names through unchanged when unlinking', async () => {
    identityService.unlinkActivity.mockResolvedValue({ id: 'g1' });

    const percentName = await request(app).delete(`${BASE}/goals/g1/activities/100%25%20focus`);
    expect(percentName.status).toBe(200);
    expect(identityService.unlinkActivity).toHaveBeenCalledWith('g1', '100% focus');

    const encodedName = await request(app).delete(`${BASE}/goals/g1/activities/a%2520b`);
    expect(encodedName.status).toBe(200);
    expect(identityService.unlinkActivity).toHaveBeenLastCalledWith('g1', 'a%20b');
  });

  it('passes Express-decoded calendar identifiers through unchanged when unlinking', async () => {
    identityService.unlinkCalendarFromGoal.mockResolvedValue({ id: 'g1' });

    const res = await request(app).delete(`${BASE}/goals/g1/calendars/calendar%25id`);
    expect(res.status).toBe(200);
    expect(identityService.unlinkCalendarFromGoal).toHaveBeenCalledWith('g1', 'calendar%id');
  });

});
