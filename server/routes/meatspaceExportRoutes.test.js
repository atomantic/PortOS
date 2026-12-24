import { describe, expect, it, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { verifyMortalLoomStore } from '../services/mortalLoomSchema.js';

vi.mock('../services/meatspace/meatspaceDailyLog.js', () => ({ readLocalDailyLog: vi.fn() }));
vi.mock('../services/meatspace/meatspace.js', () => ({ getConfig: vi.fn() }));
vi.mock('../services/meatspace/meatspaceAlcohol.js', () => ({ getCustomDrinks: vi.fn() }));
vi.mock('../services/meatspace/meatspaceNicotine.js', () => ({ getCustomProducts: vi.fn() }));
vi.mock('../services/meatspace/meatspaceHealth.js', () => ({
  getBloodTests: vi.fn(), getEpigeneticTests: vi.fn(), getEyeExams: vi.fn(), normalizeBody: (body) => body,
}));
vi.mock('../services/identity.js', () => ({ getGoals: vi.fn() }));

import meatspaceExportRoutes from './meatspaceExportRoutes.js';
import { readLocalDailyLog } from '../services/meatspace/meatspaceDailyLog.js';
import { getConfig } from '../services/meatspace/meatspace.js';
import { getCustomDrinks } from '../services/meatspace/meatspaceAlcohol.js';
import { getCustomProducts } from '../services/meatspace/meatspaceNicotine.js';
import { getBloodTests, getEpigeneticTests, getEyeExams } from '../services/meatspace/meatspaceHealth.js';
import { getGoals } from '../services/identity.js';

function makeApp() {
  const app = express();
  app.use('/api/meatspace', meatspaceExportRoutes);
  app.use(errorMiddleware);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  getConfig.mockResolvedValue({
    birthDate: '1980-02-03', sex: 'female',
    lifestyle: { smokingStatus: 'never', exerciseMinutesPerWeek: 180 },
  });
  getBloodTests.mockResolvedValue({ tests: [{
    id: 'a12b3456-7890-4abc-8def-1234567890ab', date: '2026-01-02', glucose: 91,
    novelAnalyte: 4.25, createdAt: '2026-01-03T00:00:00Z', updatedAt: '2026-01-04T00:00:00Z',
    aliasIds: ['a12b3456-7890-4abc-8def-1234567890ac'],
  }] });
  getEpigeneticTests.mockResolvedValue({ tests: [
    { date: '2026-01-03', chronologicalAge: 46, biologicalAge: 44 },
    { date: '2026-01-04', biologicalAge: 43 },
  ] });
  getEyeExams.mockResolvedValue({ exams: [{ date: '2026-01-04', leftSphere: -1.25 }] });
  readLocalDailyLog.mockResolvedValue({ entries: [
    { date: '2026-01-05', alcohol: { drinks: [{ name: 'Wine', oz: 5, abv: 13, count: 0 }] }, nicotine: { items: [{ product: 'gum', mgPerUnit: 2, count: 2 }] }, body: { weightLbs: 150, fatPct: 20 } },
  ] });
  getCustomDrinks.mockResolvedValue([{ name: 'Beer', oz: 12, abv: 5 }]);
  getCustomProducts.mockResolvedValue([{ name: 'Patch', mgPerUnit: 7 }]);
  getGoals.mockResolvedValue({ goals: [{ title: 'Run', description: 'Daily', status: 'active', urgency: 0.8, createdAt: '2026-01-01T12:00:00Z', checkIns: [{ date: '2026-01-05', value: 25 }], progressHistory: [{ date: '2026-01-01', value: 99 }], milestones: [{ title: 'Start', completedAt: null }] }] });
});

describe('GET /api/meatspace/export/mortalloom', () => {
  it('aggregates configured health sources and daily entries into the export schema', async () => {
    const response = await request(makeApp()).get('/api/meatspace/export/mortalloom');

    expect(response.status).toBe(200);
    expect(response.headers['content-disposition']).toContain('MortalLoom-export.json');
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.body.profile).toMatchObject({ birthDate: '1980-02-03', biologicalSex: 'female' });
    expect(response.body.profile.lifestyle).toMatchObject({ exerciseMinutesPerWeek: 180, sleepHoursPerNight: 7.5 });
    expect(response.body.alcoholDrinks[0]).toMatchObject({ name: 'Wine', count: 1, date: '2026-01-05' });
    expect(response.body.nicotineEntries[0]).toMatchObject({ product: 'gum', count: 2 });
    expect(response.body.bloodTests[0]).toMatchObject({
      id: 'A12B3456-7890-4ABC-8DEF-1234567890AB', date: '2026-01-02',
      markers: { glucose: 91, novelAnalyte: 4.25 },
    });
    expect(Object.values(response.body.bloodTests[0].markers).every(value => typeof value === 'number')).toBe(true);
    expect(verifyMortalLoomStore(response.body)).toBe(response.body);
    const repeatedExport = await request(makeApp()).get('/api/meatspace/export/mortalloom');
    expect(repeatedExport.body.bloodTests[0].id).toBe(response.body.bloodTests[0].id);
    expect(response.body.epigeneticTests[0]).toMatchObject({ chronologicalAge: 46, biologicalAge: 44, paceOfAging: null });
    expect(response.body.epigeneticTests).toHaveLength(1);
    expect(response.body.eyeExams[0]).toMatchObject({ leftSphere: -1.25, rightSphere: null });
    expect(response.body.bodyEntries).toEqual([{ id: expect.any(String), date: '2026-01-05', weightLbs: 150, bodyFatPct: 20 }]);
    expect(response.body.alcoholPresets[0]).toMatchObject({ name: 'Beer', oz: 12, abv: 5 });
    expect(response.body.nicotinePresets[0]).toMatchObject({ name: 'Patch', mgPerUnit: 7 });
    expect(response.body.goals[0]).toMatchObject({ title: 'Run', status: 'active', priority: 'high', checkInIntervalDays: 7 });
    expect(response.body.goals[0].checkIns).toEqual([
      { id: expect.any(String), date: '2026-01-01', progressPct: 99, note: '' },
      { id: expect.any(String), date: '2026-01-05', progressPct: 25, note: '' },
    ]);
    expect(response.body.goals[0].milestones).toEqual([{ id: expect.any(String), title: 'Start', completed: false, completedDate: null }]);
    const ids = [response.body.alcoholDrinks[0].id, response.body.alcoholPresets[0].id, response.body.nicotineEntries[0].id, response.body.nicotinePresets[0].id, response.body.bloodTests[0].id, response.body.epigeneticTests[0].id, response.body.eyeExams[0].id, response.body.bodyEntries[0].id, response.body.goals[0].id, response.body.goals[0].checkIns[0].id, response.body.goals[0].milestones[0].id];
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  });

  it('handles sparse sources and exports the progress history of a goal without check-ins', async () => {
    getConfig.mockResolvedValue({});
    getBloodTests.mockResolvedValue({});
    getEpigeneticTests.mockResolvedValue({ tests: [] });
    getEyeExams.mockResolvedValue({ exams: [] });
    readLocalDailyLog.mockResolvedValue({ entries: [{ date: '2026-02-01' }] });
    getCustomDrinks.mockResolvedValue([]);
    getCustomProducts.mockResolvedValue([]);
    getGoals.mockResolvedValue({ goals: [{ title: 'Archive', status: 'archived', urgency: 0.2, createdAt: '2026-02-01T00:00:00Z', checkIns: [], progressHistory: [{ timestamp: '2026-02-01T10:00:00Z', value: 80 }], milestones: [{ title: 'Done', completedAt: '2026-02-02T00:00:00Z' }] }] });

    const response = await request(makeApp()).get('/api/meatspace/export/mortalloom');

    expect(response.status).toBe(200);
    expect(response.body.profile).toEqual({ birthDate: null, biologicalSex: null, lifestyle: {
      smokingStatus: 'never', exerciseMinutesPerWeek: 150, sleepHoursPerNight: 7.5,
      dietQuality: 'good', stressLevel: 'moderate', bmi: null,
    } });
    expect(response.body.bloodTests).toEqual([]);
    expect(response.body.bodyEntries).toEqual([]);
    expect(response.body.goals[0]).toMatchObject({ status: 'completed', priority: 'low', completedDate: null });
    expect(response.body.goals[0].checkIns[0]).toMatchObject({ date: '2026-02-01', progressPct: 80, note: '' });
    expect(response.body.goals[0].milestones[0]).toEqual({ id: expect.any(String), title: 'Done', completed: true, completedDate: '2026-02-02' });
  });

  it('exports the progress history beside a PortOS check-in, which has no progress of its own', async () => {
    getGoals.mockResolvedValue({ goals: [{
      title: 'Run', status: 'active', createdAt: '2026-01-01T12:00:00Z',
      checkIns: [{ id: 'ci-1', date: '2026-02-03', status: 'behind', actualProgress: 30, assessment: 'Example' }],
      progressHistory: [{ date: '2026-02-01', value: 30 }, { date: '2026-01-10', value: 10 }],
    }] });

    const response = await request(makeApp()).get('/api/meatspace/export/mortalloom');

    expect(response.body.goals[0].checkIns.map(({ date, progressPct }) => [date, progressPct])).toEqual([
      ['2026-01-10', 10], ['2026-02-01', 30],
    ]);
  });

  it('exports a companion-app goal with its own start date and reminder choices', async () => {
    const phone = { checkInIntervalDays: 30, mutedSignals: ['Check-in overdue'], deferredUntil: '2026-09-01' };
    getGoals.mockResolvedValue({ goals: [{ title: 'Sail', status: 'active', createdDate: '2026-01-15', checkIns: [{ progressPct: 10 }], ...phone }] });

    const response = await request(makeApp()).get('/api/meatspace/export/mortalloom');

    expect(response.status).toBe(200);
    expect(response.body.goals[0]).toMatchObject({ createdDate: '2026-01-15', ...phone });
    expect(response.body.goals[0].checkIns[0]).toMatchObject({ date: '2026-01-15', progressPct: 10 });
  });

  it('returns empty collections when optional sources are absent', async () => {
    readLocalDailyLog.mockResolvedValue(null);
    getGoals.mockResolvedValue(null);
    const response = await request(makeApp()).get('/api/meatspace/export/mortalloom');
    expect(response.status).toBe(200);
    expect(response.body.alcoholDrinks).toEqual([]);
    expect(response.body.bodyEntries).toEqual([]);
    expect(response.body.goals).toEqual([]);
  });
});
