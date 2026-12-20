import { describe, expect, it } from 'vitest';
import { cleanShotFinishing } from './shotFinishing.js';
import { FILM_SHOT_PROMPT_MAX, shotFinishingSchema } from './shotEffectsValidation.js';
import { writersRoomFinishingSchema } from '../writersRoomValidation.js';

describe('Film shot prompt in finishing', () => {
  it('keeps a shot prompt and drops a blank or cleared one', () => {
    expect(cleanShotFinishing({ prompt: 'Wide on the doorway' })).toEqual({ prompt: 'Wide on the doorway' });
    expect(cleanShotFinishing({ prompt: '   ' })).toBeNull();
    expect(cleanShotFinishing({ prompt: null, cutEffect: 'flash' })).toEqual({ cutEffect: 'flash' });
  });

  it('accepts a prompt at the limit through the finishing save schema', () => {
    const prompt = 'x'.repeat(FILM_SHOT_PROMPT_MAX);
    const parsed = writersRoomFinishingSchema.parse({ baseRevision: null, shots: { A1: { prompt } } });
    expect(parsed.shots.A1.prompt).toBe(prompt);
  });

  it('refuses an over-limit prompt with its count instead of cutting it', () => {
    const result = shotFinishingSchema.safeParse({ prompt: 'x'.repeat(FILM_SHOT_PROMPT_MAX + 1) });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error.issues)).toContain(`${FILM_SHOT_PROMPT_MAX + 1} characters`);
  });
});
