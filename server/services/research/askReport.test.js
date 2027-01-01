// #28169: the text Ask sends for an attached research report.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ServerError } from '../../lib/errorHandler.js';

const state = vi.hoisted(() => ({ enabled: true, read: null }));
vi.mock('../instanceFeatures.js', () => ({ isInstanceFeatureEnabled: async () => state.enabled }));
vi.mock('./store.js', () => ({ readReport: async () => state.read() }));
const { readReportForAsk } = await import('./askReport.js');
const report = (patch) => ({ id: 'r1', question: 'Do otters hold hands?', status: 'complete', body: 'They do [1].', sources: [{ number: 1, title: 'Example page', url: 'https://example.com/a', quote: 'They do.' }], rawText: null, ...patch });

beforeEach(() => { state.enabled = true; state.read = () => report(); });

describe('readReportForAsk', () => {
  it('gives the whole body with its numbered sources, or the raw text of a partial report', async () => {
    expect(await readReportForAsk('r1')).toEqual({
      id: 'r1', title: 'Do otters hold hands?', text: 'They do [1].\n\n## Sources\n\n[1] Example page\nAddress: https://example.com/a\nQuote: They do.',
    });
    state.read = () => report({ status: 'partial', body: null, sources: null, rawText: 'Just text' });
    expect((await readReportForAsk('r1')).text).toBe('Just text');
  });

  it('refuses a deleted report, one without text, and every report while the feature is off', async () => {
    state.read = () => { throw new ServerError('Report not found.', { status: 404 }); };
    await expect(readReportForAsk('r1')).rejects.toMatchObject({ status: 409, code: 'ASK_REPORT_UNAVAILABLE', message: expect.stringContaining('new conversation') });
    state.read = () => report({ status: 'failed', body: null, sources: null });
    await expect(readReportForAsk('r1')).rejects.toMatchObject({ status: 409, code: 'ASK_REPORT_UNAVAILABLE' });
    state.enabled = false;
    await expect(readReportForAsk('r1')).rejects.toMatchObject({ code: 'RESEARCH_FEATURE_OFF' });
  });
});
