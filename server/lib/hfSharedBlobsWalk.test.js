import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

const calls = vi.hoisted(() => ({ realpath: [], stat: [] }));
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  const spy = (name) => (path, ...rest) => { calls[name].push(String(path)); return actual[name](path, ...rest); };
  const wrapped = { ...actual, realpath: spy('realpath'), stat: spy('stat') };
  return { ...wrapped, default: wrapped };
});

const { listHfModelStorage } = await import('../services/mediaModelStorage.js');

let hub;
let previous;
const snapshot = () => join(hub, 'models--org--a', 'snapshots', 'a'.repeat(40));
beforeEach(() => {
  hub = realpathSync(mkdtempSync(join(tmpdir(), 'hf-walk-')));
  mkdirSync(snapshot(), { recursive: true });
  previous = process.env.HF_HUB_CACHE;
  process.env.HF_HUB_CACHE = hub;
  calls.realpath.length = 0;
  calls.stat.length = 0;
});
afterEach(() => {
  if (previous === undefined) delete process.env.HF_HUB_CACHE; else process.env.HF_HUB_CACHE = previous;
  rmSync(hub, { recursive: true, force: true });
});

const addSharedLink = () => {
  const dir = join(hub, 'blobs', '11');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '11aa'), Buffer.alloc(100, 1));
  symlinkSync(join(dir, '11aa'), join(snapshot(), 'w.safetensors'));
};

describe('shared blob symlink walk', () => {
  it('resolves no model symlinks when there is no shared store', async () => {
    writeFileSync(join(hub, 'real'), 'x');
    symlinkSync(join(hub, 'real'), join(snapshot(), 'w.safetensors'));

    const report = await listHfModelStorage();

    expect(report.models[0].sharedBytes).toBe(0);
    expect(calls.realpath.filter((path) => path.startsWith(join(hub, 'models--')))).toEqual([]);
  });

  it('takes linked blob sizes from the store scan without stat-ing them again', async () => {
    addSharedLink();

    const report = await listHfModelStorage();

    expect(report.models[0].sharedBytes).toBe(100);
    expect(report.sharedStore).toEqual({ bytes: 100, unreferencedBytes: 0 });
    expect(calls.stat.filter((path) => path.endsWith(`${sep}11aa`))).toHaveLength(1);
  });

  // Search permission without read: links still resolve, but the store cannot be listed.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('still counts linked bytes when the store cannot be listed', async () => {
    addSharedLink();
    chmodSync(join(hub, 'blobs'), 0o111);

    const report = await listHfModelStorage().finally(() => chmodSync(join(hub, 'blobs'), 0o755));

    expect(report.models[0].sharedBytes).toBe(100);
  });
});
