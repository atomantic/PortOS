import { afterEach, describe, expect, it, vi } from 'vitest';
import { reconcileInputImageRoute } from './inputImageRoute.js';

const env = { NODE_ENV: process.env.NODE_ENV, VITEST: process.env.VITEST };
const inProduction = () => {
  process.env.NODE_ENV = 'production';
  delete process.env.VITEST;
};
afterEach(() => {
  process.env.NODE_ENV = env.NODE_ENV;
  process.env.VITEST = env.VITEST;
  vi.restoreAllMocks();
});

const textRoute = { mode: 'external', needsInputImages: false, pinned: false };
const check = (overrides = {}) => ({
  caller: 'example surface', route: textRoute, carriesInputImages: true, reresolve: vi.fn(async () => ({ mode: 'codex' })), ...overrides,
});

describe('reconcileInputImageRoute (#23018)', () => {
  it('leaves a route alone when the request carries no input images, the route knew it would, or it was pinned', async () => {
    for (const overrides of [
      { carriesInputImages: false },
      { route: { ...textRoute, needsInputImages: true } },
      { route: { ...textRoute, pinned: true } },
    ]) {
      const input = check(overrides);
      expect(await reconcileInputImageRoute(input)).toBeNull();
      expect(input.reresolve).not.toHaveBeenCalled();
    }
  });

  it('fails loudly under a test runner when an unpinned text-only route meets input images', async () => {
    await expect(reconcileInputImageRoute(check())).rejects.toThrow(/example surface: the image backend was resolved for a text-only request/);
  });

  it('re-resolves once, outside tests, when the chosen backend takes no input images, and logs both modes', async () => {
    inProduction();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const input = check();
    expect(await reconcileInputImageRoute(input)).toEqual({ mode: 'codex' });
    expect(input.reresolve).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledExactlyOnceWith('🖼️ example surface: the request gained input images after routing; external → codex');
  });

  it('keeps a backend that already takes input images', async () => {
    inProduction();
    const input = check({ route: { ...textRoute, mode: 'codex' } });
    expect(await reconcileInputImageRoute(input)).toBeNull();
    expect(input.reresolve).not.toHaveBeenCalled();
  });
});
