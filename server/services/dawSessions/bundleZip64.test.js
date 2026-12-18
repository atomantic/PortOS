import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, mkdtemp, open, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { afterAll, expect, it } from 'vitest';
import { dawSessionSchema } from '../../lib/daw/dawValidation.js';
import { streamStoredZip } from '../../lib/streamingZip.js';
import { withStagedDawBundleZip64 } from './bundleZip64.js';

const root = await mkdtemp(join(tmpdir(), 'portos-daw-zip64-'));
afterAll(() => rm(root, { recursive: true, force: true }));

it('validates and stages 65 MiB of DAW audio before publication and cleans up on failure', async () => {
  const source = join(root, 'source.wav');
  const file = await open(source, 'wx');
  try { await file.truncate(65 * 1024 * 1024); } finally { await file.close(); }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(source)) hash.update(chunk);
  const sha256 = hash.digest('hex');
  const session = dawSessionSchema.parse({ title: 'Fictional mix', lanes: [{ id: 'lane', name: 'Audio', kind: 'audio',
    clips: [{ id: 'clip', label: 'Take', audioFilename: 'source.wav', startSec: 0, durationSec: 1, outSec: 1 }] }] });
  const manifest = { format: 'portos.daw.bundle', version: 1, session, tracks: [],
    assets: [{ filename: 'source.wav', sha256, size: 65 * 1024 * 1024 }] };
  const zip = join(root, 'daw.zip');
  await pipeline(Readable.from(streamStoredZip([{ name: 'manifest.json', data: JSON.stringify(manifest) }, { name: `assets/${sha256}`, path: source }])), createWriteStream(zip));
  let staged;
  await expect(withStagedDawBundleZip64(zip, async plan => {
    staged = plan.contents.get(sha256);
    expect((await stat(staged)).size).toBe(65 * 1024 * 1024);
    expect(plan.session.lanes[0].clips[0].audioFilename).toBe('source.wav');
    throw new Error('fictional publication failure');
  })).rejects.toThrow('fictional publication failure');
  await expect(access(staged)).rejects.toMatchObject({ code: 'ENOENT' });
  const invalid = { ...manifest, assets: [{ ...manifest.assets[0], filename: 'different.wav' }] };
  const badZip = join(root, 'bad.zip');
  await pipeline(Readable.from(streamStoredZip([{ name: 'manifest.json', data: JSON.stringify(invalid) }, { name: `assets/${sha256}`, path: source }])), createWriteStream(badZip));
  await expect(withStagedDawBundleZip64(badZip, () => { throw new Error('must not publish'); })).rejects.toMatchObject({ code: 'DAW_BUNDLE_INVALID' });
});
