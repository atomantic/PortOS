import { describe, expect, it } from 'vitest';
import { socialAccountSchema, socialAccountUpdateSchema } from './socialAccountValidation.js';

describe('social account URL validation', () => {
  it.each([
    ['http://example.test', true],
    ['https://example.test', true],
    ['javascript:placeholder', false],
    ['data:,placeholder', false],
  ])('validates profile URLs on create and update (%s)', (url, valid) => {
    const created = socialAccountSchema.safeParse({ platform: 'other', username: 'sample', url });
    const updated = socialAccountUpdateSchema.safeParse({ url });
    expect(created.success).toBe(valid);
    expect(updated.success).toBe(valid);
    if (!created.success) expect(created.error.issues[0].path).toEqual(['url']);
    if (!updated.success) expect(updated.error.issues[0].path).toEqual(['url']);
  });
});
