import { describe, expect, it } from 'vitest';
import { mapHealthValidationErrors, parseOptionalNumber } from './mapHealthValidationErrors.js';

describe('mapHealthValidationErrors', () => {
  const FIELDS = new Set(['date', 'systolic', 'diastolic']);

  it('maps known field paths to fieldErrors and keeps the first message per field', () => {
    const err = new Error('Validation failed');
    err.context = {
      details: [
        { path: 'systolic', message: 'Must be at least 40' },
        { path: 'systolic', message: 'Second systolic message' },
        { path: 'diastolic', message: 'Must be at most 200' },
      ],
    };

    expect(mapHealthValidationErrors(err, FIELDS, 'Fallback')).toEqual({
      fieldErrors: {
        systolic: 'Must be at least 40',
        diastolic: 'Must be at most 200',
      },
      formError: null,
    });
  });

  it('accepts an array of allowed field names', () => {
    const err = { context: { details: [{ path: 'date', message: 'Invalid date' }] } };
    expect(mapHealthValidationErrors(err, ['date'])).toEqual({
      fieldErrors: { date: 'Invalid date' },
      formError: null,
    });
  });

  it('routes unknown or root-level detail messages to formError', () => {
    const err = {
      context: {
        details: [
          { path: '', message: 'Provide at least one measurement' },
          { path: 'other', message: 'Ignored second form error' },
        ],
      },
    };

    expect(mapHealthValidationErrors(err, FIELDS, 'Fallback')).toEqual({
      fieldErrors: {},
      formError: 'Provide at least one measurement',
    });
  });

  it('falls back to err.message and then caller-supplied fallbackMessage when details are absent or empty', () => {
    expect(mapHealthValidationErrors(new Error('Network error'), FIELDS, 'Failed to save reading')).toEqual({
      fieldErrors: {},
      formError: 'Network error',
    });

    expect(mapHealthValidationErrors({ context: { details: [] } }, FIELDS, 'Failed to save reading')).toEqual({
      fieldErrors: {},
      formError: 'Failed to save reading',
    });

    expect(mapHealthValidationErrors(null, FIELDS, 'Failed to save workout')).toEqual({
      fieldErrors: {},
      formError: 'Failed to save workout',
    });
  });
});

describe('parseOptionalNumber', () => {
  it('returns undefined for empty or nullish values, numbers for finite strings, and raw value otherwise', () => {
    expect(parseOptionalNumber('')).toBeUndefined();
    expect(parseOptionalNumber(null)).toBeUndefined();
    expect(parseOptionalNumber(undefined)).toBeUndefined();
    expect(parseOptionalNumber('120')).toBe(120);
    expect(parseOptionalNumber('98.6')).toBe(98.6);
    expect(parseOptionalNumber('abc')).toBe('abc');
  });
});
