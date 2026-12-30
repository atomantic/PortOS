import { describe, it, expect, vi, afterEach } from 'vitest';

const { existsSync, listDirectoryByExtension, readImageSidecar } = vi.hoisted(() => ({
  existsSync: vi.fn(),
  listDirectoryByExtension: vi.fn(),
  readImageSidecar: vi.fn(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, existsSync };
});

vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, listDirectoryByExtension };
});

vi.mock('./sidecarStore.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, readImageSidecar };
});

import { listGallery } from './localGallery.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('localGallery listGallery', () => {
  it('sorts items newest-first, places malformed timestamps last without NaN instability, and parses each date at most once', async () => {
    existsSync.mockReturnValue(true);
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const entries = [
      { f: 'bad-1.png', createdAt: 'not-a-date', size: 10 },
      { f: 'mid.png', createdAt: new Date(base + 120_000).toISOString(), size: 20 },
      { f: 'bad-2.png', createdAt: 'also-invalid', size: 30 },
      { f: 'newest.png', createdAt: new Date(base + 240_000).toISOString(), size: 40 },
      { f: 'oldest.png', createdAt: new Date(base + 60_000).toISOString(), size: 50 },
    ];
    readImageSidecar.mockImplementation(async (filename) => {
      const entry = entries.find((e) => e.f === filename);
      return { metadata: { createdAt: entry.createdAt } };
    });
    listDirectoryByExtension.mockImplementation(async (_dir, { mapEntry }) =>
      Promise.all(entries.map((entry) => mapEntry(entry.f, `/tmp/${entry.f}`, {
        size: entry.size,
        birthtime: new Date(base),
      }))));

    const parseSpy = vi.spyOn(Date, 'parse');
    const result = await listGallery();

    expect(result.map((item) => item.filename)).toEqual([
      'newest.png', 'mid.png', 'oldest.png', 'bad-1.png', 'bad-2.png',
    ]);
    expect(parseSpy.mock.calls.length).toBeLessThanOrEqual(entries.length);
  });

  it('invokes Date.parse at most N times for N gallery images', async () => {
    existsSync.mockReturnValue(true);
    const N = 200;
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const entries = Array.from({ length: N }, (_, i) => ({
      f: `img-${String(i).padStart(3, '0')}.png`,
      createdAt: new Date(base + ((i * 53) % N) * 60_000).toISOString(),
      size: 100 + i,
    }));
    readImageSidecar.mockImplementation(async (filename) => {
      const entry = entries.find((e) => e.f === filename);
      return { metadata: { createdAt: entry.createdAt } };
    });
    listDirectoryByExtension.mockImplementation(async (_dir, { mapEntry }) =>
      Promise.all(entries.map((entry) => mapEntry(entry.f, `/tmp/${entry.f}`, {
        size: entry.size,
        birthtime: new Date(base),
      }))));

    const parseSpy = vi.spyOn(Date, 'parse');
    const result = await listGallery();

    expect(result).toHaveLength(N);
    for (let i = 1; i < result.length; i++) {
      expect(Date.parse(result[i - 1].createdAt)).toBeGreaterThanOrEqual(Date.parse(result[i].createdAt));
    }
    // Subtract the 2*(N-1) Date.parse calls from the assertion loop above by capturing before it:
    expect(parseSpy.mock.calls.length - 2 * (N - 1)).toBeLessThanOrEqual(N);
  });
});
