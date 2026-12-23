import { describe, it, expect } from 'vitest';
import { jobStatusTone } from './jobStatusTone.js';

describe('jobStatusTone', () => {
  it.each([
    ['queued', 'muted'], ['pending', 'muted'], ['canceled', 'muted'], ['cancelled', 'muted'],
    ['running', 'accent'], ['rendering', 'accent'], ['encoding', 'accent'], ['generating', 'accent'],
    ['completed', 'success'], ['complete', 'success'], ['done', 'success'],
    ['failed', 'error'], ['error', 'error'],
    ['paused', 'warning'], ['interrupted', 'warning'], ['blocked', 'warning'], ['stale', 'warning'],
    ['partial', 'warning'], ['orphaned', 'warning'], ['held', 'warning'],
    ['unknown', 'muted'], [undefined, 'muted'], ['toString', 'muted'],
  ])('%s is %s', (status, tone) => {
    expect(jobStatusTone(status)).toBe(tone);
  });
});
