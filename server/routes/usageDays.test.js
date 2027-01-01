// The Usage report over a real ledger and a real Claude Code transcript, seen from a timezone ahead of or behind UTC.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';

const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-usage-days-' });
vi.mock('../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../lib/fileUtils.js')));
// Every app's files are read from a temporary home, never the real one.
const { homeDir } = vi.hoisted(() => ({ homeDir: { path: '/nonexistent' } }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal();
  const homedir = () => homeDir.path;
  return { ...actual, homedir, default: { ...actual.default, homedir } };
});
const providers = [{ id: 'claude-code', name: 'Claude Code', type: 'cli', command: 'claude', enabled: true }];
vi.mock('../services/provider/providers.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getAllProviders: vi.fn(async () => ({ activeProvider: null, providers })),
  listProviders: vi.fn(async () => providers),
}));
afterAll(cleanup);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MILLION = 1_000_000;
const MODEL = 'claude-opus-5';
let home;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'portos-usage-home-'));
  homeDir.path = home;
  vi.stubEnv('CLAUDE_CONFIG_DIR', '');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.resetModules();
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

/** One Claude Code run a day for `count` days ending at `lastRun`, each 1M output tokens; returns a reader as of `now`. */
async function usageFor({ timezone, lastRun, now, count = 10 }) {
  const { updateSettingsWith } = await import('../services/settings.js');
  const { PATHS } = await import('../lib/fileUtils.js');
  await rm(join(PATHS.data, 'usage.json'), { force: true });
  await rm(join(PATHS.data, 'claude-code-transcript-usage.json'), { force: true });
  await updateSettingsWith((current) => ({ ...current, timezone }));
  const { recordRunUsage, recordSession } = await import('../services/usage/usage.js');
  const lines = [];
  for (let i = count - 1; i >= 0; i -= 1) {
    const at = new Date(Date.parse(lastRun) - i * DAY);
    vi.setSystemTime(at);
    await recordSession('claude-code', 'Claude Code', MODEL);
    await recordRunUsage({ providerId: 'claude-code', model: MODEL, messages: 1, tokensOut: MILLION, source: 'measured' });
    lines.push(JSON.stringify({ type: 'assistant', timestamp: at.toISOString(), requestId: `req-${i}`, message: { id: `m-${i}`, model: MODEL, usage: { output_tokens: MILLION } } }));
  }
  await mkdir(join(home, '.claude', 'projects', 'example'), { recursive: true });
  await writeFile(join(home, '.claude', 'projects', 'example', 'session.jsonl'), lines.join('\n'));
  vi.setSystemTime(new Date(now));
  const { refreshNativeUsageHistory } = await import('../services/nativeUsageHistory.js');
  await refreshNativeUsageHistory({ force: true });
  const app = express();
  app.use('/api/usage', (await import('./usage.js')).default);
  return async (query) => {
    const { body } = await request(app).get(`/api/usage?${query}`);
    // A request can start a background refresh; let it finish before the next clock or cleanup.
    await refreshNativeUsageHistory();
    return body;
  };
}

describe('GET /api/usage in the configured timezone', () => {
  it.each([
    // Sydney is UTC+11 and Berlin UTC+1 in December.
    { timezone: 'Australia/Sydney', local: '09:30', lastRun: '2026-12-14T21:00:00Z', now: '2026-12-14T22:30:00Z' },
    { timezone: 'Europe/Berlin', local: '00:40', lastRun: '2026-12-14T23:30:00Z', now: '2026-12-14T23:40:00Z' },
    { timezone: 'America/Los_Angeles', local: '21:00', lastRun: '2026-12-16T04:00:00Z', now: '2026-12-16T05:00:00Z' },
    { timezone: 'Pacific/Kiritimati', local: '09:30', lastRun: '2026-12-14T18:00:00Z', now: '2026-12-14T19:30:00Z' },
    { timezone: 'Pacific/Pago_Pago', local: '21:00', lastRun: '2026-12-16T07:00:00Z', now: '2026-12-16T08:00:00Z' },
  ])('counts one run a day once, with its session, at $local in $timezone', async ({ timezone, lastRun, now }) => {
    const read = await usageFor({ timezone, lastRun, now });

    const all = await read('period=all');
    expect(all.report.totals).toMatchObject({ tokensOut: 10 * MILLION, sessions: 10 });

    const week = await read('period=7d');
    expect(week.report.totals).toMatchObject({ tokensOut: 7 * MILLION, sessions: 7 });
    expect(week.activity.at(-1)).toMatchObject({ date: '2026-12-15', sessions: 1 });
    expect(week.activity.every(({ sessions }) => sessions === 1)).toBe(true);

    const today = await read('from=2026-12-15&to=2026-12-15');
    expect(today.report.totals).toMatchObject({ tokensOut: MILLION, sessions: 1 });
    expect(today.subscriptionSavings.range).toMatchObject({ start: '2026-12-15', end: '2026-12-15', days: 1 });
  });

  it.each(['Australia/Sydney', 'America/Los_Angeles'])('prices only today as one plan day at every hour in %s', async (timezone) => {
    const { todayInTimezone } = await import('../lib/timezone.js');
    const read = await usageFor({ timezone, lastRun: '2026-12-14T12:00:00Z', now: '2026-12-15T00:30:00Z', count: 1 });
    for (let hour = 0; hour < 24; hour += 1) {
      vi.setSystemTime(Date.parse('2026-12-15T00:30:00Z') + hour * HOUR);
      const today = todayInTimezone(timezone);
      expect((await read(`from=${today}&to=${today}`)).subscriptionSavings.range.days).toBe(1);
    }
  });
});
