import { describe, expect, it } from 'vitest';
import { rebindSong, validateCarried } from './bundleCarried.js';
import { omitFromMusicVideoBundle } from './bundleOmissions.js';

const file = 'music-video/mv-example/dev/mvd-a/v1.md';
const version = { version: 1, file, mimeType: 'text/markdown' };
const artifact = (patch = {}) => ({ id: 'mvd-a', ...version, versions: [{ ...version, ...patch }] });
const manifest = (project, extra = {}) => ({ version: 3, devFiles: [{ path: 'mvd-a/v1.md' }], ...extra,
  project: { id: 'mv-example', scenes: [], devArtifacts: [artifact()], ...project } });

describe('carried Music Video bundle entries', () => {
  it('accepts the form the exporter writes', () => {
    expect(validateCarried(manifest({})).media).toEqual([]);
  });

  it.each([
    ['a development pointer outside the package', manifest({ devArtifacts: [artifact({ file: 'music-video/mv-example/dev/../../x/v1.md' })] })],
    ['a development pointer into another project', manifest({ devArtifacts: [artifact({ file: 'music-video/mv-other/dev/mvd-a/v1.md' })] })],
    ['a mismatched served type', manifest({ devArtifacts: [artifact({ mimeType: 'text/html' })] })],
    ['an unreferenced development file', manifest({ devArtifacts: [] })],
    ['a sound bed with no packaged track', manifest({ soundBed: { trackId: 'track-a', volume: 0.3 } })],
    ['a forged audio layer', manifest({ audioLayers: [{ id: 'l1', filename: '../secret.wav' }] })],
    ['carried files in an older version', manifest({}, { version: 1 })],
  ])('rejects %s', (_name, value) => {
    expect(() => validateCarried(value)).toThrow(/Music Video/);
  });

  it('leaves an already clean project unchanged and lists nothing', () => {
    const project = { id: 'mv-example', scenes: [], excerpts: [], productionRuns: [], publishKit: null, concept: { universeStyle: 'kept' } };
    expect(omitFromMusicVideoBundle(project)).toEqual({ project, omitted: [] });
  });
});
