import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

// Check that the real aggregation route leaves the Review store empty.
vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-client-errors-') }));
afterAll(cleanupTempDataRoots);

const review = await import('../services/review.js');
const { _resetForTests } = await import('../services/clientErrors.js');
const { default: routes } = await import('./clientErrors.js');

const app = express();
app.use(express.json());
app.use('/api/client-errors', routes);
app.use(errorMiddleware);

const post = (body) => request(app).post('/api/client-errors').send(body);
const storedAlerts = () => review.getItems();

let warn;
beforeEach(() => {
  _resetForTests();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('POST /api/client-errors', () => {
  it('logs one warning per new group and creates no Review item', async () => {
    const now = Date.now();
    const payload = {
      type: 'error',
      message: 'Fetch failed with secret=example-private-value',
      stack: 'Error: fetch failed\n    at fetchExample (app.js:1:1)',
      url: 'https://example.com/dashboard?token=example-query-value',
    };
    const first = await post(payload);
    expect(first.status).toBe(202);
    expect(first.body).toEqual({ accepted: true });
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('/dashboard: Fetch failed with [REDACTED]'));
    expect(warn.mock.calls[0][0]).not.toMatch(/example-private-value|example-query-value/);

    vi.spyOn(Date, 'now').mockReturnValue(now + 2000);
    const second = await post(payload);
    expect(second.status).toBe(202);
    expect(second.body).toEqual({ accepted: false, reason: 'duplicate' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(await storedAlerts()).toEqual([]);
  });

  it('accepts an unhandledrejection payload', async () => {
    const res = await post({ type: 'unhandledrejection', message: 'rejected' });
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ accepted: true });
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Unhandled browser rejection'));
  });

  it('rejects an unknown type with 400 and stores nothing', async () => {
    const before = (await storedAlerts()).length;
    const res = await post({ type: 'panic', message: 'boom' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(await storedAlerts()).toHaveLength(before);
  });

  it('rejects a payload with a message that exceeds the cap', async () => {
    const before = (await storedAlerts()).length;
    const res = await post({ type: 'error', message: 'x'.repeat(2001) });
    expect(res.status).toBe(400);
    expect(await storedAlerts()).toHaveLength(before);
  });

  it('rejects a payload missing the message field', async () => {
    const before = (await storedAlerts()).length;
    const res = await post({ type: 'error' });
    expect(res.status).toBe(400);
    expect(await storedAlerts()).toHaveLength(before);
  });
});
