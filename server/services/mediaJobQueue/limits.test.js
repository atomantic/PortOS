import { afterEach, describe, expect, it } from 'vitest';
import { quotaCooldownResumeAt, resetLimitsForTests, restoreQuotaCooldowns } from './limits.js';

afterEach(resetLimitsForTests);

describe('restoreQuotaCooldowns', () => {
  const now = Date.parse('2026-12-01T20:00:00Z');
  const resumeAt = now + 60 * 60_000;

  // A damaged row must be reported without costing the readable rows on either side of it.
  it.each([
    ['is not a list', null],
    ['has an extra field', ['local', resumeAt, 'extra']],
    ['has no provider', ['', resumeAt]],
    ['has a non-numeric reset', ['local', 'soon']],
  ])('keeps the good cooldowns and reports the damage when one entry %s', (_label, damaged) => {
    expect(restoreQuotaCooldowns([['codex', resumeAt], damaged, ['grok', resumeAt]], now)).toBe(false);
    const heldUntil = (mode) => quotaCooldownResumeAt({ params: { mode } }, now);
    expect([heldUntil('codex'), heldUntil('grok'), heldUntil('local')]).toEqual([resumeAt, resumeAt, 0]);
  });
});
