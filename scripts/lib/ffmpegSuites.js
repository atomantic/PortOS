// Name the test files that need ffmpeg, so CI installs it where they run and fails rather than skip them.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** ci.yml sets this on the Linux test steps that must not lose ffmpeg coverage. */
export const EXPECT_FFMPEG_ENV = 'CI_EXPECT_FFMPEG';

// How a suite asks whether ffmpeg exists: product discovery, or a hand-written spawn or `shutil.which` probe.
// A mocked factory (`findFfmpeg: async () => …`) is not a call, so it does not match.
const FFMPEG_PROBE = /\bfindFf(?:mpeg|probe)(?:WithLimiterLatency)?\s*\(|\b(?:spawnSync|execFileSync)\(\s*['"]ff(?:mpeg|probe)['"]|shutil\.which\(\s*['"]ff(?:mpeg|probe)['"]/;

export const probesFfmpeg = (source) => FFMPEG_PROBE.test(source);

/** Whether the repo-relative test `file` probes for ffmpeg. */
export const isFfmpegSuite = (file, repoRoot) => probesFfmpeg(readFileSync(join(repoRoot, file), 'utf8'));
