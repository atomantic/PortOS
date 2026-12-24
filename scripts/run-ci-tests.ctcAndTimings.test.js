import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { installFakeNpm } from './lib/fakeNpmFixture.js';
import { sliceTestCandidates } from './lib/testMemoRunner.js';
import { numpyVenvSuites } from './run-ci-tests.js';

const execFileAsync = promisify(execFile);

describe('ci.yml shard wiring', () => {
  it('requires NumPy and ffmpeg in related, explicit and full plans on their owning shard', async () => {
    const fixture = mkdtempSync(join(tmpdir(), 'portos-check-tools-'));
    const ctc = 'scripts/ml/align_lyrics_ctc.test.js';
    const media = 'server/lib/video/clipTravel.test.js';
    try {
      const sources = ['server/lib/testHelper.js'];
      let probeIndex = 0;
      // Full shards picked from the real partition: one that owns a media suite
      // and no CTC suite (CI's four co-locate them), and one that owns neither.
      const shardOwning = (matches) => {
        for (const count of [8, 16, 32, 64, 128]) {
          for (let index = 1; index <= count; index++) {
            const { owned } = sliceTestCandidates({ scope: 'server', mode: 'full', repoFiles: [], repoRoot: join(import.meta.dirname, '..'),
              shard: { index, count }, env: { ...process.env, PORTOS_CI_BROWSER_OWNER: 'unit' }, platform: process.platform });
            if (matches(numpyVenvSuites('full').filter(suite => owned.includes(suite)))) return `${index}/${count}`;
          }
        }
        throw new Error('no such shard in the server partition');
      };
      const mediaOnlyShard = shardOwning(held => held.length > 0 && !held.some(suite => numpyVenvSuites('related').includes(suite)));
      const noVenvShard = shardOwning(held => held.length === 0);
      const toolsFor = async (mode, files, sources = [], shard = '1/1') => {
        const output = join(fixture, `github_output-${probeIndex++}`);
        writeFileSync(output, '');
        await execFileAsync(process.execPath, [join(import.meta.dirname, 'run-ci-tests.js'), 'server', '--check-tools'], {
          env: { ...process.env, CI_TEST_MODE: mode, CI_TEST_FILES: JSON.stringify(files), CI_TEST_SOURCES: JSON.stringify(sources),
            CI_SHARD: shard, GITHUB_OUTPUT: output, PORTOS_TEST_MEMO: 'off', PORTOS_CI_BROWSER_OWNER: 'unit', PORTOS_BROWSER_TEST_PROFILE: undefined },
        });
        return Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map(line => line.split('=')));
      };
      const requiresNumpy = async (...args) => `required=${(await toolsFor(...args)).numpy}`;
      const results = await Promise.allSettled([
        requiresNumpy('related', [ctc], sources),
        requiresNumpy('related', [], sources),
        // Related reach decides, not the candidate inventory: an unrelated source needs no venv (#24007).
        requiresNumpy('related', [], ['server/routes/health.js']),
        requiresNumpy('files', [ctc]),
        requiresNumpy('files', ['scripts/ml/avatarforcing/avatarforcing.test.js']),
        requiresNumpy('files', ['scripts/run-ci-tests.test.js']),
        // The media suites are a full-run request: selecting one in a scoped run does not build the venv.
        requiresNumpy('files', ['scripts/ml/generate_wan22_cuda.test.js']),
        requiresNumpy('full', [], [], mediaOnlyShard),
        requiresNumpy('full', [], [], noVenvShard),
        toolsFor('files', [media]).then(({ ffmpeg }) => `media=${ffmpeg}`),
        toolsFor('files', [ctc]).then(({ ffmpeg }) => `media=${ffmpeg}`),
        toolsFor('related', [], ['server/lib/video/clipTravel.js']).then(({ ffmpeg }) => `media=${ffmpeg}`),
      ]);
      // Wait for all children before removing their independent output files.
      const values = results.map(result => {
        if (result.status === 'rejected') throw result.reason;
        return result.value;
      });
      expect(values.slice(0, 7)).toEqual([
        'required=true', 'required=true', 'required=false',
        'required=true', 'required=true', 'required=false', 'required=false',
      ]);
      // A full-plan shard requires the venv exactly when it owns a venv suite.
      expect(values.slice(7, 9)).toEqual(['required=true', 'required=false']);
      // Only a selection that reaches an ffmpeg-backed suite installs the tools.
      expect(values.slice(9)).toEqual(['media=true', 'media=false', 'media=true']);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
    // Each related plan analyzes the real server workspace.
  }, 600_000);

  it('asks for the venv for the media suites on full runs only (#25652)', () => {
    for (const suite of ['scripts/ml/_minimax_h3_mlx_history.test.js', 'scripts/ml/generate_wan22_cuda.test.js']) {
      expect(numpyVenvSuites('full')).toContain(suite);
      expect(numpyVenvSuites('related')).not.toContain(suite);
      expect(numpyVenvSuites('files')).not.toContain(suite);
    }
    // A renamed suite would silently never be provisioned.
    for (const suite of numpyVenvSuites('full')) expect(existsSync(join(import.meta.dirname, '..', suite)), suite).toBe(true);
  });

  // The fakes lead PATH, so the host's own ffmpeg never answers. POSIX shims.
  it.skipIf(process.platform === 'win32')('fails, rather than lets a suite skip, when ffmpeg is expected and unavailable', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'portos-expect-ffmpeg-'));
    const fakeTools = (body) => {
      for (const tool of ['ffmpeg', 'ffprobe']) {
        writeFileSync(join(fixture, tool), `#!/bin/sh\n${body(tool)}\n`, { mode: 0o755 });
      }
    };
    try {
      installFakeNpm(fixture, 'process.stdout.write("vitest ran\\n");');
      fakeTools(() => 'exit 127');
      const run = (file, expected) => spawnSync(process.execPath, [join(import.meta.dirname, 'run-ci-tests.js'), 'server'], {
        encoding: 'utf8', timeout: 30_000,
        env: { ...process.env, PATH: `${fixture}${delimiter}${process.env.PATH}`, CI_EXPECT_FFMPEG: expected, CI_TEST_MODE: 'files', CI_TEST_FILES: JSON.stringify([file]),
          CI_TEST_SOURCES: '[]', CI_SHARD: '1/1', PORTOS_TEST_MEMO: 'off', GITHUB_ENV: '', GITHUB_STEP_SUMMARY: '' },
      });
      const media = 'server/lib/video/clipTravel.test.js';

      const missing = run(media, 'true');
      expect(missing.status, missing.stdout).toBe(1);
      expect(missing.stderr).toContain(`need ffmpeg and ffprobe (${media})`);
      expect(missing.stdout).not.toContain('vitest ran');

      // Without the CI expectation the suite runs and skips itself; a selection with no such suite needs no ffmpeg.
      expect(run(media, '').stdout).toContain('vitest ran');
      expect(run('scripts/lib/releaseTitle.test.js', 'true').stdout).toContain('vitest ran');

      fakeTools(tool => `echo "${tool} version 6.1.1"`);
      expect(run(media, 'true').stdout).toContain('vitest ran');
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }, 120_000);

  it('writes per-file timings to PORTOS_CI_TIMINGS_FILE only when tests pass', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'portos-timings-file-'));
    const timingsPath = join(fixture, 'timings.json');
    try {
      installFakeNpm(fixture, [
        'const fs = require("fs"), path = require("path");',
        'const selection = JSON.parse(fs.readFileSync(process.env.PORTOS_CI_TEST_SELECTION, "utf8"));',
        'const out = process.argv.find(a => a.startsWith("--outputFile.json=")).slice("--outputFile.json=".length);',
        `const repo = ${JSON.stringify(join(import.meta.dirname, '..'))};`,
        'const failed = process.env.PORTOS_FAKE_FAIL === "1";',
        'const testResults = selection.include.map((rel, idx) => ({',
        '  name: path.resolve(repo, "server", rel), status: failed ? "failed" : "passed",',
        '  startTime: 1000, endTime: 1000 + (idx + 1) * 1250,',
        '  assertionResults: [{ status: failed ? "failed" : "passed" }],',
        '}));',
        'fs.writeFileSync(out, JSON.stringify({ testResults }));',
        'fs.writeFileSync(process.env.PORTOS_CI_DIAGNOSTICS_PATH, JSON.stringify({ reason: failed ? "failed" : "passed", errorCount: 0 }));',
        'process.exitCode = failed ? 1 : 0;',
      ].join('\n'));
      const files = ['scripts/lib/releaseTitle.test.js', 'server/lib/apiRouteParity.test.js'];
      const run = (fail) => spawnSync(process.execPath, [join(import.meta.dirname, 'run-ci-tests.js'), 'server'], {
        encoding: 'utf8', timeout: 30_000,
        env: { ...process.env, PATH: `${fixture}${delimiter}${process.env.PATH}`,
          CI_TEST_MODE: 'files', CI_TEST_FILES: JSON.stringify(files), CI_TEST_SOURCES: '[]',
          CI_SHARD: '1/1', PORTOS_TEST_MEMO: 'off', PORTOS_CI_TIMINGS_FILE: timingsPath,
          PORTOS_FAKE_FAIL: fail ? '1' : '0', CI_BASE_SHA: '', GITHUB_ENV: '', GITHUB_STEP_SUMMARY: '' },
      });

      const red = run(true);
      expect(red.status).toBe(1);
      // A child that stops for any other reason also exits 1, but reports no test failure.
      expect(red.stdout, red.stderr).toMatch(/❌ 2 test failures:/);
      expect(existsSync(timingsPath)).toBe(false);

      const green = run(false);
      expect(green.status, green.stderr).toBe(0);
      expect(existsSync(timingsPath)).toBe(true);
      const written = JSON.parse(readFileSync(timingsPath, 'utf8'));
      expect(written).toEqual({
        version: 1,
        scope: 'server',
        shard: '1/1',
        files: [
          { file: 'scripts/lib/releaseTitle.test.js', ms: 1250 },
          { file: 'server/lib/apiRouteParity.test.js', ms: 2500 },
        ],
      });
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }, 60_000);
});
