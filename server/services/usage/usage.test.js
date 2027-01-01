import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * Tests for usage.js — getUsageSummary shape and usage persistence.
 *
 * Strategy: mock fs/promises + fileUtils so usageData is controlled by each test.
 * This lets us assert exact summary values.
 */

vi.mock('node:fs/promises', () => ({
  readdir: vi.fn().mockResolvedValue([]),
  writeFile: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('../../lib/fileUtils.js', () => ({
tryReadFile: vi.fn().mockResolvedValue(null),
  ensureDir: vi.fn().mockResolvedValue(undefined),
  atomicWrite: vi.fn().mockResolvedValue(undefined),
  PATHS: { data: '/fake/data' },
  readJSONFile: vi.fn()
}));

vi.mock('../userTimezone.js', () => ({
  getUserTimezone: vi.fn().mockResolvedValue('UTC')
}));

import { atomicWrite, readJSONFile } from '../../lib/fileUtils.js';
import { overlayNativeUsage } from '../../lib/nativeUsageOverlay.js';
import { getUserTimezone } from '../userTimezone.js';
import {
  applyHistoricalUsageCorrections,
  buildUsageDigest,
  buildUsageReport,
  getFirstActivityDay,
  getUsage,
  getUsageSummary,
  loadUsage,
  providerVolumeSinceBlock,
  recordLimitBlock,
  recordRunUsage,
  recordSession,
  rollupOldDailyActivity
} from './usage.js';

// Helper: produce a date string N days ago (relative to today)
function daysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString().split('T')[0];
}

function makeUsage(dailyActivity = {}, extras = {}) {
  return {
    totalSessions: Object.values(dailyActivity).reduce((acc, v) => acc + (v.sessions || 0), 0),
    totalMessages: 0,
    totalToolCalls: 0,
    totalTokens: { input: 0, output: 0 },
    byProvider: {},
    byModel: {},
    dailyActivity,
    hourlyActivity: Array(24).fill(0),
    lastUpdated: null,
    ...extras
  };
}

// Fixed reference date: noon UTC on a Wednesday to avoid midnight edge cases.
const FIXED_DATE = new Date('2025-06-11T12:00:00.000Z');

describe('usage.js — summary', () => {
  beforeEach(async () => {
    // Freeze time so daysAgo() and usage.js internal new Date() agree,
    // preventing flakiness when a test run crosses UTC midnight.
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_DATE);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('summary structure', () => {
    it('returns all expected fields with correct types', async () => {
      readJSONFile.mockResolvedValueOnce(makeUsage({}, {
        totalSessions: 10,
        totalMessages: 42,
        totalToolCalls: 7,
        totalTokens: { input: 1000, output: 500 }
      }));
      await loadUsage();
      const summary = getUsageSummary();

      expect(summary.totalSessions).toBe(10);
      expect(summary.totalMessages).toBe(42);
      expect(summary.totalToolCalls).toBe(7);
      expect(Array.isArray(summary.hourlyActivity)).toBe(true);
      expect(summary.hourlyActivity).toHaveLength(24);
      expect(Array.isArray(summary.last7Days)).toBe(true);
      expect(summary.last7Days).toHaveLength(7);
      expect(Array.isArray(summary.topProviders)).toBe(true);
      expect(Array.isArray(summary.topModels)).toBe(true);
    });

    it('last7Days entries are in chronological order (oldest first)', async () => {
      readJSONFile.mockResolvedValueOnce(makeUsage({}));
      await loadUsage();
      const summary = getUsageSummary();
      const dates = summary.last7Days.map(d => d.date);
      const sorted = [...dates].sort();
      expect(dates).toEqual(sorted);
    });

    it('last7Days entries have required fields', async () => {
      readJSONFile.mockResolvedValueOnce(makeUsage({
        [daysAgo(0)]: { sessions: 3, messages: 10, tokens: 200 }
      }));
      await loadUsage();
      const summary = getUsageSummary();
      const today = summary.last7Days[6]; // last entry = today
      expect(today.sessions).toBe(3);
      expect(today.messages).toBe(10);
      expect(today.tokens).toBe(200);
      expect(typeof today.label).toBe('string');
    });

    it('estimatedCost agrees with the unbounded report total', async () => {
      readJSONFile.mockResolvedValueOnce(makeUsage({
        '2025-05-01': { sessions: 1, messages: 1, tokens: 500_000 },
        '2025-06-01': {
          sessions: 1,
          messages: 1,
          tokens: 1_000_000,
          byProvider: {
            codex: {
              name: 'Codex',
              sessions: 1,
              messages: 1,
              tokensIn: 1_000_000,
              tokensOut: 1_000_000,
              byModel: {}
            }
          }
        }
      }));
      await loadUsage();
      const summary = getUsageSummary();
      expect(summary.estimatedCost).toBe(summary.report.totals.estimatedCost);
      expect(summary.estimatedCost).toBeCloseTo(23.25);
    });

    it('keeps estimatedCost all-time when the visible report is range-filtered', async () => {
      readJSONFile.mockResolvedValueOnce(makeUsage({
        '2025-05-01': { sessions: 1, messages: 1, tokens: 1_000_000 },
        '2025-06-01': {
          sessions: 1,
          messages: 1,
          tokens: 500_000,
          byProvider: {
            codex: {
              name: 'Codex',
              sessions: 1,
              messages: 1,
              tokensIn: 0,
              tokensOut: 500_000,
              byModel: {
                'gpt-5.3-codex': {
                  sessions: 1,
                  messages: 1,
                  tokensIn: 0,
                  tokensOut: 500_000
                }
              }
            }
          }
        }
      }));
      await loadUsage();

      const summary = getUsageSummary({ from: '2025-06-01', to: '2025-06-01' });
      expect(summary.report.totals.estimatedCost).toBe(7);
      expect(summary.estimatedCost).toBe(22);
    });
  });

  describe('getUsage', () => {
    it('returns the loaded data object', async () => {
      readJSONFile.mockResolvedValueOnce(makeUsage({}, { totalSessions: 99 }));
      await loadUsage();
      const usage = getUsage();
      expect(usage.totalSessions).toBe(99);
    });
  });

  describe('getFirstActivityDay', () => {
    it('returns the earliest recorded day', async () => {
      readJSONFile.mockResolvedValueOnce(makeUsage({ [daysAgo(2)]: { sessions: 1 }, [daysAgo(9)]: { sessions: 1 } }));
      await loadUsage();
      expect(getFirstActivityDay()).toBe(daysAgo(9));
    });

    // A rolled-up month only knows its month, so it contributes its first day —
    // the subscription-savings window would otherwise start after usage that
    // predates the daily retention boundary.
    it('falls back to a rolled-up month when it predates every day bucket', async () => {
      readJSONFile.mockResolvedValueOnce(
        makeUsage({ [daysAgo(1)]: { sessions: 1 } }, { monthlyActivity: { '2024-03': { sessions: 5 } } })
      );
      await loadUsage();
      expect(getFirstActivityDay()).toBe('2024-03-01');
    });

    it('is null with no recorded history', async () => {
      readJSONFile.mockResolvedValueOnce(makeUsage({}));
      await loadUsage();
      expect(getFirstActivityDay()).toBeNull();
    });

    it('backfills a stale cached value during load and persists it', async () => {
      readJSONFile.mockResolvedValueOnce(makeUsage(
        { '2025-06-08': { sessions: 1 } },
        { earliestActivityDay: '2025-06-10', monthlyActivity: { '2024-03': { sessions: 5 } } }
      ));

      await loadUsage();

      expect(getFirstActivityDay()).toBe('2024-03-01');
      expect(atomicWrite).toHaveBeenCalled();
    });

    it('updates the cached value when the first day bucket is recorded', async () => {
      readJSONFile.mockResolvedValueOnce(makeUsage({}));
      await loadUsage();

      await recordSession('codex', 'Codex', 'gpt-5.6');

      expect(getFirstActivityDay()).toBe(daysAgo(0));
    });
  });

  describe('summary memoization', () => {
    it('keeps seven local calendar days across DST and refreshes the cache at local midnight', async () => {
      // 23:30 Saturday PST. UTC midnight has already passed, and the next
      // local midnight occurs in the same UTC day.
      vi.setSystemTime(new Date('2025-03-09T07:30:00Z'));
      getUserTimezone.mockResolvedValueOnce('America/Los_Angeles');
      readJSONFile.mockResolvedValueOnce(makeUsage({
        '2025-03-08': { sessions: 3, messages: 10, tokens: 200 }
      }));
      await loadUsage();

      const beforeMidnight = getUsageSummary();
      expect(beforeMidnight.last7Days.at(-1)).toEqual({
        date: '2025-03-08', label: 'Sat', sessions: 3, messages: 10, tokens: 200
      });

      vi.setSystemTime(new Date('2025-03-09T08:30:00Z'));
      const afterMidnight = getUsageSummary();
      expect(afterMidnight).not.toBe(beforeMidnight);
      expect(afterMidnight.last7Days.map(({ date, label }) => [date, label])).toEqual([
        ['2025-03-03', 'Mon'], ['2025-03-04', 'Tue'], ['2025-03-05', 'Wed'],
        ['2025-03-06', 'Thu'], ['2025-03-07', 'Fri'], ['2025-03-08', 'Sat'],
        ['2025-03-09', 'Sun']
      ]);

      // UTC rolls over at 17:00 Sunday PDT. Local midnight is still hours away.
      vi.setSystemTime(new Date('2025-03-10T00:30:00Z'));
      expect(getUsageSummary()).toBe(afterMidnight);

      // At 00:30 Monday PDT, subtracting 24 hours as instants skips Sunday.
      vi.setSystemTime(new Date('2025-03-10T07:30:00Z'));
      expect(getUsageSummary().last7Days.slice(-2)).toEqual([
        { date: '2025-03-09', label: 'Sun', sessions: 0, messages: 0, tokens: 0 },
        { date: '2025-03-10', label: 'Mon', sessions: 0, messages: 0, tokens: 0 }
      ]);
    });

    it('reuses a summary until usage changes', async () => {
      readJSONFile.mockResolvedValueOnce(makeUsage({ [daysAgo(0)]: { sessions: 1 } }));
      await loadUsage();

      const first = getUsageSummary();
      const cached = getUsageSummary();
      await recordSession('codex', 'Codex', 'gpt-5.6');
      const updated = getUsageSummary();

      expect(cached).toBe(first);
      expect(updated).not.toBe(first);
      expect(updated.totalSessions).toBe(2);
    });
  });

  describe('time-dimensioned capture', () => {
    it('buckets the hourly histograms by the configured timezone, not UTC', async () => {
      // 16:30 UTC is 09:30 in America/Los_Angeles (PDT, UTC-7).
      vi.useFakeTimers();
      vi.setSystemTime(Date.parse('2026-07-15T16:30:00Z'));
      try {
        readJSONFile.mockResolvedValueOnce(makeUsage({}));
        await loadUsage();
        getUserTimezone.mockResolvedValueOnce('America/Los_Angeles');
        await recordSession('claude-code', 'Claude Code', 'opus');

        expect(getUsage().hourlyActivity[9]).toBe(1);
        expect(getUsage().hourlyActivity[16]).toBe(0);
        const day = getUsage().dailyActivity['2026-07-15'];
        expect(day.hourlyActivity[9]).toBe(1);
        expect(day.hourlyActivity[16]).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
    it('keys the day bucket and its hourly bin by the same configured timezone', async () => {
      // 02:00Z on 07-16 is 19:00 on 07-15 in America/Los_Angeles (PDT).
      vi.useFakeTimers();
      vi.setSystemTime(Date.parse('2026-07-16T02:00:00Z'));
      try {
        readJSONFile.mockResolvedValueOnce(makeUsage({}));
        await loadUsage();
        getUserTimezone.mockResolvedValueOnce('America/Los_Angeles');
        await recordSession('claude-code', 'Claude Code', 'opus');

        const days = getUsage().dailyActivity;
        expect(days['2026-07-16']).toBeUndefined();
        expect(days['2026-07-15'].sessions).toBe(1);
        expect(days['2026-07-15'].hourlyActivity[19]).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });
    it('advances the usage revision for two writes at the same clock time', async () => {
      readJSONFile.mockResolvedValueOnce(makeUsage({}));
      await loadUsage();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-09-01T00:00:00Z'));
      try {
        await recordSession('codex', 'Codex', 'example');
        const first = getUsage().lastUpdated;
        await recordSession('codex', 'Codex', 'example');
        expect(Date.parse(getUsage().lastUpdated)).toBeGreaterThan(Date.parse(first));
      } finally { clock.mockRestore(); }
    });
    it('recordSession creates per-provider/per-model day buckets', async () => {
      readJSONFile.mockResolvedValueOnce(makeUsage({}));
      await loadUsage();
      await recordSession('claude-code', 'Claude Code', 'opus');

      const day = getUsage().dailyActivity[daysAgo(0)];
      expect(day.sessions).toBe(1);
      expect(day.hourlyActivity.reduce((sum, count) => sum + count, 0)).toBe(1);
      expect(day.byProvider['claude-code']).toMatchObject({ name: 'Claude Code', sessions: 1 });
      expect(day.byProvider['claude-code'].byModel.opus.sessions).toBe(1);
    });

    it('never bumps a counter through a prototype-named provider or model', async () => {
      readJSONFile.mockResolvedValueOnce(makeUsage({}));
      await loadUsage();
      await recordSession('example-provider', 'Example', '__proto__');
      await recordSession('__proto__', undefined, 'constructor');
      await recordRunUsage({ providerId: 'example-provider', model: '__proto__', tokensOut: 40, tokensIn: 10 });

      expect(Object.hasOwn(Object.prototype, 'sessions')).toBe(false);
      expect(Object.hasOwn(Object.prototype, 'messages')).toBe(false);
      expect(Object.hasOwn(Object.prototype, 'tokensIn')).toBe(false);
      const usage = getUsage();
      expect(usage.byProvider.unknown.sessions).toBe(1);
      expect(usage.byProvider['example-provider']).toMatchObject({ sessions: 1, messages: 1 });
    });

    it('attributes missing provider ids to a named unknown bucket', async () => {
      readJSONFile.mockResolvedValueOnce(makeUsage({}));
      await loadUsage();
      await recordSession(undefined, undefined, null);
      await recordRunUsage({ providerId: undefined, model: null, tokensOut: 40, tokensIn: 10 });

      const usage = getUsage();
      expect(usage.byProvider.undefined).toBeUndefined();
      expect(usage.byProvider.unknown).toMatchObject({
        name: 'Unknown provider',
        sessions: 1,
        messages: 1,
        tokens: 40
      });
      const day = usage.dailyActivity[daysAgo(0)];
      expect(day.byProvider.unknown).toMatchObject({
        name: 'Unknown provider',
        sessions: 1,
        messages: 1,
        tokensIn: 10,
        tokensOut: 40
      });
    });

    it('normalizes a persisted string "undefined" provider in reports', () => {
      const report = buildUsageReport({
        [daysAgo(0)]: {
          sessions: 1,
          messages: 1,
          tokens: 20,
          byProvider: {
            undefined: {
              sessions: 1,
              messages: 1,
              tokensIn: 10,
              tokensOut: 20,
              byModel: {}
            }
          }
        }
      });
      expect(report.providers).toEqual([
        expect.objectContaining({
          id: 'unknown',
          name: 'Unknown provider',
          sessions: 1
        })
      ]);
    });

    it('normalizes persisted undefined provider buckets while loading', async () => {
      readJSONFile.mockResolvedValueOnce(makeUsage({
        [daysAgo(0)]: {
          sessions: 1,
          messages: 1,
          tokens: 20,
          byProvider: {
            undefined: { sessions: 1, messages: 1, tokensIn: 10, tokensOut: 20, byModel: {} }
          }
        }
      }, {
        byProvider: {
          undefined: { sessions: 1, messages: 1, tokens: 20 }
        }
      }));

      await loadUsage();

      expect(getUsage().byProvider.undefined).toBeUndefined();
      expect(getUsage().byProvider.unknown.name).toBe('Unknown provider');
      expect(getUsage().dailyActivity[daysAgo(0)].byProvider.undefined).toBeUndefined();
      expect(atomicWrite).toHaveBeenCalled();
    });

    it('deep-merges model usage while normalizing undefined provider buckets', async () => {
      readJSONFile.mockResolvedValueOnce(makeUsage({
        [daysAgo(0)]: {
          byProvider: {
            unknown: { byModel: { current: { sessions: 2, tokensOut: 20 } } },
            undefined: { byModel: { legacy: { sessions: 1, tokensOut: 10 } } }
          }
        }
      }));

      await loadUsage();

      expect(getUsage().dailyActivity[daysAgo(0)].byProvider.unknown.byModel).toEqual({
        current: { sessions: 2, tokensOut: 20 },
        legacy: { sessions: 1, tokensOut: 10 }
      });
    });

    it('recordRunUsage attributes input and output tokens to provider, model, and day', async () => {
      readJSONFile.mockResolvedValueOnce(makeUsage({}));
      await loadUsage();
      await recordSession('claude-code', 'Claude Code', 'opus');
      await recordRunUsage({ providerId: 'claude-code', model: 'opus', tokensOut: 400, tokensIn: 1200 });

      const usage = getUsage();
      expect(usage.totalTokens).toEqual({ input: 1200, output: 400 });
      // Legacy all-time entries keep their output-only `tokens` shape — the
      // in/out split lives only in the day buckets the report aggregates.
      expect(usage.byProvider['claude-code']).toMatchObject({ tokens: 400 });
      expect(usage.byModel.opus).toMatchObject({ tokens: 400 });
      const modelDay = usage.dailyActivity[daysAgo(0)].byProvider['claude-code'].byModel.opus;
      expect(modelDay).toMatchObject({ messages: 1, tokensIn: 1200, tokensOut: 400 });
    });

    it('attributes directly recorded tokens to reportable unknown usage', async () => {
      readJSONFile.mockResolvedValueOnce(makeUsage({}));
      await loadUsage();
      await recordRunUsage({ tokensIn: 1_000_000, tokensOut: 500_000 });

      const report = getUsageSummary().report;
      expect(report.providers).toEqual([
        expect.objectContaining({
          id: 'unknown',
          tokensIn: 1_000_000,
          tokensOut: 500_000
        })
      ]);
      expect(report.totals.estimatedCost).toBeGreaterThan(0);
    });

    it('records all-time model usage for a one-shot run without a session', async () => {
      readJSONFile.mockResolvedValueOnce(makeUsage({}));
      await loadUsage();
      await recordRunUsage({ providerId: 'codex', model: 'gpt-5.3-codex', tokensOut: 50, tokensIn: 200 });

      expect(getUsageSummary().topModels).toContainEqual({
        model: 'gpt-5.3-codex', sessions: 0, messages: 1, tokens: 50
      });
    });

    it('recordRunUsage accumulates onto legacy all-time entries without reshaping them', async () => {
      readJSONFile.mockResolvedValueOnce(makeUsage({}, {
        byProvider: { codex: { name: 'Codex', sessions: 5, messages: 5, tokens: 100 } },
        byModel: { 'gpt-5.3-codex': { sessions: 5, messages: 5, tokens: 100 } }
      }));
      await loadUsage();
      await recordRunUsage({ providerId: 'codex', model: 'gpt-5.3-codex', tokensOut: 50, tokensIn: 200 });

      const usage = getUsage();
      expect(usage.byProvider.codex).toMatchObject({ messages: 6, tokens: 150 });
      expect(usage.byModel['gpt-5.3-codex']).toMatchObject({ messages: 6, tokens: 150 });
      // ...while the day bucket carries the full in/out split
      const modelDay = usage.dailyActivity[daysAgo(0)].byProvider.codex.byModel['gpt-5.3-codex'];
      expect(modelDay).toMatchObject({ tokensIn: 200, tokensOut: 50 });
    });
  });

  describe('buildUsageReport', () => {
    const nestedDay = (pid, name, model, { sessions = 1, messages = 1, tokensIn = 0, tokensOut = 0 } = {}) => ({
      sessions,
      messages,
      tokens: tokensOut,
      byProvider: {
        [pid]: {
          name, sessions, messages, tokensIn, tokensOut,
          byModel: { [model]: { sessions, messages, tokensIn, tokensOut } }
        }
      }
    });

    it('aggregates per-provider and per-model over the range with per-model costs', () => {
      const daily = {
        [daysAgo(1)]: nestedDay('claude-code', 'Claude Code', 'claude-opus-4-8', { tokensIn: 1_000_000, tokensOut: 1_000_000 }),
        [daysAgo(0)]: nestedDay('claude-code', 'Claude Code', 'claude-opus-4-8', { tokensIn: 1_000_000, tokensOut: 0 })
      };
      const report = buildUsageReport(daily, {});
      expect(report.providers).toHaveLength(1);
      const row = report.providers[0];
      expect(row).toMatchObject({ id: 'claude-code', free: false, tokensIn: 2_000_000, tokensOut: 1_000_000 });
      // opus 4.8: $5/1M in, $25/1M out → 2*5 + 1*25 = $35
      expect(row.estimatedCost).toBeCloseTo(35);
      expect(row.models[0]).toMatchObject({ model: 'claude-opus-4-8', rateMatch: 'exact', estimatedCost: 35 });
      expect(report.totals.estimatedCost).toBeCloseTo(35);
    });

    it('carries every counter field onto model rows, provider rows and totals', () => {
      const fields = [
        'sessions', 'messages', 'tokensIn', 'tokensOut', 'cacheReadTokens', 'cacheWriteTokens',
        'longTokensIn', 'longTokensOut', 'longCacheReadTokens', 'longCacheWriteTokens',
        'fastTokensIn', 'fastTokensOut', 'fastCacheReadTokens', 'fastCacheWriteTokens',
        'ultrafastTokensIn', 'ultrafastTokensOut', 'ultrafastCacheReadTokens', 'ultrafastCacheWriteTokens',
        'images', 'videoSeconds', 'inputImages',
      ];
      // Distinct value per field and per model so a dropped or swapped field cannot read the same.
      const counters = (seed) => Object.fromEntries(fields.map((f, i) => [f, seed * (i + 1)]));
      const sum = (...rows) => Object.fromEntries(fields.map((f) => [f, rows.reduce((s, r) => s + r[f], 0)]));
      const a1 = counters(3);
      const a2 = counters(5);
      const b1 = counters(7);
      const bucket = {
        byProvider: {
          alpha: { name: 'Alpha', ...sum(a1, a2), source: 'measured', byModel: { 'alpha-1': { ...a1, source: 'measured' }, 'alpha-2': { ...a2, source: 'measured' } } },
          beta: { name: 'Beta', ...b1, source: 'measured', byModel: { 'beta-1': { ...b1, source: 'measured' } } },
        },
      };
      // The same bucket on two days must accumulate, not overwrite.
      const report = buildUsageReport({ [daysAgo(1)]: bucket, [daysAgo(0)]: bucket }, {});
      const pick = (row) => Object.fromEntries(fields.map((f) => [f, row[f]]));
      const double = (c) => Object.fromEntries(fields.map((f) => [f, c[f] * 2]));

      const alpha = report.providers.find((p) => p.id === 'alpha');
      const beta = report.providers.find((p) => p.id === 'beta');
      expect(pick(alpha)).toEqual(double(sum(a1, a2)));
      expect(pick(beta)).toEqual(double(b1));
      expect(pick(alpha.models.find((m) => m.model === 'alpha-1'))).toEqual(double(a1));
      expect(pick(alpha.models.find((m) => m.model === 'alpha-2'))).toEqual(double(a2));
      expect(pick(beta.models[0])).toEqual(double(b1));
      expect(pick(report.totals)).toEqual(double(sum(a1, a2, b1)));
    });

    it('filters by from/to (inclusive)', () => {
      const daily = {
        '2025-06-01': nestedDay('codex', 'Codex', 'gpt-5.3-codex', { tokensOut: 100 }),
        '2025-06-05': nestedDay('codex', 'Codex', 'gpt-5.3-codex', { tokensOut: 200 }),
        '2025-06-10': nestedDay('codex', 'Codex', 'gpt-5.3-codex', { tokensOut: 400 })
      };
      const report = buildUsageReport(daily, { from: '2025-06-02', to: '2025-06-09' });
      expect(report.providers[0].tokensOut).toBe(200);
      expect(report.range).toEqual({ from: '2025-06-02', to: '2025-06-09' });
    });

    it('marks free providers with zero cost (config and id-heuristic paths)', () => {
      const daily = {
        [daysAgo(0)]: {
          sessions: 2, messages: 2, tokens: 500,
          byProvider: {
            ollama: { name: 'Ollama', sessions: 1, messages: 1, tokensIn: 1_000_000, tokensOut: 1_000_000, byModel: { 'qwen3:32b': { sessions: 1, messages: 1, tokensIn: 1_000_000, tokensOut: 1_000_000 } } },
            'my-local': { name: 'My Local', sessions: 1, messages: 1, tokensIn: 1_000_000, tokensOut: 1_000_000, byModel: { llm: { sessions: 1, messages: 1, tokensIn: 1_000_000, tokensOut: 1_000_000 } } }
          }
        }
      };
      const providers = [{ id: 'my-local', type: 'api', endpoint: 'http://localhost:1234/v1' }];
      const report = buildUsageReport(daily, { providers });
      const ollama = report.providers.find(p => p.id === 'ollama');
      const local = report.providers.find(p => p.id === 'my-local');
      expect(ollama).toMatchObject({ free: true, estimatedCost: 0 });
      expect(ollama.models[0].rateMatch).toBe('free');
      expect(local).toMatchObject({ free: true, estimatedCost: 0 });
      expect(report.totals.estimatedCost).toBe(0);
    });

    it('includes legacy days in a fallback-priced row without changing breakdownSince', () => {
      const daily = {
        '2025-05-01': { sessions: 3, messages: 3, tokens: 1_000_000 }, // legacy — no byProvider
        '2025-06-03': nestedDay('codex', 'Codex', 'gpt-5.3-codex', { tokensOut: 10 }),
        '2025-06-01': nestedDay('codex', 'Codex', 'gpt-5.3-codex', { tokensOut: 10 })
      };
      const report = buildUsageReport(daily, {});
      expect(report.breakdownSince).toBe('2025-06-01');
      expect(report.totals.sessions).toBe(5);
      expect(report.totals.tokensOut).toBe(1_000_020);
      expect(report.providers.find((provider) => provider.id === 'legacy')).toMatchObject({
        name: 'Pre-breakdown (legacy)',
        sessions: 3,
        tokensOut: 1_000_000,
        estimatedCost: 15,
        rateMatch: 'fallback'
      });
    });

    it('reports the actual breakdown start even when the visible range begins later', () => {
      const report = buildUsageReport({
        '2025-06-01': nestedDay('codex', 'Codex', 'gpt-5.3-codex'),
        '2025-07-01': nestedDay('codex', 'Codex', 'gpt-5.3-codex')
      }, {
        from: '2025-07-01',
        to: '2025-07-31'
      });

      expect(report.breakdownSince).toBe('2025-06-01');
      expect(report.totals.sessions).toBe(1);
    });

    it('folds legacy monthly buckets into the requested range', () => {
      const report = buildUsageReport({}, {
        from: '2024-05-01',
        to: '2024-07-31',
        monthlyActivity: {
          '2024-01': { sessions: 1, messages: 1, tokens: 10 },
          '2024-06': { sessions: 2, messages: 3, tokens: 500 }
        }
      });
      expect(report.providers).toEqual([
        expect.objectContaining({
          id: 'legacy',
          sessions: 2,
          messages: 3,
          tokensOut: 500
        })
      ]);
    });

    it('keeps flat legacy residuals in a mixed-shape monthly bucket', () => {
      const report = buildUsageReport({}, {
        monthlyActivity: {
          '2025-06': {
            sessions: 3,
            messages: 3,
            tokens: 300,
            byProvider: {
              codex: {
                sessions: 1,
                messages: 1,
                tokensIn: 10,
                tokensOut: 100,
                byModel: {}
              }
            }
          }
        }
      });

      expect(report.providers.find((provider) => provider.id === 'codex')).toMatchObject({
        sessions: 1,
        tokensOut: 100
      });
      expect(report.providers.find((provider) => provider.id === 'legacy')).toMatchObject({
        sessions: 2,
        messages: 2,
        tokensOut: 200
      });
      expect(report.totals).toMatchObject({
        sessions: 3,
        messages: 3,
        tokensOut: 300
      });
    });

    it('allocates historical direct-token residuals without double-counting buckets', () => {
      const report = buildUsageReport({
        '2025-06-01': {
          tokens: 500_000,
          byProvider: {
            codex: {
              tokensIn: 100_000,
              tokensOut: 500_000,
              byModel: {}
            }
          }
        }
      }, {
        totalTokens: { input: 1_000_000, output: 1_500_000 }
      });

      expect(report.totals.tokensIn).toBe(1_000_000);
      expect(report.totals.tokensOut).toBe(1_500_000);
      expect(report.providers.find((provider) => provider.id === 'legacy')).toMatchObject({
        tokensIn: 900_000,
        tokensOut: 1_000_000
      });
    });

    it('prices provider-level tokens missing a model split at the provider default', () => {
      const daily = {
        [daysAgo(0)]: {
          sessions: 1, messages: 1, tokens: 0,
          byProvider: {
            'claude-code': { name: 'Claude Code', sessions: 1, messages: 1, tokensIn: 1_000_000, tokensOut: 0, byModel: {} }
          }
        }
      };
      const report = buildUsageReport(daily, {});
      // provider default for claude-* is sonnet-4.5 ($3/1M in)
      expect(report.providers[0].estimatedCost).toBeCloseTo(3);
    });

    it('returns an empty report for empty activity', () => {
      const report = buildUsageReport({}, { from: null, to: null });
      expect(report.providers).toEqual([]);
      expect(report.totals).toMatchObject({ sessions: 0, estimatedCost: 0 });
      expect(report.breakdownSince).toBeNull();
    });

    it('folds rolled-up monthly buckets into an all-time report', () => {
      // Old cost lives in a monthly bucket (same nested shape as a day bucket);
      // recent cost lives in daily. An unbounded report must sum both.
      const monthlyActivity = {
        '2024-01': nestedDay('codex', 'Codex', 'gpt-5.3-codex', { tokensOut: 1000 })
      };
      const daily = {
        [daysAgo(0)]: nestedDay('codex', 'Codex', 'gpt-5.3-codex', { tokensOut: 500 })
      };
      const report = buildUsageReport(daily, { monthlyActivity });
      expect(report.providers).toHaveLength(1);
      expect(report.providers[0].tokensOut).toBe(1500); // 1000 monthly + 500 daily
      // breakdown now reaches back to the earliest rolled-up month
      expect(report.breakdownSince).toBe('2024-01-01');
    });

    it('includes a monthly bucket only when its month overlaps the from/to range', () => {
      const monthlyActivity = {
        '2024-01': nestedDay('codex', 'Codex', 'gpt-5.3-codex', { tokensOut: 100 }),
        '2024-06': nestedDay('codex', 'Codex', 'gpt-5.3-codex', { tokensOut: 200 })
      };
      const report = buildUsageReport({}, { from: '2024-05-01', to: '2024-07-31', monthlyActivity });
      // Only 2024-06 overlaps the window; 2024-01 is excluded.
      expect(report.providers[0].tokensOut).toBe(200);
    });

    it('preserves grand totals whether old data sits in daily or monthly buckets', () => {
      // Same underlying activity, split across the rollup boundary two ways —
      // the all-time report totals must be identical.
      const allDaily = buildUsageReport({
        '2024-01-05': nestedDay('codex', 'Codex', 'gpt-5.3-codex', { tokensOut: 300 }),
        '2024-01-06': nestedDay('codex', 'Codex', 'gpt-5.3-codex', { tokensOut: 400 })
      }, {});
      const rolledUp = buildUsageReport({}, {
        monthlyActivity: { '2024-01': nestedDay('codex', 'Codex', 'gpt-5.3-codex', { sessions: 2, messages: 2, tokensOut: 700 }) }
      });
      expect(rolledUp.totals.tokensOut).toBe(allDaily.totals.tokensOut);
      expect(rolledUp.totals.estimatedCost).toBeCloseTo(allDaily.totals.estimatedCost);
    });
  });
});

describe('usage.js — shutdown hook', () => {
  it('registers the ledger flush so shutdown never imports the usage service', async () => {
    const { hasShutdownHook, runShutdownHook } = await import('../../lib/lifecycle/shutdownHooks.js');
    expect(hasShutdownHook('usage:flush')).toBe(true);
    await expect(runShutdownHook('usage:flush')).resolves.toBeUndefined();
  });
});

describe('usage.js — rollupOldDailyActivity (bounded growth)', () => {
  const NOW = new Date('2026-07-12T12:00:00.000Z');

  // A day key exactly `n` days before NOW.
  function dayKey(n) {
    const d = new Date(NOW);
    d.setDate(d.getDate() - n);
    return d.toISOString().split('T')[0];
  }

  it('moves day buckets older than retention into monthly buckets', () => {
    const oldKey = dayKey(500); // > 400 days old
    const daily = { [oldKey]: { sessions: 2, messages: 5, tokens: 100 } };
    const monthly = {};

    const changed = rollupOldDailyActivity(daily, monthly, { now: NOW });

    expect(changed).toBe(true);
    expect(daily[oldKey]).toBeUndefined();
    const monthKey = oldKey.slice(0, 7);
    expect(monthly[monthKey]).toEqual({ sessions: 2, messages: 5, tokens: 100 });
  });

  it('leaves recent day buckets (within retention) untouched', () => {
    const recent = dayKey(30);
    const daily = { [recent]: { sessions: 1, messages: 1, tokens: 10 } };
    const monthly = {};

    const changed = rollupOldDailyActivity(daily, monthly, { now: NOW });

    expect(changed).toBe(false);
    expect(daily[recent]).toEqual({ sessions: 1, messages: 1, tokens: 10 });
    expect(monthly).toEqual({});
  });

  it('sums multiple old days in the same month into one monthly bucket', () => {
    // Two days in the same old month.
    const daily = {
      '2024-01-05': { sessions: 1, messages: 2, tokens: 30 },
      '2024-01-20': { sessions: 3, messages: 4, tokens: 70 }
    };
    const monthly = {};

    rollupOldDailyActivity(daily, monthly, { now: NOW });

    expect(monthly['2024-01']).toEqual({ sessions: 4, messages: 6, tokens: 100 });
    expect(Object.keys(daily)).toHaveLength(0);
  });

  it('deep-sums nested per-provider/per-model splits (shape tolerance)', () => {
    // Forward-compatible with the #2484 nested day-bucket shape.
    const daily = {
      '2024-01-05': {
        sessions: 1,
        tokens: 100,
        byProvider: { claude: { tokens: 60, byModel: { opus: { tokens: 60 } } } }
      },
      '2024-01-06': {
        sessions: 2,
        tokens: 40,
        byProvider: { claude: { tokens: 40, byModel: { opus: { tokens: 40 } } } }
      }
    };
    const monthly = {};

    rollupOldDailyActivity(daily, monthly, { now: NOW });

    expect(monthly['2024-01']).toEqual({
      sessions: 3,
      tokens: 140,
      byProvider: { claude: { tokens: 100, byModel: { opus: { tokens: 100 } } } }
    });
  });

  it('drops non-numeric labels while summing counts', () => {
    const daily = {
      '2024-01-05': { sessions: 1, tokens: 10, name: 'Claude Code CLI' }
    };
    const monthly = {};

    rollupOldDailyActivity(daily, monthly, { now: NOW });

    expect(monthly['2024-01']).toEqual({ sessions: 1, tokens: 10 });
  });

  it('is idempotent — a second pass is a no-op and never re-processes monthly keys', () => {
    const oldKey = dayKey(500);
    const daily = { [oldKey]: { sessions: 2, tokens: 100 } };
    const monthly = {};

    rollupOldDailyActivity(daily, monthly, { now: NOW });
    const afterFirst = JSON.parse(JSON.stringify(monthly));

    const changedAgain = rollupOldDailyActivity(daily, monthly, { now: NOW });

    expect(changedAgain).toBe(false);
    expect(monthly).toEqual(afterFirst); // no double-counting
  });

  it('preserves grand totals across the rollup boundary', () => {
    const daily = {
      '2024-01-05': { sessions: 5, messages: 10, tokens: 500 }, // old → monthly
      [dayKey(10)]: { sessions: 2, messages: 4, tokens: 200 }   // recent → daily
    };
    const monthly = {};

    rollupOldDailyActivity(daily, monthly, { now: NOW });

    const sumField = (field) =>
      Object.values(daily).reduce((a, v) => a + (v[field] || 0), 0) +
      Object.values(monthly).reduce((a, v) => a + (v[field] || 0), 0);

    expect(sumField('sessions')).toBe(7);
    expect(sumField('messages')).toBe(14);
    expect(sumField('tokens')).toBe(700);
  });
});

describe('usage.js — loadUsage rollup integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('backfills monthlyActivity for pre-rollup files and rolls up old days', async () => {
    const old = new Date();
    old.setDate(old.getDate() - 500);
    const oldKey = old.toISOString().split('T')[0];
    const recent = new Date();
    recent.setDate(recent.getDate() - 5);
    const recentKey = recent.toISOString().split('T')[0];

    // Legacy file with no monthlyActivity key at all.
    const legacy = {
      totalSessions: 7,
      totalMessages: 0,
      totalToolCalls: 0,
      totalTokens: { input: 0, output: 0 },
      byProvider: {},
      byModel: {},
      dailyActivity: {
        [oldKey]: { sessions: 5, messages: 0, tokens: 500 },
        [recentKey]: { sessions: 2, messages: 0, tokens: 200 }
      },
      hourlyActivity: Array(24).fill(0),
      lastUpdated: null
    };
    readJSONFile.mockResolvedValueOnce(legacy);

    await loadUsage();
    const data = getUsage();

    expect(data.monthlyActivity).toBeDefined();
    expect(data.dailyActivity[oldKey]).toBeUndefined(); // rolled up
    expect(data.dailyActivity[recentKey]).toBeDefined(); // retained
    expect(data.monthlyActivity[oldKey.slice(0, 7)].tokens).toBe(500);
    // Top-level totals are independent of bucket rollup — unchanged.
    expect(data.totalSessions).toBe(7);
  });
});

describe('usage.js — cache tiers and measured/estimate provenance (#3124 Phase 2)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_DATE);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const today = '2025-06-11';

  it('records cache tokens and a measured source through recordRunUsage', async () => {
    readJSONFile.mockResolvedValueOnce(makeUsage({}));
    await loadUsage();
    await recordSession('claude-code', 'Claude Code', 'claude-opus-5');
    await recordRunUsage({
      providerId: 'claude-code',
      model: 'claude-opus-5',
      messages: 3,
      tokensIn: 1500,
      tokensOut: 800,
      cacheReadTokens: 3_500_000,
      cacheWriteTokens: 280_000,
      source: 'measured'
    });

    const providerDay = getUsage().dailyActivity[today].byProvider['claude-code'];
    expect(providerDay).toMatchObject({
      messages: 3,
      tokensIn: 1500,
      tokensOut: 800,
      cacheReadTokens: 3_500_000,
      cacheWriteTokens: 280_000,
      source: 'measured'
    });
    expect(providerDay.byModel['claude-opus-5']).toMatchObject({
      cacheReadTokens: 3_500_000,
      source: 'measured'
    });
  });

  it('counts every billable input tier in the all-time input total', () => {
    // A cache read is an input token the user was charged for — the headline
    // "Tokens" figure must not omit it (that was the #3124 understatement).
    expect(getUsage().totalTokens.input).toBe(1500 + 3_500_000 + 280_000);
  });

  it('records a multi-model run with one atomic write', async () => {
    readJSONFile.mockResolvedValueOnce(makeUsage({}, {
      byModel: {
        'claude-opus-5': { sessions: 1, messages: 0, tokens: 0 }
      }
    }));
    await loadUsage();
    vi.clearAllMocks();

    await recordRunUsage([
      {
        providerId: 'claude-code',
        model: 'claude-opus-5',
        messages: 2,
        tokensIn: 100,
        tokensOut: 20,
        source: 'measured'
      },
      {
        providerId: 'claude-code',
        model: 'claude-sonnet-5',
        messages: 3,
        tokensIn: 200,
        tokensOut: 30,
        cacheReadTokens: 400,
        source: 'estimate'
      }
    ]);

    expect(atomicWrite).toHaveBeenCalledTimes(1);
    expect(getUsage()).toMatchObject({
      totalMessages: 5,
      totalTokens: { input: 700, output: 50 },
      byProvider: {
        'claude-code': { messages: 5, tokens: 50 }
      },
      byModel: {
        'claude-opus-5': { sessions: 1, messages: 2, tokens: 20 },
        'claude-sonnet-5': { sessions: 0, messages: 3, tokens: 30 }
      }
    });
    expect(getUsage().dailyActivity[today].byProvider['claude-code']).toMatchObject({
      messages: 5,
      tokensIn: 300,
      tokensOut: 50,
      cacheReadTokens: 400,
      source: 'mixed'
    });
  });

  it('commits the reconciled marker and the interactive-scan watermark in the same write as their counts', async () => {
    readJSONFile.mockResolvedValueOnce(makeUsage({}));
    await loadUsage();
    vi.clearAllMocks();

    await recordRunUsage({ providerId: 'claude-code', model: 'claude-opus-5', tokensOut: 5, source: 'measured' }, {
      reconciledRunId: 'run-example-1', siblings: true
    });
    expect(atomicWrite).toHaveBeenCalledTimes(1);
    expect(JSON.parse(atomicWrite.mock.calls[0][1])).toMatchObject({
      reconciledRuns: { 'run-example-1': expect.any(String) },
      siblingReconciledRuns: { 'run-example-1': expect.any(String) }
    });

    vi.clearAllMocks();
    const scan = { watermarks: { claude: 123 }, sidechainRepairedAt: null };
    await applyHistoricalUsageCorrections([], { interactiveScan: scan });
    expect(atomicWrite).toHaveBeenCalledTimes(1);
    expect(JSON.parse(atomicWrite.mock.calls[0][1]).interactiveScan).toEqual(scan);
    expect(buildUsageDigest(getUsage())).not.toHaveProperty('interactiveScan');
  });

  it('defaults recordRunUsage to an estimate source with no cache tokens', async () => {
    readJSONFile.mockResolvedValueOnce(makeUsage({}));
    await loadUsage();
    await recordRunUsage({ providerId: 'codex', model: 'gpt-5.3-codex', tokensOut: 400, tokensIn: 30 });

    expect(getUsage().dailyActivity[today].byProvider.codex).toMatchObject({
      tokensIn: 30,
      tokensOut: 400,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      source: 'estimate'
    });
  });

  it('downgrades a bucket to mixed when measured and estimated counts land together', async () => {
    readJSONFile.mockResolvedValueOnce(makeUsage({}));
    await loadUsage();
    await recordRunUsage({ providerId: 'claude-code', model: 'claude-opus-5', tokensOut: 10, source: 'measured' });
    await recordRunUsage({ providerId: 'claude-code', model: 'claude-opus-5', tokensOut: 10, source: 'estimate' });

    expect(getUsage().dailyActivity[today].byProvider['claude-code'].source).toBe('mixed');
  });

  it('accumulates cache tokens onto a legacy bucket that predates the fields', async () => {
    readJSONFile.mockResolvedValueOnce(makeUsage({
      [today]: {
        sessions: 1,
        messages: 1,
        tokens: 100,
        // Pre-#3124 shape: no cacheReadTokens/cacheWriteTokens/source at all.
        byProvider: { 'claude-code': { name: 'Claude Code', sessions: 1, messages: 1, tokensIn: 20, tokensOut: 100, byModel: {} } }
      }
    }));
    await loadUsage();
    await recordRunUsage({
      providerId: 'claude-code',
      model: null,
      tokensOut: 50,
      cacheReadTokens: 900,
      source: 'measured'
    });

    const bucket = getUsage().dailyActivity[today].byProvider['claude-code'];
    expect(bucket.cacheReadTokens).toBe(900);
    expect(bucket.tokensOut).toBe(150);
    // The pre-existing 100 output tokens were estimates, so the merged bucket
    // must not claim to be purely measured.
    expect(bucket.source).toBe('mixed');
  });
});

describe('buildUsageReport — cache pricing and source reporting', () => {
  const providers = [{ id: 'claude-code', name: 'Claude Code', type: 'cli', command: 'claude' }];

  it('prices GPT-6.1 Terra usage with its published standard and cache tiers', () => {
    const usage = {
      sessions: 1, messages: 1, tokensIn: 1_000_000, tokensOut: 1_000_000,
      cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000, source: 'measured',
    };
    const daily = { '2026-10-27': { sessions: 1, messages: 1, byProvider: {
      codex: { ...usage, name: 'Codex', byModel: { 'gpt-6.1-terra': usage } },
    } } };
    const report = buildUsageReport(daily, { providers: [{ id: 'codex', type: 'cli', command: 'codex' }] });

    expect(report.totals.estimatedCost).toBeCloseTo(7.3);
    expect(report.providers[0].models[0]).toMatchObject({
      model: 'gpt-6.1-terra', rateModel: 'gpt-6.1-terra', rateMatch: 'exact',
      inputPer1M: 1, outputPer1M: 5, cacheReadPer1M: 0.05, cacheWritePer1M: 1.25,
    });
  });

  it('prices cache read and write tiers into the estimated cost', () => {
    const daily = {
      '2026-07-01': {
        sessions: 1,
        messages: 1,
        byProvider: {
          'claude-code': {
            name: 'Claude Code',
            sessions: 1,
            messages: 1,
            tokensIn: 0,
            tokensOut: 0,
            cacheReadTokens: 1_000_000,
            cacheWriteTokens: 1_000_000,
            source: 'measured',
            byModel: {
              'claude-opus-5': {
                sessions: 1, messages: 1, tokensIn: 0, tokensOut: 0,
                cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000, source: 'measured'
              }
            }
          }
        }
      }
    };

    const report = buildUsageReport(daily, { providers });
    // claude-opus-5: $5/MTok input → $0.50 cache read + $6.25 cache write.
    expect(report.totals.estimatedCost).toBeCloseTo(6.75, 2);
    expect(report.totals.cacheReadTokens).toBe(1_000_000);
    expect(report.totals.cacheWriteTokens).toBe(1_000_000);
    expect(report.totals.source).toBe('measured');
    expect(report.providers[0].source).toBe('measured');
    expect(report.providers[0].models[0]).toMatchObject({
      cacheReadTokens: 1_000_000,
      cacheWritePer1M: 6.25,
      cacheReadPer1M: 0.5
    });
  });

  it('reports legacy buckets with no source field as estimates', () => {
    const daily = {
      '2026-07-01': {
        sessions: 1,
        messages: 1,
        byProvider: {
          'claude-code': {
            name: 'Claude Code', sessions: 1, messages: 1, tokensIn: 10, tokensOut: 100, byModel: {}
          }
        }
      }
    };

    const report = buildUsageReport(daily, { providers });
    expect(report.providers[0].source).toBe('estimate');
    expect(report.providers[0].cacheReadTokens).toBe(0);
    expect(report.totals.source).toBe('estimate');
  });

  it('marks a range spanning legacy and measured buckets as mixed', () => {
    const daily = {
      '2026-07-01': {
        sessions: 1, messages: 1,
        byProvider: { 'claude-code': { name: 'Claude Code', sessions: 1, messages: 1, tokensIn: 10, tokensOut: 100, byModel: {} } }
      },
      '2026-07-02': {
        sessions: 1, messages: 1,
        byProvider: { 'claude-code': { name: 'Claude Code', sessions: 1, messages: 1, tokensIn: 10, tokensOut: 100, cacheReadTokens: 500, source: 'measured', byModel: {} } }
      }
    };

    const report = buildUsageReport(daily, { providers });
    expect(report.providers[0].source).toBe('mixed');
  });

  it('never charges a free local provider for cache tokens', () => {
    const daily = {
      '2026-07-01': {
        sessions: 1, messages: 1,
        byProvider: { ollama: { name: 'Ollama', sessions: 1, messages: 1, tokensIn: 100, tokensOut: 100, cacheReadTokens: 5_000_000, source: 'measured', byModel: {} } }
      }
    };

    const report = buildUsageReport(daily, { providers: [{ id: 'ollama', name: 'Ollama' }] });
    expect(report.totals.estimatedCost).toBe(0);
  });

  it('does not re-add measured cache tokens as a legacy residual', () => {
    // totalTokens.input includes the cache tiers, so the residual reconciliation
    // must count them as represented or it double-bills them as legacy.
    const daily = {
      '2026-07-01': {
        sessions: 1, messages: 1,
        byProvider: {
          'claude-code': {
            name: 'Claude Code', sessions: 1, messages: 1,
            tokensIn: 1000, tokensOut: 500,
            cacheReadTokens: 2_000_000, cacheWriteTokens: 100_000,
            source: 'measured', byModel: {}
          }
        }
      }
    };

    const report = buildUsageReport(daily, {
      providers,
      totalTokens: { input: 1000 + 2_000_000 + 100_000, output: 500 }
    });

    expect(report.providers.find((p) => p.id === 'legacy')).toBeUndefined();
  });
});

describe('usage.js — historical transcript corrections (#3156)', () => {
  const dayKey = '2026-07-01';
  const providerId = 'claude-code-tui';
  const model = 'claude-opus-5';

  beforeEach(async () => {
    vi.clearAllMocks();
    readJSONFile.mockResolvedValueOnce(makeUsage({
      [dayKey]: {
        sessions: 1,
        messages: 1,
        tokens: 50,
        byProvider: {
          [providerId]: {
            name: 'Claude Code TUI',
            sessions: 1,
            messages: 1,
            tokensIn: 20,
            tokensOut: 50,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            source: 'estimate',
            byModel: {
              [model]: {
                sessions: 1,
                messages: 1,
                tokensIn: 20,
                tokensOut: 50,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                source: 'estimate'
              }
            }
          }
        }
      }
    }, {
      totalSessions: 1,
      totalMessages: 1,
      totalTokens: { input: 20, output: 50 },
      byProvider: { [providerId]: { name: 'Claude Code TUI', sessions: 1, messages: 1, tokens: 50 } },
      byModel: { [model]: { sessions: 1, messages: 1, tokens: 50 } }
    }));
    await loadUsage();
  });

  it('skips a correction missing an id or naming a prototype key', async () => {
    const correction = (overrides) => ({
      runId: 'run-example-proto', day: dayKey, providerId, model,
      estimate: { messages: 1, tokensIn: 20, tokensOut: 50 },
      measured: [{ providerId, model, messages: 2, tokensIn: 100, tokensOut: 200, source: 'measured' }],
      ...overrides,
    });
    const before = structuredClone(getUsage());
    atomicWrite.mockClear();
    expect(await applyHistoricalUsageCorrections([
      correction({ measured: [{ providerId, model: '__proto__', messages: 2, tokensOut: 200 }] }),
      correction({ siblings: [{ providerId: '__proto__', model, messages: 1, tokensOut: 5 }], siblingScanned: true }),
      correction({ model: 'constructor' }),
      correction({ runId: undefined }),
      correction({
        day: '__proto__', estimate: null, measured: null, siblingScanned: true,
        siblings: [{ providerId: 'grok-cli', model: 'example-grok-model', messages: 1, tokensOut: 5 }],
      }),
    ])).toMatchObject({ corrected: 0 });
    expect(Object.hasOwn(Object.prototype, 'byProvider')).toBe(false);
    expect(atomicWrite).not.toHaveBeenCalled();
    expect(Object.hasOwn(Object.prototype, 'messages')).toBe(false);
    expect(Object.hasOwn(Object.prototype, 'tokensOut')).toBe(false);
    const after = getUsage();
    for (const key of ['dailyActivity', 'byProvider', 'byModel', 'totalTokens', 'totalMessages']) {
      expect(after[key]).toEqual(before[key]);
    }
  });

  it('replaces the configured-provider estimate, rebuilds flat totals, and is idempotent', async () => {
    const correction = {
      runId: 'run-example-1',
      day: dayKey,
      providerId,
      model,
      estimate: { messages: 1, tokensIn: 20, tokensOut: 50 },
      measured: [{
        providerId,
        model,
        messages: 2,
        tokensIn: 100,
        tokensOut: 200,
        cacheReadTokens: 1000,
        cacheWriteTokens: 10,
        source: 'measured'
      }]
    };

    expect(await applyHistoricalUsageCorrections([correction])).toMatchObject({ corrected: 1 });
    const afterFirst = structuredClone(getUsage());
    expect(await applyHistoricalUsageCorrections([correction])).toMatchObject({ corrected: 0 });
    expect(getUsage()).toEqual(afterFirst);

    const day = getUsage().dailyActivity[dayKey];
    expect(day).toMatchObject({ sessions: 1, messages: 2, tokens: 200, tokensIn: 100, tokensOut: 200 });
    expect(day.byProvider[providerId]).toMatchObject({
      messages: 2,
      tokensIn: 100,
      tokensOut: 200,
      cacheReadTokens: 1000,
      cacheWriteTokens: 10,
      source: 'measured'
    });
    expect(day.byProvider[providerId].byModel[model].source).toBe('measured');
    expect(day.byProvider['claude-code']).toBeUndefined();

    const report = buildUsageReport(getUsage().dailyActivity, {
      providers: [{ id: providerId, name: 'Claude Code TUI' }],
      totalTokens: getUsage().totalTokens
    });
    expect(report.providers.find((provider) => provider.id === providerId)?.models[0]).toMatchObject({
      tokensIn: 100,
      tokensOut: 200
    });
    expect(report.providers.some((provider) => provider.id === 'legacy')).toBe(false);
  });

  // #5831 — a nested `--review-with grok` pass inside this Claude run. The
  // tokens belong to grok, and the run's own measured Claude counts must not
  // move a single token.
  it('routes a sibling record to its own provider without touching the parent', async () => {
    const parentCorrection = {
      runId: 'run-example-1',
      day: dayKey,
      providerId,
      model,
      estimate: { messages: 1, tokensIn: 20, tokensOut: 50 },
      measured: [{ providerId, model, messages: 2, tokensIn: 100, tokensOut: 200, cacheReadTokens: 1000, cacheWriteTokens: 10, source: 'measured' }],
      siblings: [{
        providerId: 'grok-cli',
        role: 'sibling',
        model: 'example-grok-model',
        messages: 1,
        tokensIn: 3000,
        tokensOut: 700,
        cacheReadTokens: 6000,
        cacheWriteTokens: 0,
        source: 'measured'
      }],
      siblingScanned: true
    };

    expect(await applyHistoricalUsageCorrections([parentCorrection])).toMatchObject({ corrected: 1 });
    const day = getUsage().dailyActivity[dayKey];
    expect(day.byProvider[providerId]).toMatchObject({ tokensIn: 100, tokensOut: 200, cacheReadTokens: 1000 });
    expect(day.byProvider['grok-cli']).toMatchObject({
      messages: 1,
      tokensIn: 3000,
      tokensOut: 700,
      cacheReadTokens: 6000,
      source: 'measured'
    });
    expect(day.byProvider['grok-cli'].byModel['example-grok-model']).toMatchObject({ tokensOut: 700 });
    // Both halves are idempotent, under their own independent markers.
    const afterFirst = structuredClone(getUsage());
    expect(await applyHistoricalUsageCorrections([parentCorrection])).toMatchObject({ corrected: 0 });
    expect(getUsage()).toEqual(afterFirst);
  });

  // The parent pass ran long ago, so there is no estimate left to remove and no
  // reason to require a bucket for the parent provider on the target day.
  it('applies a sibling-only correction on a day with no parent bucket', async () => {
    const correction = {
      runId: 'run-example-2',
      day: '2026-07-05',
      providerId,
      model,
      estimate: null,
      measured: null,
      siblings: [{
        providerId: 'antigravity-cli',
        role: 'sibling',
        model: 'example-agy-model',
        messages: 1,
        tokensIn: 100,
        tokensOut: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        source: 'estimate'
      }],
      siblingScanned: true
    };

    expect(await applyHistoricalUsageCorrections([correction])).toMatchObject({ corrected: 1 });
    const day = getUsage().dailyActivity['2026-07-05'];
    expect(day.byProvider[providerId]).toBeUndefined();
    expect(day.byProvider['antigravity-cli']).toMatchObject({ tokensIn: 100, tokensOut: 50, source: 'estimate' });
    expect(day).toMatchObject({ messages: 1, tokensOut: 50, tokens: 50 });
  });

  it.each([
    // dayKey holds the estimate. The run ended at 02:00Z the next day, which is still dayKey in Los Angeles.
    ['the local day of a run that ended after UTC midnight', 1, 2],
    // Recorded before days moved to the configured timezone: only the UTC day holds the estimate.
    ['the UTC day when only that one holds the estimate', 0, 2],
  ])('replaces the estimate on %s', async (_name, dayOffset, hour) => {
    getUserTimezone.mockResolvedValueOnce('America/Los_Angeles');
    const ended = new Date(Date.parse(`${dayKey}T00:00:00Z`) + dayOffset * 86_400_000 + hour * 3_600_000).toISOString();
    expect(await applyHistoricalUsageCorrections([{
      runId: 'run-example-5', day: ended.slice(0, 10), endTime: ended, providerId, model,
      estimate: { messages: 1, tokensIn: 20, tokensOut: 50 },
      measured: [{ providerId, model, messages: 2, tokensIn: 100, tokensOut: 200, source: 'measured' }],
    }])).toMatchObject({ corrected: 1 });
    expect(Object.keys(getUsage().dailyActivity)).toEqual([dayKey]);
    expect(getUsage().dailyActivity[dayKey].byProvider[providerId]).toMatchObject({ messages: 2, tokensIn: 100, tokensOut: 200, source: 'measured' });
  });

  it('records the earliest activity day when a sibling correction creates an older day', async () => {
    expect(getFirstActivityDay()).toBe(dayKey);
    await applyHistoricalUsageCorrections([{
      runId: 'run-example-3', day: '2026-06-01', providerId, model, estimate: null, measured: null,
      siblings: [{ providerId: 'grok-cli', model: 'example-grok-model', messages: 1, tokensOut: 5, source: 'measured' }],
      siblingScanned: true,
    }]);
    expect(getFirstActivityDay()).toBe('2026-06-01');
  });

  it('clears the source of a bucket whose whole estimate is replaced by nothing', async () => {
    expect(await applyHistoricalUsageCorrections([{
      runId: 'run-example-4', day: dayKey, providerId, model,
      estimate: { messages: 1, tokensIn: 20, tokensOut: 50 },
      measured: [],
    }])).toMatchObject({ corrected: 1 });
    const providerDay = getUsage().dailyActivity[dayKey].byProvider[providerId];
    expect(providerDay).toMatchObject({ messages: 0, tokensIn: 0, tokensOut: 0, source: null });
    expect(providerDay.byModel[model]).toMatchObject({ messages: 0, tokensOut: 0, source: null });
  });
});

describe('usage.js — partial historical corrections and all-time rollups', () => {
  const dayKey = '2026-07-01';
  const providerId = 'claude-code-tui';
  const estimatedModel = 'claude-opus-5';
  const measuredModel = 'claude-sonnet-5';

  beforeEach(async () => {
    vi.clearAllMocks();
    readJSONFile.mockResolvedValueOnce(makeUsage({
      [dayKey]: {
        sessions: 2,
        messages: 3,
        tokens: 150,
        byProvider: {
          [providerId]: {
            name: 'Claude Code TUI', sessions: 2, messages: 3, tokensIn: 60, tokensOut: 150,
            cacheReadTokens: 0, cacheWriteTokens: 0, source: 'estimate',
            byModel: {
              [estimatedModel]: { sessions: 1, messages: 2, tokensIn: 40, tokensOut: 100, source: 'estimate' },
              [measuredModel]: { sessions: 1, messages: 1, tokensIn: 20, tokensOut: 50, source: 'estimate' },
            }
          }
        }
      }
    }, {
      totalSessions: 2,
      totalMessages: 3,
      totalTokens: { input: 60, output: 150 },
      byProvider: { [providerId]: { name: 'Claude Code TUI', sessions: 2, messages: 3, tokens: 150 } },
      byModel: {
        [estimatedModel]: { sessions: 1, messages: 2, tokens: 100 },
        [measuredModel]: { sessions: 1, messages: 1, tokens: 50 },
      }
    }));
    await loadUsage();
    vi.clearAllMocks();
  });

  // One of two estimated runs is reconciled, and its transcript names a
  // different model than the estimate was booked under.
  const correction = {
    runId: 'run-example-partial',
    day: dayKey,
    providerId,
    model: estimatedModel,
    estimate: { messages: 1, tokensIn: 20, tokensOut: 50 },
    measured: {
      providerId, model: measuredModel, messages: 2, tokensIn: 30, tokensOut: 70,
      cacheReadTokens: 5, cacheWriteTokens: 5, source: 'measured'
    },
    repairIds: ['repair-parent'],
    siblings: [
      { model: 'example-model', messages: 4, tokensOut: 400, repairIds: ['repair-unrouted'] },
      { providerId: 'grok-cli', model: 'example-grok-model', messages: 1, tokensOut: 9, source: 'measured', repairIds: ['repair-sibling'] },
    ],
    siblingScanned: false,
  };

  it('keeps the remaining estimate visible as mixed and moves the all-time rollups by the delta', async () => {
    expect(await applyHistoricalUsageCorrections([correction])).toEqual({
      corrected: 1, correctedRunIds: ['run-example-partial']
    });
    expect(atomicWrite).toHaveBeenCalledTimes(1);

    const usage = getUsage();
    const providerDay = usage.dailyActivity[dayKey].byProvider[providerId];
    expect(providerDay).toMatchObject({
      messages: 4, tokensIn: 70, tokensOut: 170, cacheReadTokens: 5, cacheWriteTokens: 5, source: 'mixed'
    });
    expect(providerDay.byModel[estimatedModel]).toMatchObject({ messages: 1, tokensIn: 20, tokensOut: 50, source: 'mixed' });
    expect(providerDay.byModel[measuredModel]).toMatchObject({
      messages: 3, tokensIn: 50, tokensOut: 120, cacheReadTokens: 5, cacheWriteTokens: 5, source: 'mixed'
    });
    expect(usage.dailyActivity[dayKey].byProvider['grok-cli']).toMatchObject({ messages: 1, tokensOut: 9, source: 'measured' });
    expect(usage.dailyActivity[dayKey]).toMatchObject({ messages: 5, tokensIn: 70, tokensOut: 179, tokens: 179 });

    // Input carries the measured cache tiers; the unrouted sibling adds nothing.
    expect(usage.totalMessages).toBe(5);
    expect(usage.totalTokens).toEqual({ input: 80, output: 179 });
    expect(usage.byProvider[providerId]).toMatchObject({ messages: 4, tokens: 170 });
    expect(usage.byProvider['grok-cli']).toMatchObject({ messages: 1, tokens: 9 });
    expect(usage.byModel[estimatedModel]).toMatchObject({ messages: 1, tokens: 50 });
    expect(usage.byModel[measuredModel]).toMatchObject({ messages: 3, tokens: 120 });

    expect(usage.grokRepairIds).toEqual(['repair-sibling', 'repair-parent']);
    expect(usage.reconciledRuns).toHaveProperty('run-example-partial');
    expect(usage.siblingReconciledRuns).not.toHaveProperty('run-example-partial');
  });
});



describe('buildUsageReport — local models under a paid provider', () => {
  // A Claude-Code-flavored CLI can be pointed at a local Ollama backend. Its
  // provider id stays `claude-*` (correctly PAID to isFreeProvider) while the
  // model is `qwen3.6:35b`. Before the per-model check, that row resolved
  // through the `claude` provider default and invented ~$131 of cost for a day
  // of free local inference. This test bills through the REPORT, not the
  // predicate, so it fails if the wiring is ever dropped.
  const paidClaudeProvider = [{ id: 'claude-code-tui', name: 'Claude Code TUI', type: 'cli', command: 'claude' }];
  const dayWith = (model) => ({
    '2026-07-01': {
      sessions: 1, messages: 1,
      byProvider: {
        'claude-code-tui': {
          name: 'Claude Code TUI', sessions: 1, messages: 1,
          tokensIn: 5000, tokensOut: 100_000,
          cacheReadTokens: 370_000_000, cacheWriteTokens: 5_000_000,
          source: 'measured',
          byModel: {
            [model]: {
              sessions: 1, messages: 1, tokensIn: 5000, tokensOut: 100_000,
              cacheReadTokens: 370_000_000, cacheWriteTokens: 5_000_000, source: 'measured'
            }
          }
        }
      }
    }
  });

  it('prices a local model at zero even under a paid provider id', () => {
    const report = buildUsageReport(dayWith('qwen3.6:35b'), { providers: paidClaudeProvider });
    expect(report.totals.estimatedCost).toBe(0);
    expect(report.providers[0].models[0].rateMatch).toBe('free');
    // The tokens are still reported — only the cost is zero.
    expect(report.totals.cacheReadTokens).toBe(370_000_000);
  });

  it('still bills a hosted model on the same provider', () => {
    const report = buildUsageReport(dayWith('claude-opus-5'), { providers: paidClaudeProvider });
    expect(report.totals.estimatedCost).toBeGreaterThan(100);
    expect(report.providers[0].models[0].rateMatch).toBe('exact');
  });

  it('bills only the hosted half of a mixed local/hosted day', () => {
    const daily = {
      '2026-07-01': {
        sessions: 2, messages: 2,
        byProvider: {
          'claude-code-tui': {
            name: 'Claude Code TUI', sessions: 2, messages: 2,
            tokensIn: 0, tokensOut: 2_000_000, cacheReadTokens: 0, cacheWriteTokens: 0,
            source: 'measured',
            byModel: {
              'qwen3.6:35b': { sessions: 1, messages: 1, tokensIn: 0, tokensOut: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, source: 'measured' },
              'claude-opus-5': { sessions: 1, messages: 1, tokensIn: 0, tokensOut: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, source: 'measured' }
            }
          }
        }
      }
    };
    const report = buildUsageReport(daily, { providers: paidClaudeProvider });
    // 1M output on claude-opus-5 = $25; the local million is free.
    expect(report.totals.estimatedCost).toBeCloseTo(25, 2);
  });
});

describe('buildUsageReport — a declared service plan (#7563)', () => {
  // One NVIDIA endpoint, two instances: the record's declared plan is the ONLY
  // thing that separates the free tier from metered use, so the report must
  // bill from it — through the report, not the predicate.
  const nim = (id, servicePlan) => ({ id, name: id, type: 'api', endpoint: 'https://integrate.api.nvidia.com/v1', servicePlan });
  const dayFor = (providerId) => ({
    '2026-07-02': {
      sessions: 1, messages: 1,
      byProvider: {
        [providerId]: {
          name: providerId, sessions: 1, messages: 1, tokensIn: 0, tokensOut: 1_000_000,
          cacheReadTokens: 0, cacheWriteTokens: 0, source: 'measured',
          byModel: { 'meta/llama-example-70b': { sessions: 1, messages: 1, tokensIn: 0, tokensOut: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, source: 'measured' } }
        }
      }
    }
  });

  it('attributes a free-plan instance as free and a paid-plan one as metered', () => {
    const free = buildUsageReport(dayFor('nim-free'), { providers: [nim('nim-free', 'free')] });
    expect(free.totals.estimatedCost).toBe(0);
    expect(free.providers[0].free).toBe(true);

    const paid = buildUsageReport(dayFor('nim-paid'), { providers: [nim('nim-paid', 'paid')] });
    expect(paid.totals.estimatedCost).toBeGreaterThan(0);
    expect(paid.providers[0].free).toBe(false);

    const local = buildUsageReport(dayFor('remote-daemon'), { providers: [{ ...nim('remote-daemon', 'local'), endpoint: 'http://daemon.example.com:11434/v1' }] });
    expect(local.totals.estimatedCost).toBe(0);
  });
});

describe('usage.js — limit-block ledger (#7408)', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_DATE);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const loadEmpty = async (extras = {}) => {
    readJSONFile.mockResolvedValueOnce(makeUsage({}, extras));
    await loadUsage();
  };

  it('records a block with timestamp, provider, and reset hint', async () => {
    await loadEmpty();
    const entry = await recordLimitBlock({
      providerId: 'opencode-zen-cli',
      model: 'opencode/big-pickle',
      category: 'usage-limit',
      message: 'hit your usage limit',
      resetHint: '2 hours',
      at: new Date('2025-06-11T10:00:00.000Z').getTime()
    });
    expect(entry.providerId).toBe('opencode-zen-cli');
    expect(entry.model).toBe('opencode/big-pickle');
    expect(entry.resetHint).toBe('2 hours');
    expect(getUsage().blockEvents).toHaveLength(1);
  });

  it('ignores a block without a provider id', async () => {
    await loadEmpty();
    expect(await recordLimitBlock({})).toBeNull();
    expect(getUsage().blockEvents).toHaveLength(0);
  });

  it('coalesces a repeated report of the same incident instead of stacking', async () => {
    await loadEmpty();
    const at = Date.now();
    await recordLimitBlock({ providerId: 'opencode-zen', at });
    await recordLimitBlock({ providerId: 'opencode-zen', at: at + 30_000 });
    expect(getUsage().blockEvents).toHaveLength(1);
    // A genuinely later block (past the dedupe window) is a new row.
    await recordLimitBlock({ providerId: 'opencode-zen', at: at + 120_000 });
    expect(getUsage().blockEvents).toHaveLength(2);
  });

  it('seeds blockEvents on installs that predate the ledger', async () => {
    const legacy = makeUsage({});
    delete legacy.blockEvents;
    readJSONFile.mockResolvedValueOnce(legacy);
    await loadUsage();
    expect(getUsage().blockEvents).toEqual([]);
    const entry = await recordLimitBlock({ providerId: 'opencode-zen' });
    expect(entry).not.toBeNull();
  });

  it('sums ledger volume since a block day, and nulls an undateable block', () => {
    const daily = {
      '2025-06-10': {
        sessions: 1, messages: 1,
        byProvider: { 'opencode-zen': { name: 'Zen', sessions: 1, messages: 2, tokensIn: 100, tokensOut: 200 } }
      },
      '2025-06-11': {
        sessions: 1, messages: 1,
        byProvider: { 'opencode-zen': { name: 'Zen', sessions: 2, messages: 3, tokensIn: 400, tokensOut: 800 } }
      }
    };
    const volume = providerVolumeSinceBlock(daily, {}, 'opencode-zen', '2025-06-11');
    expect(volume).toMatchObject({ sessions: 2, messages: 3, tokensIn: 400, tokensOut: 800 });
    expect(providerVolumeSinceBlock(daily, {}, 'opencode-zen', null)).toBeNull();
    expect(providerVolumeSinceBlock(daily, {}, 'other-provider', '2025-06-11'))
      .toMatchObject({ sessions: 0, messages: 0, tokensIn: 0, tokensOut: 0 });
  });

  it('exposes free-tier rows and block signals on the summary', async () => {
    const day = daysAgo(0);
    readJSONFile.mockResolvedValueOnce(makeUsage({
      [day]: {
        sessions: 1, messages: 1,
        byProvider: {
          'opencode-zen-cli': {
            name: 'OpenCode Zen CLI', sessions: 1, messages: 1,
            tokensIn: 100, tokensOut: 500, cacheReadTokens: 0, cacheWriteTokens: 0,
            source: 'mixed',
            byModel: {
              'opencode/big-pickle': {
                sessions: 1, messages: 1, tokensIn: 100, tokensOut: 500,
                cacheReadTokens: 0, cacheWriteTokens: 0, source: 'mixed'
              }
            }
          }
        }
      }
    }, {
      blockEvents: [{
        providerId: 'opencode-zen-cli', model: null, category: 'usage-limit',
        message: 'hit your usage limit', resetHint: '2 hours',
        at: new Date(`${day}T10:00:00.000Z`).getTime()
      }]
    }));
    await loadUsage();
    const summary = getUsageSummary();
    expect(summary.freeTier.basis).toBe('ledger');
    expect(summary.freeTier.providers.map((row) => row.id)).toContain('opencode-zen-cli');
    const zen = summary.freeTier.providers.find((row) => row.id === 'opencode-zen-cli');
    expect(zen.free).toBe(true);
    expect(zen.estimatedCost).toBe(0);
    expect(zen.source).toBe('mixed');
    expect(summary.freeTier.blocks).toHaveLength(1);
    expect(summary.freeTier.blocks[0].volumeSince).toMatchObject({ sessions: 1, messages: 1 });
  });
});

describe('Grok long-context and Imagine pricing', () => {
  it('doubles only the long-context subset and prices an image row on its own', () => {
    const report = buildUsageReport({
      '2026-10-01': {
        byProvider: {
          'grok-cli': {
            name: 'Grok',
            tokensIn: 300_000,
            tokensOut: 10_000,
            longTokensIn: 200_000,
            longTokensOut: 1_000,
            byModel: {
              'grok-4.7': {
                tokensIn: 300_000,
                tokensOut: 10_000,
                longTokensIn: 200_000,
                longTokensOut: 1_000,
                source: 'measured',
              },
              'grok-imagine-image-2.0': { images: 1, source: 'measured' },
            },
          },
        },
      },
    });
    const models = Object.fromEntries(report.providers[0].models.map((row) => [row.model, row]));
    // 300k in + 10k out at $2/$6 = $0.66, plus 200k in + 1k out again = $0.406.
    expect(models['grok-4.7'].estimatedCost).toBeCloseTo(1.07);
    expect(models['grok-4.7'].tokensIn).toBe(300_000);
    expect(models['grok-imagine-image-2.0'].estimatedCost).toBeCloseTo(0.04);
    expect(models['grok-imagine-image-2.0'].tokensIn).toBe(0);
    expect(report.totals.tokensIn).toBe(300_000);
    expect(report.totals.estimatedCost).toBeCloseTo(1.11);
  });

  it('adds the published fast increment on top of the long-context extra', () => {
    const report = buildUsageReport({
      '2026-10-01': {
        byProvider: {
          'grok-cli': {
            name: 'Grok',
            tokensIn: 300_000,
            tokensOut: 10_000,
            longTokensIn: 200_000,
            longTokensOut: 1_000,
            fastTokensIn: 200_000,
            fastTokensOut: 1_000,
            byModel: {
              'grok-4.7': {
                tokensIn: 300_000,
                tokensOut: 10_000,
                longTokensIn: 200_000,
                longTokensOut: 1_000,
                fastTokensIn: 200_000,
                fastTokensOut: 1_000,
                source: 'measured',
              },
            },
          },
        },
      },
    });
    // Base $0.66 + long $0.406 + fast $0.406.
    expect(report.providers[0].models[0].estimatedCost).toBeCloseTo(1.472);
  });

  it('prices published Codex Fast and Ultrafast extras and leaves an unpublished fast subset at the base rate', () => {
    const day = (model, counts) => ({
      byProvider: { codex: { name: 'Codex', ...counts, byModel: { [model]: { ...counts, source: 'measured' } } } },
    });
    const cost = (model, counts) => buildUsageReport({ '2026-10-01': day(model, counts) }).providers[0].models[0].estimatedCost;
    // gpt-5.3-codex $1.75/1M in. Fast is one extra base charge: $3.50.
    expect(cost('gpt-5.3-codex', { tokensIn: 1_000_000, fastTokensIn: 1_000_000 })).toBeCloseTo(3.5);
    // Cached input is $0.175/1M. The extra applies to that tier too.
    expect(cost('gpt-5.3-codex', { cacheReadTokens: 1_000_000, fastCacheReadTokens: 1_000_000 })).toBeCloseTo(0.35);
    // gpt-5.5 Fast is 2.5× ($5 + 1.5×$5).
    expect(cost('gpt-5.5', { tokensIn: 1_000_000, fastTokensIn: 1_000_000 })).toBeCloseTo(12.5);
    // Ultrafast is 6× on gpt-6-astra ($10 + 5×$10) and not on gpt-6.1-terra.
    expect(cost('gpt-6-astra', { tokensIn: 1_000_000, ultrafastTokensIn: 1_000_000 })).toBeCloseTo(60);
    expect(cost('gpt-6.1-terra', { tokensIn: 1_000_000, ultrafastTokensIn: 1_000_000 })).toBeCloseTo(1);
    expect(cost('gpt-5.4-nano', { tokensIn: 1_000_000, fastTokensIn: 1_000_000 })).toBeCloseTo(0.2);
    expect(cost('grok-4.6', { tokensIn: 1_000_000, fastTokensIn: 1_000_000 })).toBeCloseTo(2);
    // gpt-4o has no published Fast row. The gpt family fallback prices the base only.
    expect(cost('gpt-4o', { tokensIn: 1_000_000, fastTokensIn: 1_000_000 })).toBeCloseTo(2.5);
    // An id that contains a published model keeps that model's Fast schedule.
    expect(cost('vendor/gpt-5.3-codex', { tokensIn: 1_000_000, fastTokensIn: 1_000_000 })).toBeCloseTo(3.5);
  });
});

describe('durable Codex boundaries', () => {
  const claims = [['/example/rollout.jsonl', { tokensIn: 20, tokensOut: 10 }]];
  beforeEach(async () => {
    vi.clearAllMocks();
    readJSONFile.mockImplementation(async () => makeUsage({}, { reconciledRuns: { legacy: '2026-07-01T10:00:00.000Z' } }));
    await loadUsage();
  });

  it('commits exact claims with counts while preserving legacy and estimate-only markers', async () => {
    const { getRecentCodexUsageClaims, getReconciledUsageRunIds } = await import('./usage.js');
    await recordRunUsage({ providerId: 'codex-tui', tokensIn: 20, tokensOut: 10, source: 'measured' }, {
      reconciledRunId: 'measured-example', siblings: true, codexHighWater: claims
    });
    await recordRunUsage({ providerId: 'example-cli', tokensOut: 3, source: 'estimate' }, {
      reconciledRunId: 'estimated-example', codexHighWater: []
    });
    const saved = JSON.parse(atomicWrite.mock.calls.at(-1)[1]);
    expect(saved.totalTokens.output).toBe(13);
    expect(saved.reconciledRuns['measured-example']).toMatchObject({ codexHighWater: claims });
    expect(saved.reconciledRuns.legacy).toBe('2026-07-01T10:00:00.000Z');
    expect(typeof saved.reconciledRuns['estimated-example']).toBe('string');
    expect(getReconciledUsageRunIds()).toEqual(expect.arrayContaining(['legacy', 'measured-example', 'estimated-example']));
    expect(await getRecentCodexUsageClaims(0)).toEqual(claims);
    expect(await getRecentCodexUsageClaims(Date.now() + 60_000)).toEqual([]);
    const restored = await getRecentCodexUsageClaims(0);
    restored[0][1].tokensOut = 1000;
    expect(await getRecentCodexUsageClaims(0)).toEqual(claims);
  });

  it('cannot restore uncommitted claims after a failed save and process reload', async () => {
    const { getRecentCodexUsageClaims } = await import('./usage.js');
    const record = { providerId: 'codex-tui', tokensOut: 10, source: 'measured' };
    const options = { reconciledRunId: 'retry-example', codexHighWater: claims };
    atomicWrite.mockRejectedValueOnce(new Error('simulated disk failure'));
    await expect(recordRunUsage(record, options)).rejects.toThrow('simulated disk failure');
    await loadUsage();
    expect(await getRecentCodexUsageClaims(0)).toEqual([]);
    await recordRunUsage(record, options);
    expect(getUsage().totalTokens.output).toBe(10);
    expect(await getRecentCodexUsageClaims(0)).toEqual(claims);
  });
});

describe('usage.js — one bucket rule for live and historical writes', () => {
  const day = '2025-06-11';
  const counts = { messages: 1, tokensIn: 100, tokensOut: 10, cacheReadTokens: 5, cacheWriteTokens: 0 };
  const records = [
    { providerId: 'example-cli', model: 'example-a', ...counts, longTokensIn: 40, fastTokensOut: 3, source: 'measured' },
    { providerId: 'example-cli', model: 'example-b', ...counts, source: 'estimate' },
    { providerId: 'example-cli', model: 'example-c', ...counts, source: 'measured', nativeUsageUnpersisted: true },
  ];
  const providers = () => getUsage().dailyActivity[day].byProvider;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(FIXED_DATE);
    vi.clearAllMocks();
    readJSONFile.mockResolvedValueOnce(makeUsage({}));
    await loadUsage();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const live = () => recordRunUsage(structuredClone(records));
  const historical = () => applyHistoricalUsageCorrections([{
    runId: 'run-example-unrecorded', providerId: 'example-cli', day, unrecorded: true,
    endTime: FIXED_DATE.toISOString(), measured: structuredClone(records),
  }]);

  it.each([['live', live], ['historical', historical]])('keeps measured and estimated buckets as they were (%s)', async (_name, write) => {
    await write();
    expect(JSON.stringify(providers())).toMatchInlineSnapshot(`"{"example-cli":{"name":"example-cli","sessions":0,"messages":3,"tokensIn":300,"tokensOut":30,"cacheReadTokens":15,"cacheWriteTokens":0,"source":"mixed","byModel":{"example-a":{"sessions":0,"messages":1,"tokensIn":100,"tokensOut":10,"cacheReadTokens":5,"cacheWriteTokens":0,"source":"measured","longTokensIn":40,"fastTokensOut":3},"example-b":{"sessions":0,"messages":1,"tokensIn":100,"tokensOut":10,"cacheReadTokens":5,"cacheWriteTokens":0,"source":"estimate","estimated":{"messages":1,"tokensIn":100,"tokensOut":10,"cacheReadTokens":5}},"example-c":{"sessions":0,"messages":1,"tokensIn":100,"tokensOut":10,"cacheReadTokens":5,"cacheWriteTokens":0,"source":"measured","unpersisted":{"messages":1,"tokensIn":100,"tokensOut":10,"cacheReadTokens":5}}},"longTokensIn":40,"fastTokensOut":3,"estimated":{"messages":1,"tokensIn":100,"tokensOut":10,"cacheReadTokens":5},"unpersisted":{"messages":1,"tokensIn":100,"tokensOut":10,"cacheReadTokens":5}}}"`);
  });

  // Antigravity: one conversation with real counts (100,000) and one without (5,000).
  const mixed = {
    providerId: 'antigravity-cli', model: 'example-agy-model', messages: 2, tokensIn: 105_000, tokensOut: 20,
    cacheReadTokens: 0, cacheWriteTokens: 0, source: 'mixed', estimated: { messages: 1, tokensIn: 5000, tokensOut: 10 },
  };
  const agy = [{ id: 'antigravity-cli', type: 'cli', command: 'agy' }];
  const store = (input) => ({
    days: { [day]: { 'example-agy-model': { messages: 1, input, output: 10 } } },
    coverageStart: day, updatedAt: FIXED_DATE.toISOString(),
  });
  const overlaid = (input) => overlayNativeUsage(getUsage().dailyActivity, { stores: { agy: store(input) }, providers: agy })[day];
  const unrecorded = (record) => applyHistoricalUsageCorrections([{
    runId: 'run-example-mixed', providerId: record.providerId, day, unrecorded: true,
    endTime: FIXED_DATE.toISOString(), measured: [record],
  }]);
  const replacingEstimate = async (record) => {
    const estimate = { providerId: record.providerId, model: record.model, tokensIn: 40, tokensOut: 4, source: 'estimate' };
    await recordRunUsage(estimate);
    await applyHistoricalUsageCorrections([{
      runId: 'run-example-mixed', providerId: record.providerId, model: record.model, day,
      estimate: { ...estimate, messages: 1 }, measured: record,
    }]);
  };

  it.each([
    ['a live run', recordRunUsage],
    ['an unrecorded run', unrecorded],
    ['a replaced estimate', replacingEstimate],
  ])('stores a mixed record the same way for %s', async (_name, write) => {
    await write(structuredClone(mixed));

    const bucket = providers()['antigravity-cli'];
    for (const target of [bucket, bucket.byModel['example-agy-model']]) {
      expect(target).toMatchObject({ messages: 2, tokensIn: 105_000, tokensOut: 20, source: 'mixed' });
      expect(target.estimated).toEqual({ messages: 1, tokensIn: 5000, tokensOut: 10 });
    }
    expect(overlaid(100_000).tokensIn).toBe(105_000);
    expect(buildUsageReport(getUsage().dailyActivity, { providers: agy }).providers[0].source).toBe('mixed');
    expect(buildUsageReport(buildUsageDigest(getUsage()).dailyActivity, { providers: agy }).providers[0].source).toBe('mixed');
  });

  it.each([
    ['a live run', recordRunUsage],
    ['an unrecorded run', unrecorded],
    ['a replaced estimate', replacingEstimate],
  ])('adds each part of a mixed ephemeral record back once for %s', async (_name, write) => {
    // A saved measured run beside it, so a double count is not hidden by the bucket total.
    await recordRunUsage({ providerId: 'antigravity-cli', model: 'example-agy-model', tokensIn: 1000, source: 'measured' });
    await write({ ...structuredClone(mixed), nativeUsageUnpersisted: true });

    expect(providers()['antigravity-cli'].unpersisted).toEqual({ messages: 1, tokensIn: 100_000, tokensOut: 10 });
    expect(overlaid(1000).tokensIn).toBe(106_000);
  });

  it('stamps the cache tiers on a legacy bucket during a live write', async () => {
    readJSONFile.mockResolvedValueOnce(makeUsage({ [day]: {
      sessions: 0, messages: 0, tokens: 0,
      byProvider: { 'example-cli': { name: 'Example', sessions: 0, messages: 1, tokensIn: 2, tokensOut: 2, byModel: {} } },
    } }));
    await loadUsage();
    await recordRunUsage({ providerId: 'example-cli', tokensIn: 1, source: 'measured' });
    expect(JSON.stringify(providers())).toMatchInlineSnapshot(`"{"example-cli":{"name":"Example","sessions":0,"messages":2,"tokensIn":3,"tokensOut":2,"byModel":{},"cacheReadTokens":0,"cacheWriteTokens":0,"source":"mixed"}}"`);
  });
});
