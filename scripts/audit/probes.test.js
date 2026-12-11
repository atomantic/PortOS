import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const fakeName = 'Sample Person';
const homePath = '/Users/example-owner/private';
const fakeToken = 'ghp_ExampleTokenForTests1234567';
const privateText = `${fakeName} ${homePath} ${fakeToken}`;

let root;

function write(path, text) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function cli(command, ...args) {
  const script = fileURLToPath(new URL(`./${command}.js`, import.meta.url));
  const output = execFileSync(process.execPath, [script, ...args], {
    cwd: root,
    env: { ...process.env, PORTOS_DATA_ROOT: '', PM2_HOME: root },
    encoding: 'utf8',
  });
  for (const secret of [fakeName, 'example-owner', homePath, fakeToken]) {
    expect(output).not.toContain(secret);
    expect(output.toLowerCase()).not.toContain(secret.toLowerCase());
  }
  return output;
}

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'portos-audit-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('local audit CLI probes', () => {
  it('reports absent archives and PM2 logs in both formats', () => {
    for (const [command, message] of [
      ['runs', 'no run records under data/cos/agents'], ['logs', 'no PM2 logs found'],
    ]) {
      expect(cli(command)).toContain(message);
      expect(JSON.parse(cli(command, '--json'))).toMatchObject({ status: 'missing', message });
    }
  });

  it('reports run outcomes, prompt quantiles and repetition without exposing record fields', () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString();
    const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const body = Array(3).fill(`${privateText}\n`).join('') + 'é\n';
    function run(id, date, taskType, result, prompt) {
      const path = `data/cos/agents/${date.slice(0, 10)}/${id}`;
      write(`${path}/metadata.json`, JSON.stringify({
        completedAt: date, metadata: { taskAnalysisType: taskType, taskDescription: privateText, taskApp: privateText },
        result,
      }));
      if (prompt !== undefined) write(`${path}/prompt.txt`, prompt);
    }
    run('large', yesterday, 'issue-reconcile', { success: true }, body);
    run('small', yesterday, 'issue-reconcile', { taskOutcome: { status: 'blocked', reason: privateText } }, 'test');
    run('missing-prompt', yesterday, 'issue-reconcile', { resumed: true, success: false });
    run('unknown', yesterday, 'Sample-Person', { success: false }, '');
    run('expired', old, 'issue-reconcile', { success: true }, 'old run');
    write(`data/cos/agents/${yesterday.slice(0, 10)}/malformed/metadata.json`, privateText);

    const bytes = Buffer.byteLength(body);
    expect(JSON.parse(cli('runs', '--json', '--days', '7'))).toEqual({
      days: 7, status: 'ok', count: 4, unreadableRecords: 1,
      taskTypes: [
        { taskType: 'issue-reconcile', count: 3, outcomes: { blocked: 1, handoff: 1, success: 1 },
          prompts: 2, medianPromptBytes: (bytes + 4) / 2, p90PromptBytes: bytes,
          largestPromptBytes: bytes, largestPromptRepeatedLineShare: (bytes - 3) / bytes },
        { taskType: 'unknown', count: 1, outcomes: { failure: 1 },
          prompts: 1, medianPromptBytes: 0, p90PromptBytes: 0,
          largestPromptBytes: 0, largestPromptRepeatedLineShare: 0 },
      ],
    });
    const markdown = cli('runs');
    expect(markdown).toContain('| issue-reconcile | 3 | blocked: 1, handoff: 1, success: 1 |');
    expect(markdown).toContain('1 unreadable records.');
    expect(markdown.toLowerCase()).not.toContain('sample-person');
  });

  it('groups normalized PM2 shapes across rotated files and reports first and last seen', () => {
    const first = new Date(Date.now() - 120 * 60_000).toISOString();
    const last = new Date(Date.now() - 60 * 60_000).toISOString();
    const old = new Date(Date.now() - 4 * 86_400_000).toISOString();
    write('logs/portos-server-error.log', [
      `${last}: Failed to open 'Other Person' /var/private/testing job-5678 timeout 42 ${fakeToken} Other Person`,
      `${last}: EADDRINUSE: port 1234`,
      `${old}: Invalid JSON ${privateText}`,
      `Untimed ${privateText}`,
    ].join('\n'));
    write('logs/portos-server-error__2026-01-01T00-00-00.log.gz', gzipSync(
      `${first}: Failed to open '${fakeName}' ${homePath} job-1234 timeout 123 ${fakeToken} ${fakeName}\n`,
    ));
    write('logs/portos-server-out.log', `${first}: Invalid JSON ${privateText}`);

    const result = JSON.parse(cli('logs', '--days', '3', '--json'));
    expect(result).toMatchObject({ days: 3, status: 'ok', linesWithoutTimestamp: 1, unreadableLogs: 0 });
    expect(result.shapes).toEqual([
      { shape: 'failed to open <quoted> <path> job <id> timeout <n> <redacted> <text>', count: 2, firstSeen: first, lastSeen: last },
      { shape: 'eaddrinuse : port <n>', count: 1, firstSeen: last, lastSeen: last },
    ]);
    expect(cli('logs')).toContain('failed to open &lt;quoted&gt; &lt;path&gt;');
  });

  it('counts canonical fixes, folds test files, and excludes merges and release preparations', () => {
    const git = (...args) => execFileSync('git', [
      '-c', 'user.name=Example Author', '-c', 'user.email=example@example.com', '-c', 'commit.gpgSign=false',
      '-c', 'core.hooksPath=.git/no-hooks', ...args,
    ], { cwd: root, stdio: 'pipe' });
    function commit(subject, ...paths) {
      for (const file of paths) write(file, subject);
      git('add', '--', ...paths);
      git('commit', '-m', subject);
    }
    git('init', '-b', 'main');
    commit('chore: seed', 'server/widget.jsx', 'server/widget.test.js', 'client/component.js');
    commit(`fix(ui)!: correct ${privateText}`, 'server/widget.jsx', 'server/widget.test.js', 'client/component.js');
    commit('fix: follow-up', 'server/widget.test.js', 'client/component.js');
    commit('fix: third correction', 'server/widget.jsx', 'client/component.js');
    commit('feat: add registry entry', 'server/widgetRegistry.js');
    commit('feat: regular change', 'client/component.js');
    commit('feat(release): prepare v1.2.3', 'server/widgetRegistry.js');
    commit('fix: prepare release v1.2.4', '.changelog/RELEASE.md');
    git('switch', '-c', 'feature');
    commit('chore: branch work', 'server/widget.jsx');
    git('switch', 'main');
    git('merge', '--no-ff', '-m', 'fix: merge fixture', 'feature');

    expect(JSON.parse(cli('fixes', '--json', '--days', '10'))).toEqual({
      days: 10, fixCommits: 3, featureCommits: 2, featuresTouchingRegistry: 1, registryShare: 0.5,
      areas: [{ area: 'client', count: 3 }, { area: 'server', count: 3 }],
      files: [{ path: 'client/component.js', count: 3 }, { path: 'server/widget.jsx', count: 3 }],
      pairs: [{ paths: ['client/component.js', 'server/widget.jsx'], count: 3 }],
    });
    expect(cli('fixes')).toContain('1 of 2 feature commits touched a registry (50.0%)');
  });
});
