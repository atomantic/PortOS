import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import migration from './501-repair-stringified-null-peer-names.js';

const roots = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function makeRoot(contents) {
  const rootDir = await mkdtemp(join(tmpdir(), 'peer-null-names-'));
  roots.push(rootDir);
  if (contents) {
    await mkdir(join(rootDir, 'data'), { recursive: true });
    await writeFile(join(rootDir, 'data', 'instances.json'), JSON.stringify(contents));
  }
  return rootDir;
}

describe('repair stringified-null peer names', () => {
  it('resets null/undefined names to host, else address, and is re-runnable', async () => {
    const rootDir = await makeRoot({
      self: { instanceId: 's' },
      peers: [
        { id: 'a', name: 'null', host: 'box.example.test', address: '10.0.0.1' },
        { id: 'b', name: ' Undefined ', address: '10.0.0.2' },
        { id: 'c', name: 'real-name', host: 'c.example.test', address: '10.0.0.3' },
        { id: 'd', name: 'null' },
      ],
    });
    expect(await migration.up({ rootDir })).toEqual({ updated: 2 });
    const after = JSON.parse(await readFile(join(rootDir, 'data', 'instances.json'), 'utf8'));
    expect(after.self).toEqual({ instanceId: 's' });
    expect(after.peers.map(p => p.name)).toEqual(['box.example.test', '10.0.0.2', 'real-name', 'null']);
    expect(await migration.up({ rootDir })).toEqual({ updated: 0 });
  });

  it('leaves a missing store untouched', async () => {
    expect(await migration.up({ rootDir: await makeRoot() })).toMatchObject({ updated: 0 });
  });
});
