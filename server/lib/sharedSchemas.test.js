import { expect, it } from 'vitest';
import { calendarDateSchema, instantSchema } from './sharedSchemas.js';

it.each(['0001-01-01', '0099-12-31', '2000-02-29', '9999-12-31'])(
  'accepts %s as both a calendar day and the UTC instant at its start', (day) => {
    const instant = day + 'T00:00:00Z';
    expect(calendarDateSchema.parse(day)).toBe(day);
    expect(instantSchema.parse(instant)).toBe(instant);
  },
);

it.each(['0000-01-01', '1900-02-29', '2026-04-31', '10000-01-01'])(
  'rejects %s as a calendar day and as an instant', (day) => {
    expect(calendarDateSchema.safeParse(day).success).toBe(false);
    expect(instantSchema.safeParse(day + 'T00:00:00Z').success).toBe(false);
  },
);
