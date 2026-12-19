import { describe, expect, it } from 'vitest';
import { isInstalledOnlyVideoModel, offeredVideoDefault, offeredVideoModels } from './videoModelOffer.js';

const fastmetal = { id: 'fastmetal_5b_qad', repo: 'FastVideo/FastMetal-5B-QAD' };
const ltx23 = { id: 'ltx23_dgrauet_q8', repo: 'dgrauet/ltx-2.3-mlx-q8' };
const ltx25 = { id: 'ltx25_mlx_q8', repo: 'dgrauet/ltx-2.5-mlx-q8' };

describe('videoModelOffer', () => {
  it('treats only the shipped repo of a listed id as installed-only', () => {
    expect(isInstalledOnlyVideoModel(fastmetal)).toBe(true);
    expect(isInstalledOnlyVideoModel({ ...fastmetal, repo: 'example-org/my-fork' })).toBe(false);
    expect(isInstalledOnlyVideoModel(ltx25)).toBe(false);
    expect(isInstalledOnlyVideoModel(null)).toBe(false);
  });

  it('drops installed-only models whose weights are absent and keeps one whose probe fails', async () => {
    const present = new Set(['ltx23_dgrauet_q8']);
    const offered = await offeredVideoModels([fastmetal, ltx23, ltx25], async (model) => present.has(model.id));
    expect(offered.map((model) => model.id)).toEqual(['ltx23_dgrauet_q8', 'ltx25_mlx_q8']);
    const failing = await offeredVideoModels([fastmetal], async () => { throw new Error('unreadable cache'); });
    expect(failing).toEqual([fastmetal]);
  });

  it('replaces only a default the offer hid', () => {
    const all = [fastmetal, ltx23, ltx25];
    const offered = [ltx23, ltx25];
    expect(offeredVideoDefault('fastmetal_5b_qad', all, offered)).toBe('ltx23_dgrauet_q8');
    expect(offeredVideoDefault('fastmetal_5b_qad', all, offered, (model) => model.id === 'ltx25_mlx_q8')).toBe('ltx25_mlx_q8');
    expect(offeredVideoDefault('ltx25_mlx_q8', all, offered)).toBe('ltx25_mlx_q8');
    expect(offeredVideoDefault('not-listed', all, offered)).toBe('not-listed');
    expect(offeredVideoDefault('fastmetal_5b_qad', all, [])).toBe('fastmetal_5b_qad');
  });
});
