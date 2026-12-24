import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { completeSafetensorsCheckpoint, findComposeFile, resolveUserHome } from './composeCheckpoint.js';

let dir;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'compose-checkpoint-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('Compose inspection', () => {
  it('chooses the first regular Compose file in precedence order', async () => {
    await mkdir(join(dir, 'docker-compose.yml'));
    await writeFile(join(dir, 'compose.yaml'), '');
    expect(await findComposeFile(dir)).toBe('compose.yaml');
    await writeFile(join(dir, 'docker-compose.yaml'), '');
    expect(await findComposeFile(dir)).toBe('docker-compose.yaml');
  });

  it('uses the supplied home before the OS home', () => {
    expect(resolveUserHome({ HOME: ' home ', USERPROFILE: 'profile' })).toBe('home');
    expect(resolveUserHome({ USERPROFILE: ' profile ' })).toBe('profile');
  });
});

describe('completeSafetensorsCheckpoint', () => {
  it('accepts a valid single tensor only when an index is optional', async () => {
    for (const name of ['config.json', 'tokenizer.json', 'tokenizer_config.json']) {
      await writeFile(join(dir, name), '{}');
    }
    const header = Buffer.from(JSON.stringify({ weight: { dtype: 'F32', shape: [1], data_offsets: [0, 4] } }));
    const headerSize = Buffer.alloc(8);
    headerSize.writeBigUInt64LE(BigInt(header.length));
    await writeFile(join(dir, 'model.safetensors'), Buffer.concat([headerSize, header, Buffer.alloc(4)]));

    expect(await completeSafetensorsCheckpoint(dir)).toBe(true);
    expect(await completeSafetensorsCheckpoint(dir, { requireIndex: true })).toBe(false);
    await writeFile(join(dir, 'model.safetensors.index.json'), '{');
    expect(await completeSafetensorsCheckpoint(dir)).toBe(false);
  });
});
