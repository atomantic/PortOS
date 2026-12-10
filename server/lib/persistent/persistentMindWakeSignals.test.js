import { describe, expect, it } from 'vitest';
import {
  createDefaultPersistentMindWakeSignals,
  mergePersistentMindWakeSignals,
  normalizePersistentMindWakeSignals,
  persistentMindWakeSignalsSchema,
} from './persistentMindWakeSignals.js';

describe('persistent mind wake-signal settings', () => {
  it('defaults every signal on with a bounded item count', () => {
    expect(normalizePersistentMindWakeSignals(undefined)).toEqual(createDefaultPersistentMindWakeSignals());
    expect(createDefaultPersistentMindWakeSignals().signals['x-saved']).toEqual({ enabled: true, maxItems: 10 });
  });

  it('merges a one-field patch over the stored signal and clamps item counts', () => {
    const stored = mergePersistentMindWakeSignals(undefined, { signals: { 'x-saved': { maxItems: 5 } } });
    expect(mergePersistentMindWakeSignals(stored, { signals: { 'x-saved': { enabled: false } } }).signals['x-saved']).toEqual({ enabled: false, maxItems: 5 });
    expect(normalizePersistentMindWakeSignals({ signals: { 'x-saved': { maxItems: 500 } } }).signals['x-saved'].maxItems).toBe(30);
  });

  it('refuses unknown signals and out-of-range counts at the API boundary', () => {
    expect(persistentMindWakeSignalsSchema.safeParse({ signals: { other: { enabled: true } } }).success).toBe(false);
    expect(persistentMindWakeSignalsSchema.safeParse({ signals: { 'x-saved': { maxItems: 0 } } }).success).toBe(false);
    expect(persistentMindWakeSignalsSchema.safeParse({ signals: { 'x-saved': { enabled: false } } }).success).toBe(true);
  });
});
