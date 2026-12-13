import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';
import { getBloodTests } from '../services/meatspace/meatspaceHealth.js';
import { getGenomeSummary } from '../services/genome.js';
import insightsRoutes from './insights.js';

vi.mock('../services/genome.js', () => ({ getGenomeSummary: vi.fn() }));
vi.mock('../services/meatspace/meatspaceHealth.js', () => ({ getBloodTests: vi.fn() }));
vi.mock('../services/appleHealthQuery.js', async () => {
  const { hasAppleHealthData } = await vi.importActual('../services/appleHealthQuery.js');
  return { hasAppleHealthData, getCorrelationData: vi.fn().mockResolvedValue({ dailyData: [], bloodTests: [] }) };
});
vi.mock('../services/userTimezone.js', () => ({ userLocalToday: vi.fn().mockResolvedValue('2026-01-31') }));
vi.mock('../services/taste-questionnaire.js', () => ({ getTasteProfile: vi.fn() }));
vi.mock('../services/provider/providers.js', () => ({ getActiveProvider: vi.fn(), getProviderById: vi.fn() }));

const app = express();
app.use(express.json());
app.use('/api/insights', insightsRoutes);
app.use(errorMiddleware);

const marker = (rsid, category, status = 'concern') => ({ rsid, gene: `GENE_${rsid}`, name: `Marker ${rsid}`, category, genotype: 'AG', status });
const genome = {
  uploaded: true,
  savedMarkers: {
    a: marker('rsA', 'cardiovascular'),
    b: marker('rsB', 'cardiovascular', 'beneficial'),
    c: marker('rsC', 'unmapped_category'),
    d: marker('rsD', 'cardiovascular', 'not_found'),
  },
};
const flatMarkers = (body) => body.categories.flatMap(category => category.markers);

describe('GET /api/insights/genome-health', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getGenomeSummary.mockResolvedValue(genome);
  });

  it('counts found markers, not blood matches, and reports a missing genome as no_genome', async () => {
    getBloodTests.mockResolvedValue({ tests: [] });
    const { body } = await request(app).get('/api/insights/genome-health');
    expect(body).toMatchObject({ available: true, totalMarkers: 4, foundMarkers: 3 });
    expect(body).not.toHaveProperty('matchedMarkers');

    getGenomeSummary.mockResolvedValue({ uploaded: false });
    expect((await request(app).get('/api/insights/genome-health')).body).toEqual({ available: false, reason: 'no_genome' });
  });

  it('reports bloodTestsStatus "ok" with values matched to the category, using the bare cholesterol key', async () => {
    getBloodTests.mockResolvedValue({ tests: [{ id: 't1', date: '2026-01-10', cholesterol: 180, ldl: 90 }] });
    const { body } = await request(app).get('/api/insights/genome-health');

    expect(body.bloodTestsStatus).toBe('ok');
    expect(body.sources).toContain('Blood Tests');
    const cardio = flatMarkers(body).find(m => m.rsid === 'rsA');
    expect(cardio.bloodLinked).toBe(true);
    expect(cardio.matchedBloodValues.map(v => [v.analyte, v.value])).toEqual([['total_cholesterol', 180], ['ldl', 90]]);
    expect(flatMarkers(body).find(m => m.rsid === 'rsC')).toMatchObject({ bloodLinked: false, matchedBloodValues: [] });
  });

  it('reports bloodTestsStatus "none" when the user has no blood tests', async () => {
    getBloodTests.mockResolvedValue({ tests: [] });
    const { body } = await request(app).get('/api/insights/genome-health');
    expect(body.bloodTestsStatus).toBe('none');
    expect(body.sources).toEqual(['23andMe']);
  });

  it('reports bloodTestsStatus "failed", not "none", when the blood-test read throws', async () => {
    getBloodTests.mockRejectedValue(new Error('blood store unreadable'));
    const response = await request(app).get('/api/insights/genome-health');
    expect(response.status).toBe(200);
    expect(response.body.bloodTestsStatus).toBe('failed');
    expect(response.body.sources).toEqual(['23andMe']);
  });
});
