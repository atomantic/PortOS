import { beforeEach, describe, expect, it, vi } from 'vitest';

const opened = [];
const script = [];
vi.mock('../htmlComposition/browser.js', () => ({
  openComposition: vi.fn(async () => {
    const page = {
      closed: false, verified: false,
      check: () => {},
      evaluate: async (expression) => (expression.includes('portosComposition;')
        ? { durationSec: 1, fps: 10, width: 4, height: 4 } : null),
      send: async (method) => {
        if (method === 'Page.captureScreenshot') {
          const next = script.shift();
          if (next === 'stall') throw new Error('Browser command timed out: Page.captureScreenshot (phase=ready, pending=1)');
          return { data: Buffer.from('png').toString('base64') };
        }
        return {};
      },
      close: async (options) => { page.closed = true; page.verified = Boolean(options?.verify); },
    };
    opened.push(page);
    return page;
  }),
}));

const { sampleFilm } = await import('./stageRender.js');

describe('sampleFilm browser stall recovery (#23902)', () => {
  beforeEach(() => { opened.length = 0; script.length = 0; vi.spyOn(console, 'log').mockImplementation(() => {}); });

  it('retries once on a fresh browser when one screenshot stalls', async () => {
    script.push('stall');
    const result = await sampleFilm('/dir', { times: [0], captureTimes: [0] });
    expect(result.samples).toHaveLength(1);
    expect(result.frames).toHaveLength(1);
    expect(opened).toHaveLength(2);
    expect(opened[0].closed).toBe(true);
    expect(opened[1].verified).toBe(true);
  });

  it('fails with the same timeout error when the retry stalls too', async () => {
    script.push('stall', 'stall');
    await expect(sampleFilm('/dir', { times: [0] })).rejects.toThrow(/^Browser command timed out: Page\.captureScreenshot/);
    expect(opened).toHaveLength(2);
    expect(opened.every(page => page.closed)).toBe(true);
  });

  it('does not retry an aborted run', async () => {
    script.push('stall');
    const controller = new AbortController();
    controller.abort();
    await expect(sampleFilm('/dir', { times: [0], signal: controller.signal })).rejects.toThrow(/timed out/);
    expect(opened).toHaveLength(1);
  });
});
