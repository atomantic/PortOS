import { describe, expect, it } from 'vitest';
import {
  createDefaultPersistentMindWakeSignals,
  mergePersistentMindWakeSignals,
  normalizePersistentMindWakeSignals,
  persistentMindWakeSignalsSchema,
} from './persistentMindWakeSignals.js';

describe('persistent mind wake-signal settings', () => {
  it('defaults the saved posts on and creative play off, each with its own bounded number', () => {
    expect(normalizePersistentMindWakeSignals(undefined)).toEqual(createDefaultPersistentMindWakeSignals());
    expect(createDefaultPersistentMindWakeSignals().signals).toEqual({
      'x-saved': { enabled: true, maxItems: 10 }, 'creative-play': { enabled: false, timesPerDay: 2 },
    });
    const timesPerDay = (value) => normalizePersistentMindWakeSignals({ signals: { 'creative-play': { timesPerDay: value } } }).signals['creative-play'].timesPerDay;
    expect([0, 6, 90, '3'].map(timesPerDay)).toEqual([1, 6, 6, 2]);
  });

  it('merges a one-field patch over the stored signal and clamps item counts', () => {
    const stored = mergePersistentMindWakeSignals(undefined, { signals: { 'x-saved': { maxItems: 5 } } });
    expect(mergePersistentMindWakeSignals(stored, { signals: { 'x-saved': { enabled: false } } }).signals['x-saved']).toEqual({ enabled: false, maxItems: 5 });
    expect(normalizePersistentMindWakeSignals({ signals: { 'x-saved': { maxItems: 500 } } }).signals['x-saved'].maxItems).toBe(30);
  });

  it('keeps the provider usage opt-in independent of saved-post settings', () => {
    expect(createDefaultPersistentMindWakeSignals().includeProviderUsage).toBe(false);
    const optedIn = mergePersistentMindWakeSignals(undefined, { includeProviderUsage: true });
    const updated = mergePersistentMindWakeSignals(optedIn, { signals: { 'x-saved': { enabled: false } } });
    expect(updated).toMatchObject({ includeProviderUsage: true, signals: { 'x-saved': { enabled: false } } });
    expect(mergePersistentMindWakeSignals(updated, { includeProviderUsage: false }).includeProviderUsage).toBe(false);
    expect(persistentMindWakeSignalsSchema.safeParse({ includeProviderUsage: 'true' }).success).toBe(false);
  });

  it('seeds the requested Grok thresholds and preserves unrelated fields on partial edits', () => {
    expect(createDefaultPersistentMindWakeSignals().grokVideoRule).toEqual({ normalAbove: 50, nearResetAtLeast: 5, withinHours: 24 });
    expect(mergePersistentMindWakeSignals(undefined, { grokVideoRule: { withinHours: 12 } }).grokVideoRule)
      .toEqual({ normalAbove: 50, nearResetAtLeast: 5, withinHours: 12 });
    expect(persistentMindWakeSignalsSchema.safeParse({ grokVideoRule: { normalAbove: 100 } }).success).toBe(false);
  });

  it('refuses unknown signals and out-of-range counts at the API boundary', () => {
    expect(persistentMindWakeSignalsSchema.safeParse({ signals: { other: { enabled: true } } }).success).toBe(false);
    expect(persistentMindWakeSignalsSchema.safeParse({ signals: { 'x-saved': { maxItems: 0 } } }).success).toBe(false);
    expect(persistentMindWakeSignalsSchema.safeParse({ signals: { 'x-saved': { enabled: false } } }).success).toBe(true);
    expect(persistentMindWakeSignalsSchema.safeParse({ signals: { 'creative-play': { enabled: true, timesPerDay: 6 } } }).success).toBe(true);
    expect(persistentMindWakeSignalsSchema.safeParse({ signals: { 'creative-play': { timesPerDay: 7 } } }).success).toBe(false);
    expect(persistentMindWakeSignalsSchema.safeParse({ signals: { 'creative-play': { maxItems: 5 } } }).success).toBe(false);
  });
});
