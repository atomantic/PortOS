import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveCodeRootForModule } from '../lib/dataRoot.js';
import { listSoftwareMaintenanceHistory, recordSoftwareMaintenance, __testing } from './softwareHistory.js';

// Each case owns a fresh data root, so the suite never touches the checkout's
// own data/cache/software-maintenance-history.json (#22976).
const io = vi.hoisted(() => ({ root: '' }));
vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, PATHS: { ...actual.PATHS, get data() { return io.root; } } };
});

let tempRoot;

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'software-history-'));
  io.root = tempRoot;
});

// Removes the root this file created, never `io.root`: one case points that at the checkout.
afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

describe('software maintenance history', () => {
  it('resolves its file inside the per-test data root', () => {
    expect(relative(io.root, __testing.filePath())).toBe(join('cache', 'software-maintenance-history.json'));
  });

  it("never saves a suite's fixture into the checkout's own data root", async () => {
    io.root = join(resolveCodeRootForModule(import.meta.url), 'data');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await expect(recordSoftwareMaintenance({ component: 'yt-dlp', kind: 'guard-probe' })).resolves.toBeNull();
      expect(log).toHaveBeenCalledWith(expect.stringContaining('software history refused'));
    } finally {
      log.mockRestore();
    }
  });

  it('keeps the newest 20 runs and drops a home directory from the error', async () => {
    for (let index = 0; index < __testing.MAX_RUNS + 1; index += 1) {
      await recordSoftwareMaintenance({
        area: 'software', component: 'yt-dlp', kind: 'ytdlp-update', before: '1', after: String(index),
        error: index === __testing.MAX_RUNS ? 'failed at /Users/someone/Library/tool' : null,
      });
    }
    const { runs } = await listSoftwareMaintenanceHistory();
    expect(runs).toHaveLength(20);
    expect(runs[0].after).toBe(String(__testing.MAX_RUNS));
    expect(runs.some((run) => run.error?.includes('/Users/'))).toBe(false);
    expect(runs.find((run) => run.error)?.error).toContain('/<home>/');
  });

  it('saves an outcome sentence longer than a label whole', async () => {
    const message = `updated, then failed: ${'x'.repeat(300)}`;
    await recordSoftwareMaintenance({ component: 'Codex CLI', note: message, error: message });
    const { runs: [run] } = await listSoftwareMaintenanceHistory();
    expect(run).toMatchObject({ note: message, error: message });
  });

  it('treats a corrupt file as no history', async () => {
    await mkdir(dirname(__testing.filePath()));
    await writeFile(__testing.filePath(), '{"nope":true}');
    await expect(listSoftwareMaintenanceHistory()).resolves.toEqual({ runs: [] });
  });

  it('does not recreate a removed data root', async () => {
    await rm(io.root, { recursive: true, force: true });
    await expect(recordSoftwareMaintenance({ component: 'yt-dlp' })).resolves.toBeNull();
    await expect(listSoftwareMaintenanceHistory()).resolves.toEqual({ runs: [] });
  });
});
