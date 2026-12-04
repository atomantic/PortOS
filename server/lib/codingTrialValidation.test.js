import { describe, expect, it } from 'vitest';
import { codingTrialStartSchema } from './codingTrialValidation.js';

describe('codingTrialStartSchema', () => {
  const presets = ['local-a', 'local-b'];

  it('accepts an offered pass count or none', () => {
    expect(codingTrialStartSchema.safeParse({ presets }).success).toBe(true);
    expect(codingTrialStartSchema.safeParse({ presets, passes: 5 }).data).toEqual({ presets, passes: 5 });
  });

  it('refuses a pass count the page does not offer', () => {
    expect(codingTrialStartSchema.safeParse({ presets, passes: 2 }).success).toBe(false);
    expect(codingTrialStartSchema.safeParse({ presets, passes: 50 }).success).toBe(false);
  });
});
