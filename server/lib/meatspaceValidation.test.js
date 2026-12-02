import { describe, expect, it } from 'vitest';
import { bodyEntrySchema } from './meatspaceValidation.js';

describe('bodyEntrySchema', () => {
  it('refuses entries with no body measurements', () => {
    expect(bodyEntrySchema.safeParse({}).success).toBe(false);
    expect(bodyEntrySchema.safeParse({ date: '2024-06-01' }).success).toBe(false);
    expect(bodyEntrySchema.safeParse({ date: '2024-06-01', musclePct: null }).success).toBe(false);
  });

  it.each([
    { weightLbs: 150 },
    { weightKg: 70 },
    { musclePct: 40 },
    { fatPct: 18 },
    { boneMass: 7.2 },
    { temperature: 98.6 },
  ])('accepts a single measurement: %j', (payload) => {
    expect(bodyEntrySchema.safeParse(payload).success).toBe(true);
  });
});
