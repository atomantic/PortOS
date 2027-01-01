import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PINNED_DB_IMAGE } from '../../../scripts/lib/dbImage.js';
import { prepareRehearsalDb } from './rehearsalDb.js';

// A stand-in for the docker CLI: it records its arguments and then behaves as
// FAKE_DOCKER_MODE says. Only `pull` reaches it; `image inspect` is a capture mock.
const FAKE_DOCKER = `
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_DOCKER_LOG, JSON.stringify(args) + '\\n');
const mode = process.env.FAKE_DOCKER_MODE;
if (mode === 'hang') setInterval(() => {}, 1000);
else if (mode === 'fail') { process.stderr.write('proxy http://user:example-secret@proxy.invalid:3128\\n'); process.exit(1); }
else process.exit(0);
`;

const NO_SUCH_IMAGE = { success: false, stdout: '', stderr: 'Error: No such image: example' };
const LINUX = { success: true, stdout: 'linux\n', stderr: '' };

let dir;
let log;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'rehearsal-db-test-'));
  log = join(dir, 'docker-calls.log');
  await writeFile(join(dir, 'fake-docker.mjs'), FAKE_DOCKER);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

/** A fake engine whose `image inspect` answers come from `inspections`, in order. */
function engineWith({ mode = 'ok', inspections = [] }) {
  const queue = [...inspections];
  const cli = {
    bin: process.execPath,
    globalArgs: [join(dir, 'fake-docker.mjs')],
    env: { ...process.env, FAKE_DOCKER_LOG: log, FAKE_DOCKER_MODE: mode },
    capture: vi.fn(async () => queue.shift() ?? NO_SUCH_IMAGE),
  };
  return { ready: true, cli };
}

const pulls = async () => (await readFile(log, 'utf8').catch(() => ''))
  .split('\n').filter(Boolean).map(line => JSON.parse(line));

describe('prepareRehearsalDb image handling', () => {
  it('uses a present Linux image without pulling', async () => {
    const engine = engineWith({ inspections: [LINUX] });
    const onPull = vi.fn();
    const result = await prepareRehearsalDb(dir, { engine, onPull });

    expect(result).toEqual({ cli: engine.cli, owner: expect.any(String) });
    expect(onPull).not.toHaveBeenCalled();
    expect(await pulls()).toEqual([]);
  });

  it('downloads the pinned image when it is missing, then continues from it', async () => {
    const engine = engineWith({ inspections: [NO_SUCH_IMAGE, LINUX] });
    const onPull = vi.fn();
    const result = await prepareRehearsalDb(dir, { engine, onPull });

    expect(result).toEqual({ cli: engine.cli, owner: expect.any(String) });
    expect(onPull).toHaveBeenCalledOnce();
    expect(await pulls()).toEqual([['pull', PINNED_DB_IMAGE]]);
  });

  it('reports a failed download with a fixed code and one log line that omits Docker output', async () => {
    const engine = engineWith({ mode: 'fail', inspections: [NO_SUCH_IMAGE] });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await prepareRehearsalDb(dir, { engine, onPull: vi.fn() });

    expect(result).toEqual({ error: 'docker_image_download_failed' });
    expect(await pulls()).toEqual([['pull', PINNED_DB_IMAGE]]);
    expect(errors).toHaveBeenCalledOnce();
    expect(errors.mock.calls[0][0]).toMatch(/exit 1/);
    expect(errors.mock.calls[0][0]).not.toContain('example-secret');
  });

  it('reports a download that succeeds but still leaves no usable image as a failed download', async () => {
    const engine = engineWith({ inspections: [NO_SUCH_IMAGE, NO_SUCH_IMAGE] });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await prepareRehearsalDb(dir, { engine, onPull: vi.fn() })).toEqual({ error: 'docker_image_download_failed' });
  });

  it('stops the download and rejects with the abort reason when the rehearsal is canceled', async () => {
    const engine = engineWith({ mode: 'hang', inspections: [NO_SUCH_IMAGE] });
    const controller = new AbortController();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const rehearsal = prepareRehearsalDb(dir, { engine, signal: controller.signal, onPull: vi.fn() });

    // The fake docker logs its arguments as soon as the download process starts, so
    // the cancel waits for that, whatever the machine's process start-up time.
    await vi.waitFor(async () => expect(await pulls()).toEqual([['pull', PINNED_DB_IMAGE]]), { timeout: 10_000 });
    const canceledAt = Date.now();
    controller.abort();

    await expect(rehearsal).rejects.toMatchObject({ name: 'AbortError' });
    expect(Date.now() - canceledAt).toBeLessThan(10_000);
    expect(errors).not.toHaveBeenCalled();
  });

  it('treats a download that exceeds its time limit as a failed download, not a cancel', async () => {
    const engine = engineWith({ mode: 'hang', inspections: [NO_SUCH_IMAGE] });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await prepareRehearsalDb(dir, { engine, onPull: vi.fn(), pullTimeoutMs: 100 });

    expect(result).toEqual({ error: 'docker_image_download_failed' });
    expect(errors).toHaveBeenCalledOnce();
  });

  it('refuses a present image with the wrong OS without pulling', async () => {
    const engine = engineWith({ inspections: [{ success: true, stdout: 'windows\n', stderr: '' }] });
    const onPull = vi.fn();

    expect(await prepareRehearsalDb(dir, { engine, onPull })).toEqual({ error: 'docker_image_wrong_os' });
    expect(onPull).not.toHaveBeenCalled();
    expect(await pulls()).toEqual([]);
  });

  it('does not pull when the image inspect fails for a reason other than a missing image', async () => {
    const engine = engineWith({ inspections: [{ success: false, stdout: '', stderr: 'permission denied while trying to connect' }] });
    const onPull = vi.fn();

    expect(await prepareRehearsalDb(dir, { engine, onPull })).toEqual({ error: 'docker_unavailable' });
    expect(onPull).not.toHaveBeenCalled();
    expect(await pulls()).toEqual([]);
  });
});
