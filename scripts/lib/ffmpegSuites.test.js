import { describe, expect, it } from 'vitest';
import { probesFfmpeg } from './ffmpegSuites.js';

// Probe names are interpolated so this file does not itself read as an ffmpeg suite.
const [find, sync, exec, which] = ['findFf', 'spawnSync', 'execFileSync', 'which'];

describe('probesFfmpeg', () => {
  it.each([
    `const ffmpeg = await ${find}mpeg();`,
    `const ffprobe = await ${find}probe();`,
    `const limiter = await ${find}mpegWithLimiterLatency();`,
    `${sync}('ffmpeg', ['-version'])`,
    `${exec}("ffprobe", ['-version'])`,
    `python -c 'assert shutil.${which}("ffmpeg")'`,
  ])('matches %s', (source) => {
    expect(probesFfmpeg(source)).toBe(true);
  });

  it.each([
    "vi.mock('./ffmpeg.js', () => ({ findFfmpeg: async () => 'example-ffmpeg' }));",
    "runStreamingCommand('ffmpeg', args);",
    'const bin = "ffmpeg";',
  ])('ignores %s', (source) => {
    expect(probesFfmpeg(source)).toBe(false);
  });
});
