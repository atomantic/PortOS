import { afterAll, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDataRoot, makePathsProxy } from '../mockPathsDataRoot.js';

const tempRoot = createTempDataRoot('portos-dev-artifact-previews-');
const gates = vi.hoisted(() => ({ created: 0 }));
vi.mock('../fileUtils.js', async (original) => makePathsProxy(await original(), { dataRoot: tempRoot }));
vi.mock('../concurrencyGate.js', async (original) => {
  const actual = await original();
  return { ...actual, createConcurrencyGate: (...args) => { gates.created += 1; return actual.createConcurrencyGate(...args); } };
});

const { default: sharp } = await import('sharp');
const { resolveDevArtifactThumbnail } = await import('./devArtifactThumbnail.js');
await import('../../services/sprites/spriteThumbnail.js');

afterAll(() => {
  sharp.cache({ files: 0 });
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const ARTIFACT = 'dev-artifact-1';
const versionDir = join(tempRoot, 'film-works', 'w1', 'dev', ARTIFACT);
const previews = () => readdirSync(join(tempRoot, 'dev-artifact-previews')).sort();

async function saveVersion(version) {
  mkdirSync(versionDir, { recursive: true });
  const path = join(versionDir, `v${version}.png`);
  writeFileSync(path, await sharp({ create: { width: 900, height: 700, channels: 3, background: '#335577' } }).png().toBuffer());
  return path;
}

describe('development-file previews', () => {
  it('keeps previews only for versions that still exist, outside the video poster folder', async () => {
    const paths = [await saveVersion(1), await saveVersion(2)];
    for (const path of paths) await resolveDevArtifactThumbnail(path, 'image/png');
    expect(previews()).toEqual([`${ARTIFACT}.v1.webp`, `${ARTIFACT}.v2.webp`]);

    rmSync(paths[0]);
    await resolveDevArtifactThumbnail(await saveVersion(3), 'image/png');
    expect(previews()).toEqual([`${ARTIFACT}.v2.webp`, `${ARTIFACT}.v3.webp`]);
    expect(existsSync(join(tempRoot, 'video-thumbnails'))).toBe(false);
    expect(existsSync(join(tempRoot, 'image-thumbnails'))).toBe(false);
  });

  it('serves the original for a file that is not a version file', async () => {
    const odd = join(versionDir, 'notes.png');
    writeFileSync(odd, 'x');
    expect(await resolveDevArtifactThumbnail(odd, 'image/png')).toBeNull();
  });

  it('shares one resize gate with the gallery and sprite builders', () => {
    expect(gates.created).toBe(1);
  });
});
