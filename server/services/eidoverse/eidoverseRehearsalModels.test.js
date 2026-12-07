import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { MAX_MODEL_BYTES, MAX_MODELS, verifyRehearsalModels } from './eidoverseRehearsalModels.js';

function glb(extra = {}, binBytes = 0) {
  const json = Buffer.from(JSON.stringify({ asset: { version: '2.0' }, ...extra }));
  const length = Math.ceil(json.length / 4) * 4;
  const binChunk = binBytes ? 8 + binBytes : 0;
  const bytes = Buffer.alloc(20 + length + binChunk, 32);
  bytes.write('glTF');
  bytes.writeUInt32LE(2, 4);
  bytes.writeUInt32LE(bytes.length, 8);
  bytes.writeUInt32LE(length, 12);
  bytes.write('JSON', 16);
  json.copy(bytes, 20);
  if (binChunk) {
    bytes.writeUInt32LE(binBytes, 20 + length);
    bytes.writeUInt32LE(0x004e4942, 24 + length);
  }
  return bytes;
}

describe.skipIf(process.platform === 'win32')('original Eidoverse model snapshots', () => {
  const bytes = glb();
  const store = `store/${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}.glb`;
  const named = 'eidoverse/assets/models/example.glb';
  const absent = 'eidoverse/assets/models/absent.glb';
  const reported = (hashed, unhashed) => ({ status: 'rehearsed', models: { hashed, unhashed } });
  let root, app, env, opt, library, rerun;
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'model-rehearsal-test-')));
    const repoPath = join(root, 'app');
    opt = join(repoPath, 'assets', 'opt');
    library = join(root, 'video');
    app = { repoPath, companionRepoPaths: [library], startCommands: ['bun --env-file=.env.portos server/server.ts'] };
    env = { OPT_DIR: join(root, 'scratch-opt'), EIDOVERSE_DIR: join(root, 'scratch-library') };
    for (const path of [dirname(join(opt, store)), dirname(join(library, named)), ...Object.values(env)]) await mkdir(path, { recursive: true });
    await writeFile(join(repoPath, '.env.portos'), `EIDOVERSE_DIR="${library}"\n`);
    await writeFile(join(library, named), bytes);
    await writeFile(join(opt, store), bytes);
    rerun = vi.fn(async () => reported(2, [absent]));
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it('checks original store and library bytes, the second report, and only the referenced model files', async () => {
    await writeFile(join(opt, 'eido-index.json'), 'stale private index');
    await writeFile(join(library, 'private.json'), 'private account fixture');
    rerun.mockImplementationOnce(async () => {
      expect(await readFile(join(env.OPT_DIR, store))).toEqual(bytes);
      expect(await readFile(join(env.EIDOVERSE_DIR, named))).toEqual(bytes);
      expect(await readdir(env.OPT_DIR)).toEqual(['store']);
      expect(await readdir(env.EIDOVERSE_DIR)).toEqual(['eidoverse']);
      return reported(2, [absent]);
    });
    expect(await verifyRehearsalModels(app, env, reported(0, [store, absent, named]), rerun))
      .toMatchObject({ originalModels: { requested: 3, verified: 2 } });
    expect(await readFile(join(opt, 'eido-index.json'), 'utf8')).toBe('stale private index');
  });

  it('admits real-world library models larger than the former 32 MiB rehearsal cap', async () => {
    // Shipped companion-library props reach ~90 MiB; a 40 MiB embedded mesh must rehearse.
    await writeFile(join(library, named), glb({ buffers: [{ byteLength: 40 * 1024 * 1024 }] }, 40 * 1024 * 1024));
    rerun.mockImplementationOnce(async () => reported(1, []));
    expect(await verifyRehearsalModels(app, env, reported(0, [named]), rerun))
      .toMatchObject({ originalModels: { requested: 1, verified: 1 } });
  });

  it('names the refused model and why, so the update error is actionable', async () => {
    await truncate(join(library, named), MAX_MODEL_BYTES + 1);
    const result = await verifyRehearsalModels(app, env, reported(0, [named]), rerun);
    expect(result).toMatchObject({ status: 'unavailable', reason: 'asset-input' });
    expect(result.detail).toContain(named);
    expect(result.detail).toContain('per-model');
  });

  it.each(['../outside.glb', 'eidoverse/assets/models/../../outside.glb', '/outside.glb', 'store/anything.env',
    'eidoverse/assets/models/%2e%2e/outside.glb', 'eidoverse/assets/models/.private.glb'])('rejects inadmissible model identifier %s', async path => {
    expect(await verifyRehearsalModels(app, env, reported(0, [path]), rerun)).toMatchObject({ status: 'unavailable', reason: 'asset-input' });
    expect(rerun).not.toHaveBeenCalled();
  });

  it.each(['linked parent', 'linked file', 'external URI', 'invalid bytes', 'oversize model', 'wrong store digest', 'too many models'])('refuses %s before the second importer run', async scenario => {
    let requested = [named];
    if (scenario === 'linked parent') {
      await symlink(dirname(join(library, named)), join(dirname(join(library, named)), 'link'));
      requested = [named.replace('example.glb', 'link/example.glb')];
    } else if (scenario === 'linked file') {
      await symlink(join(library, named), join(library, absent));
      requested = [absent];
    } else if (scenario === 'oversize model') {
      await truncate(join(library, named), MAX_MODEL_BYTES + 1);
    } else if (scenario === 'wrong store digest') {
      await writeFile(join(opt, store), glb({ scene: 0 }));
      requested = [store];
    } else if (scenario === 'too many models') {
      requested = Array.from({ length: MAX_MODELS + 1 }, (_, i) => named.replace('example', String(i)));
    } else {
      await writeFile(join(library, named), scenario === 'external URI' ? glb({ images: [{ uri: 'external.png' }] }) : Buffer.from('plain input'));
    }
    const result = await verifyRehearsalModels(app, env, reported(0, requested), rerun);
    expect(result).toMatchObject({ reason: 'asset-input' });
    expect(result.detail).toEqual(expect.any(String));
    expect(rerun).not.toHaveBeenCalled();
  });

  it.each(['input', 'copy', 'missing file', 'config', 'inventory'])('discards results when %s changes between passes', async scenario => {
    rerun.mockImplementationOnce(async () => {
      if (scenario === 'config') await writeFile(join(app.repoPath, '.env.portos'), 'EIDOVERSE_DIR=elsewhere');
      if (scenario === 'input') await writeFile(join(library, named), glb({ scene: 0 }));
      if (scenario === 'copy') await writeFile(join(env.EIDOVERSE_DIR, named), glb({ scene: 0 }));
      if (scenario === 'missing file') await writeFile(join(library, absent), bytes);
      return reported(scenario === 'inventory' ? 2 : 1, [absent]);
    });
    expect(await verifyRehearsalModels(app, env, reported(0, [named, absent]), rerun)).toMatchObject({
      status: 'unavailable', reason: scenario === 'inventory' ? 'asset-report' : 'asset-changed',
    });
  });

  it('refuses conflicting configured and inherited model roots', async () => {
    vi.stubEnv('EIDOVERSE_DIR', root);
    expect(await verifyRehearsalModels(app, env, reported(0, [named]), rerun)).toMatchObject({ reason: 'asset-roots' });
    expect(rerun).not.toHaveBeenCalled();
  });
});
