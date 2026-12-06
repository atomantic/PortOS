import { describe, it, expect, vi, beforeEach } from 'vitest';

const alignProjectLyrics = vi.fn();
vi.mock('../lyrics/lyricAlign.js', () => ({ alignProjectLyrics: (...args) => alignProjectLyrics(...args) }));

const { deps } = await import('./autonomousRunStore.js');

describe('autonomous run lyric alignment dependency', () => {
  beforeEach(() => { alignProjectLyrics.mockReset(); });

  it('separates the vocal first and passes cancellation through', async () => {
    alignProjectLyrics.mockResolvedValue({});
    const isCancelled = () => false;
    await deps.alignLyrics('p1', { isCancelled });
    expect(alignProjectLyrics).toHaveBeenCalledOnce();
    expect(alignProjectLyrics).toHaveBeenCalledWith('p1', { separateVocals: true, isCancelled });
  });

  it('falls back once to full-mix alignment only on an unsupported platform', async () => {
    alignProjectLyrics
      .mockRejectedValueOnce(Object.assign(new Error('no ctc'), { code: 'LYRIC_ALIGN_CTC_UNSUPPORTED_PLATFORM' }))
      .mockResolvedValueOnce({});
    await deps.alignLyrics('p1');
    expect(alignProjectLyrics).toHaveBeenCalledTimes(2);
    expect(alignProjectLyrics.mock.calls[1][1]).not.toHaveProperty('separateVocals');
  });

  it('does not fall back on any other error', async () => {
    alignProjectLyrics.mockRejectedValue(Object.assign(new Error('boom'), { code: 'OTHER' }));
    await expect(deps.alignLyrics('p1')).rejects.toThrow('boom');
    expect(alignProjectLyrics).toHaveBeenCalledOnce();
  });
});
