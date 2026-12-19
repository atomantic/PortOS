import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { installFakeNpm } from './lib/fakeNpmFixture.js';

const execFileAsync = promisify(execFile);

describe('ci.yml shard wiring', () => {
  it('requires NumPy for CTC in related, explicit and full plans on its owning shard', async () => {
    const fixture = mkdtempSync(join(tmpdir(), 'portos-check-ctc-'));
    const ctc = 'scripts/ml/align_lyrics_ctc.test.js';
    try {
      const sources = ['server/lib/testHelper.js'];
      let probeIndex = 0;
      const requiresNumpy = async (mode, files, sources = [], shard = '1/1') => {
        const output = join(fixture, `github_output-${probeIndex++}`);
        writeFileSync(output, '');
        await execFileAsync(process.execPath, [join(import.meta.dirname, 'run-ci-tests.js'), 'server', '--check-ctc'], {
          env: { ...process.env, CI_TEST_MODE: mode, CI_TEST_FILES: JSON.stringify(files), CI_TEST_SOURCES: JSON.stringify(sources),
            CI_SHARD: shard, GITHUB_OUTPUT: output, PORTOS_TEST_MEMO: 'off', PORTOS_CI_BROWSER_OWNER: 'unit', PORTOS_BROWSER_TEST_PROFILE: undefined },
        });
        return readFileSync(output, 'utf8').trim();
      };
      const results = await Promise.allSettled([
        requiresNumpy('related', [ctc], sources),
        requiresNumpy('related', [], sources),
        // Related reach decides, not the candidate inventory: an unrelated source needs no venv (#24007).
        requiresNumpy('related', [], ['server/routes/health.js']),
        requiresNumpy('files', [ctc]),
        requiresNumpy('files', ['scripts/ml/avatarforcing/avatarforcing.test.js']),
        requiresNumpy('files', ['scripts/run-ci-tests.test.js']),
        requiresNumpy('full', [], [], '1/2'),
        requiresNumpy('full', [], [], '2/2'),
      ]);
      // Wait for all children before removing their independent output files.
      const values = results.map(result => {
        if (result.status === 'rejected') throw result.reason;
        return result.value;
      });
      expect(values.slice(0, 6)).toEqual([
        'required=true', 'required=true', 'required=false',
        'required=true', 'required=true', 'required=false',
      ]);
      // Two numpy suites exist; every full-plan shard that owns either one requires the venv.
      expect(values.slice(6)).toContain('required=true');
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
    // Each related plan analyzes the real server workspace.
  }, 600_000);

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
          PORTOS_FAKE_FAIL: fail ? '1' : '0', GITHUB_ENV: '', GITHUB_STEP_SUMMARY: '' },
      });

      const red = run(true);
      expect(red.status).toBe(1);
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
