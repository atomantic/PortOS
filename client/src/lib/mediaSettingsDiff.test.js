import { describe, expect, it } from 'vitest';
import { buildSettingsDiff, comparablePair } from './mediaSettingsDiff.js';

const image = (extra) => ({ kind: 'image', prompt: 'a red fox', modelId: 'flux', seed: 1, steps: 20, width: 512, height: 512, raw: {}, ...extra });

describe('buildSettingsDiff', () => {
  it('flags only the settings that differ and drops rows both sides lack', () => {
    const rows = buildSettingsDiff(image(), image({ seed: 2, prompt: 'a blue fox' }));
    expect(rows.filter((row) => row.differs).map((row) => row.label)).toEqual(['Prompt', 'Seed']);
    expect(rows.map((row) => row.label)).toEqual(['Prompt', 'Model', 'Seed', 'Steps', 'Size']);
  });

  it('keeps a falsy seed of 0 and shows a missing side as a dash', () => {
    const rows = buildSettingsDiff(image({ seed: 0 }), image({ seed: undefined }));
    expect(rows.find((row) => row.label === 'Seed')).toMatchObject({ left: '0', right: '—', differs: true });
  });

  it('compares reference images and the source shot', () => {
    const a = image({ raw: { referenceImageNames: ['a.png'], sourceShotId: 'shot-1' } });
    const b = image({ raw: { referenceImageNames: ['b.png'], sourceShotId: 'shot-1' } });
    const rows = buildSettingsDiff(a, b);
    expect(rows.find((row) => row.label === 'Reference images').differs).toBe(true);
    expect(rows.find((row) => row.label === 'Source shot').differs).toBe(false);
  });
});

describe('comparablePair', () => {
  const img = { kind: 'image' };
  const vid = { kind: 'video' };
  it('accepts exactly two of one kind', () => {
    expect(comparablePair([img, img])).toBeTruthy();
    expect(comparablePair([img])).toBeNull();
    expect(comparablePair([img, img, img])).toBeNull();
    expect(comparablePair([img, vid])).toBeNull();
  });
});
