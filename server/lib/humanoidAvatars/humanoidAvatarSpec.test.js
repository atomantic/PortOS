import { describe, expect, it } from 'vitest';
import {
  AVATAR_PRESETS,
  DEFAULT_AVATAR_SPEC,
  mergeAvatarSpec,
  normalizeAvatarSpec,
  parseAvatarInstructions,
} from './humanoidAvatarSpec.js';

describe('humanoidAvatarSpec', () => {
  it('normalizes and clamps out-of-range fields and hex colors', () => {
    const spec = normalizeAvatarSpec({
      name: '  Elena  ',
      style: 'invalid-style',
      body: { heightCm: 999, build: -3, age: 12 },
      face: { eyeColor: '#ABC' },
      hair: { style: 'bob', color: 'not-a-color' },
    });
    expect(spec.name).toBe('Elena');
    expect(spec.style).toBe('realistic');
    expect(spec.body.heightCm).toBe(215);
    expect(spec.body.build).toBe(0);
    expect(spec.body.age).toBe(18);
    expect(spec.face.eyeColor).toBe('#aabbcc');
    expect(spec.hair.style).toBe('bob');
    expect(spec.hair.color).toBe(DEFAULT_AVATAR_SPEC.hair.color);
  });

  it('parses natural-language avatar customization instructions', () => {
    const res = parseAvatarInstructions(
      'make a tall woman in her 40s with short silver hair, green eyes, a leather jacket, stylized look',
    );
    expect(res.patch.style).toBe('stylized');
    expect(res.patch.body.presentation).toBe('feminine');
    expect(res.patch.body.heightCm).toBe(183);
    expect(res.patch.body.age).toBe(44);
    expect(res.patch.hair.style).toBe('short');
    expect(res.patch.hair.color).toBe('#cfd4dc');
    expect(res.patch.face.eyeColor).toBe('#2d6e47');
    expect(res.patch.outfit.top).toBe('leather_jacket');
    expect(res.matchedTerms.length).toBeGreaterThanOrEqual(7);

    const merged = mergeAvatarSpec(DEFAULT_AVATAR_SPEC, res.patch);
    expect(merged.style).toBe('stylized');
    expect(merged.outfit.top).toBe('leather_jacket');
  });

  it('ships valid normalized presets', () => {
    expect(AVATAR_PRESETS.length).toBeGreaterThanOrEqual(4);
    for (const preset of AVATAR_PRESETS) {
      expect(preset.id).toBeTruthy();
      expect(preset.spec.version).toBe(1);
    }
  });
});
