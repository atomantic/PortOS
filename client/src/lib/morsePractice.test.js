// @vitest-environment node

import { describe, expect, it } from 'vitest';
import { KOCH_ORDER } from '../components/meatspace/post/morse/morseData.js';
import {
  canAdvanceMorseLevel,
  getMorseMaterialAvailability,
  getMorseMaterialFallbackNotice,
  selectMorsePrompt,
} from './morsePractice.js';

const pool = ['K', 'M', 'U', 'R', 'E', 'S', 'N', 'A', 'T'];

describe('selectMorsePrompt', () => {
  it('is deterministic for a seed, pool, and progress snapshot', () => {
    const input = { seed: 'round-1', pool, materialMode: 'groups', groupLength: 5, progress: { charAccuracy: [{ char: 'M', attempts: 8, accuracy: 25 }], confusionPairs: [{ sent: 'M', guessed: 'R', count: 4 }] } };
    const first = selectMorsePrompt(input);
    expect(first.text).toBe('UMENM');
    expect(first.materialMode).toBe('groups');
    expect(first.requestedMaterialMode).toBe('groups');
    expect(first.fallbackUsed).toBe(false);
    expect(first.fallbackReason).toBeNull();
    expect(selectMorsePrompt(input)).toEqual(first);
  });

  it('targets weak/confused characters while preserving a non-zero exploration floor', () => {
    const progress = { charAccuracy: [{ char: 'M', attempts: 10, accuracy: 0 }], confusionPairs: [{ sent: 'M', guessed: 'R', count: 10 }] };
    const prompts = Array.from({ length: 100 }, (_, index) => selectMorsePrompt({ seed: index, pool, progress, groupLength: 1 }).text);
    expect(prompts.filter((char) => char === 'M').length).toBeGreaterThan(prompts.filter((char) => char === 'K').length);
    expect(prompts).toContain('K');
  });

  it('falls back to balanced groups with explicit fallback metadata when a transfer corpus exceeds the Koch pool', () => {
    const prompt = selectMorsePrompt({ seed: 'fresh', pool: ['K', 'M'], materialMode: 'qso', progress: { charAccuracy: [{ char: 'M', attempts: 1, accuracy: 0 }] } });
    expect(prompt.materialMode).toBe('groups');
    expect(prompt.requestedMaterialMode).toBe('qso');
    expect(prompt.fallbackUsed).toBe(true);
    expect(prompt.fallbackReason).toContain('QSO phrases');
    expect([...prompt.text].every((char) => ['K', 'M'].includes(char))).toBe(true);
  });

  it('returns fallback metadata for words at Koch level 4', () => {
    const prompt = selectMorsePrompt({ seed: 'lvl-4', pool: KOCH_ORDER.slice(0, 4), materialMode: 'words' });
    expect(prompt.materialMode).toBe('groups');
    expect(prompt.requestedMaterialMode).toBe('words');
    expect(prompt.fallbackUsed).toBe(true);
    expect(prompt.fallbackReason).toContain('words');
  });

  it('does not overreact to an early miss and cools recent targets', () => {
    const sparse = { charAccuracy: [{ char: 'M', attempts: 1, accuracy: 0 }], confusionPairs: [] };
    const base = selectMorsePrompt({ seed: 'guard', pool, progress: sparse, groupLength: 1 });
    const cooled = selectMorsePrompt({ seed: 'guard', pool, progress: { charAccuracy: [{ char: 'M', attempts: 10, accuracy: 0 }], confusionPairs: [] }, recentChars: ['M'], groupLength: 1 });
    expect(base.reason).toContain('Balanced coverage');
    expect(cooled.text).not.toBe('M');
  });

  it.each(['words', 'callsigns', 'qso'])('uses bounded %s material within the Koch pool without fallback', (materialMode) => {
    const transferPool = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.,?/= '.trim().split('');
    const prompt = selectMorsePrompt({ seed: materialMode, pool: transferPool, materialMode });
    expect(prompt.materialMode).toBe(materialMode);
    expect(prompt.requestedMaterialMode).toBe(materialMode);
    expect(prompt.fallbackUsed).toBe(false);
    expect(prompt.fallbackReason).toBeNull();
    expect([...prompt.text].every((char) => char === ' ' || transferPool.includes(char))).toBe(true);
  });
});

describe('getMorseMaterialAvailability', () => {
  it('computes exact unlock levels and zero unlocked transfer items at Koch level 4', () => {
    const availability = getMorseMaterialAvailability({ kochOrder: KOCH_ORDER, kochLevel: 4 });
    expect(availability.groups).toMatchObject({ unlocked: true, availableCount: 4, unlockLevel: 1 });
    expect(availability.words).toMatchObject({ unlocked: false, availableCount: 0, unlockLevel: 8 });
    expect(availability.qso).toMatchObject({ unlocked: false, availableCount: 0, unlockLevel: 13 });
    expect(availability.callsigns).toMatchObject({ unlocked: false, availableCount: 0, unlockLevel: 24 });
  });

  it('unlocks words at level 8, qso at level 13, and callsigns at level 24', () => {
    const at8 = getMorseMaterialAvailability({ kochOrder: KOCH_ORDER, kochLevel: 8 });
    expect(at8.words).toMatchObject({ unlocked: true, availableCount: 2, unlockLevel: 8 });
    expect(at8.qso.unlocked).toBe(false);
    expect(at8.callsigns.unlocked).toBe(false);

    const at13 = getMorseMaterialAvailability({ kochOrder: KOCH_ORDER, kochLevel: 13 });
    expect(at13.qso).toMatchObject({ unlocked: true, availableCount: 1, unlockLevel: 13 });
    expect(at13.callsigns.unlocked).toBe(false);

    const at24 = getMorseMaterialAvailability({ kochOrder: KOCH_ORDER, kochLevel: 24 });
    expect(at24.callsigns).toMatchObject({ unlocked: true, availableCount: 1, unlockLevel: 24 });
  });

  it('returns a plain-text fallback notice only for locked transfer modes', () => {
    const availability = getMorseMaterialAvailability({ kochOrder: KOCH_ORDER, kochLevel: 4 });
    expect(getMorseMaterialFallbackNotice({ materialMode: 'groups', availability })).toBeNull();
    expect(getMorseMaterialFallbackNotice({ materialMode: 'words', availability })).toContain('Koch level 8');
    expect(getMorseMaterialFallbackNotice({ materialMode: 'qso', availability })).toContain('QSO phrases');
    expect(getMorseMaterialFallbackNotice({ materialMode: 'qso', availability })).toContain('Koch level 13');
    const at8 = getMorseMaterialAvailability({ kochOrder: KOCH_ORDER, kochLevel: 8 });
    expect(getMorseMaterialFallbackNotice({ materialMode: 'words', availability: at8 })).toBeNull();
  });
});

describe('canAdvanceMorseLevel', () => {
  it('requires enough samples, high accuracy, and a real effective speed', () => {
    expect(canAdvanceMorseLevel({ items: Array.from({ length: 9 }, () => ({ sent: 'K' })), accuracy: 100, effectiveWpm: 18 })).toBe(false);
    expect(canAdvanceMorseLevel({ items: Array.from({ length: 10 }, () => ({ sent: 'K' })), accuracy: 100, effectiveWpm: 5 })).toBe(false);
    expect(canAdvanceMorseLevel({ items: Array.from({ length: 10 }, () => ({ sent: 'K' })), accuracy: 90, effectiveWpm: 18 })).toBe(true);
  });
});
