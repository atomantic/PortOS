import { describe, expect, it } from 'vitest';
import { appLaunchVideoRequestSchema } from './htmlCompositionValidation.js';
import {
  LAUNCH_VIDEO_TONES,
  LAUNCH_VIDEO_TONE_IDS,
  LAUNCH_VIDEO_TONE_PROMPT_MAX_CHARS,
  renderLaunchVideoTonePrompt,
} from './launchVideoTones.js';
import '../services/htmlComposition/kit/portos-motion.js';

describe('launch-video tone catalog', () => {
  it('defines eight distinct families with real motion-kit presets and a purposeful transition vocabulary', () => {
    expect(LAUNCH_VIDEO_TONES).toHaveLength(8);
    expect(new Set(LAUNCH_VIDEO_TONE_IDS).size).toBe(9);
    for (const family of LAUNCH_VIDEO_TONES) {
      const { label, description, shotLengthSec: [min, max], springs, overshoot, transitions, type, finish } = family;
      expect([label, description, type, finish].every(field => field.trim())).toBe(true);
      expect(min).toBeGreaterThan(0);
      expect(max).toBeGreaterThanOrEqual(min);
      expect(springs.length).toBeGreaterThan(0);
      for (const spring of springs) expect(globalThis.PortosMotion.SPRINGS).toHaveProperty(spring);
      expect(['none', 'ui-only', 'visible']).toContain(overshoot);
      expect(Object.keys(transitions).length).toBeGreaterThan(0);
      for (const [kind, purpose] of Object.entries(transitions)) expect(kind.trim() && purpose.trim()).toBeTruthy();
      expect(Object.isFrozen(family) && Object.isFrozen(transitions)).toBe(true);
    }
  });

  it.each(LAUNCH_VIDEO_TONE_IDS)('accepts %s and renders a complete prompt within the character cap', id => {
    expect(appLaunchVideoRequestSchema.parse({ tone: id }).tone).toBe(id);
    const prompt = renderLaunchVideoTonePrompt(id);
    expect(prompt.length).toBeLessThan(LAUNCH_VIDEO_TONE_PROMPT_MAX_CHARS);
    expect(prompt).toMatch(/^## Launch video tone: /u);
    expect(prompt).toContain('The app’s palette and fonts still apply.');
  });

  it('retains Default for callers that omit tone and refuses unknown ids', () => {
    expect(appLaunchVideoRequestSchema.parse({}).tone).toBe('default');
    expect(appLaunchVideoRequestSchema.safeParse({ tone: 'unknown' }).success).toBe(false);
    expect(() => renderLaunchVideoTonePrompt('unknown')).toThrow(expect.objectContaining({ status: 400 }));
  });
});
