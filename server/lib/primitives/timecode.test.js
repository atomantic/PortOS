import { describe, it, expect } from 'vitest';
import { formatTimecode } from './timecode.js';

describe('formatTimecode', () => {
  it('carries rounding into the minutes instead of printing 60 seconds', () => {
    expect(formatTimecode(59.996)).toBe('1:00.00');
    expect(formatTimecode(119.999)).toBe('2:00.00');
    expect(formatTimecode(59.97, 1)).toBe('1:00.0');
  });

  it('handles the minute and hour boundaries at whole-second precision', () => {
    const atWholeSeconds = [59.4, 59.5, 59.99, 60, 3599.5, 3600].map((sec) => formatTimecode(sec, 0));
    expect(atWholeSeconds).toEqual(['0:59', '1:00', '1:00', '1:00', '60:00', '60:00']);
  });

  it('keeps ordinary values unchanged', () => {
    expect(formatTimecode(95.42)).toBe('1:35.42');
    expect(formatTimecode(5, 1)).toBe('0:05.0');
  });

  it('renders negative and non-finite input as zero', () => {
    for (const bad of [-3, NaN, Infinity, undefined, null]) expect(formatTimecode(bad)).toBe('0:00.00');
    expect(formatTimecode(NaN, 0)).toBe('0:00');
  });
});
