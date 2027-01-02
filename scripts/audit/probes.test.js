import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { FEATURE_AREAS, areasForFile } from '../../server/lib/featureAreas.js';
import { indexStderrSources } from './logSources.js';
import { reasonCause } from './runReasons.js';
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
  const script = join(import.meta.dirname, `./${command}.js`);
  const output = execFileSync(process.execPath, [script, ...args], {
    cwd: root,
    env: { ...process.env, PORTOS_DATA_ROOT: '', PM2_HOME: root, ...(existsSync(join(root, 'src/bare.js')) && { PORTOS_AUDIT_SOURCE_FILES: 'src/bare.js' }) },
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
    const noTimes = { app: 'managed app', medianDurationMs: null, p90DurationMs: null };
    expect(JSON.parse(cli('runs', '--json', '--days', '7'))).toEqual({
      days: 7, status: 'ok', count: 4, unreadableRecords: 1, repeatedTasks: 0,
      taskTypes: [
        { taskType: 'issue-reconcile', ...noTimes, count: 3, outcomes: { blocked: 1, handoff: 1, success: 1 },
          prompts: 2, medianPromptBytes: (bytes + 4) / 2, p90PromptBytes: bytes,
          largestPromptBytes: bytes, largestPromptRepeatedLineShare: (bytes - 3) / bytes },
        { taskType: 'unknown', ...noTimes, count: 1, outcomes: { failure: 1 },
          prompts: 1, medianPromptBytes: 0, p90PromptBytes: 0,
          largestPromptBytes: 0, largestPromptRepeatedLineShare: 0 },
      ],
      didNotFinish: [
        { outcome: 'blocked', errorCategory: 'none', claimCheck: 'none', cause: 'other', count: 1 },
        { outcome: 'failure', errorCategory: 'none', claimCheck: 'none', cause: 'none', count: 1 },
      ],
    });
    const markdown = cli('runs');
    expect(markdown).toContain('| issue-reconcile | managed app | 3 | blocked: 1, handoff: 1, success: 1 |');
    expect(markdown).toContain('1 unreadable records.');
    expect(markdown.toLowerCase()).not.toContain('sample-person');
  });

  it('says why hand-started claims did not finish and how long they took, using only fixed labels', () => {
    const marker = 'zzmarker';
    const planted = `${marker}-app /srv/${marker}/repo #4321 ${marker}`;
    const end = Date.now() - 60 * 60_000;
    function run(id, { taskId = id, minutes, app = planted, type = 'user', result }) {
      const completedAt = new Date(end).toISOString();
      const path = `data/cos/agents/${completedAt.slice(0, 10)}/${id}`;
      write(`${path}/metadata.json`, JSON.stringify({
        taskId, startedAt: new Date(end - minutes * 60_000).toISOString(), completedAt,
        metadata: { taskType: type, configClaimFlow: true, taskApp: app, taskAppName: planted, taskDescription: planted },
        result,
      }));
      write(`${path}/prompt.txt`, `${planted}\n`);
      write(`${path}/system-prompt.md`, planted);
    }
    const refused = reason => ({
      success: false, error: planted, errorAnalysis: { category: planted, message: planted },
      taskOutcome: { status: 'blocked', reason }, claimDisposition: { status: 'unverified', reason: 'repository-mismatch' },
    });
    run('first', { taskId: 'task-a', minutes: 10, result: refused(`The full test suite for ${planted} did not finish`) });
    run('second', { taskId: 'task-a', minutes: 30, result: refused(`Permission denied writing ${planted}`) });
    run('third', { minutes: 20, result: {
      success: false, taskOutcome: { status: planted, reason: planted },
      errorAnalysis: { category: 'rate-limit' }, claimDisposition: { status: 'verified', disposition: planted },
    } });
    run('own', { minutes: 5, app: 'portos-default', type: 'internal', result: { success: true } });

    const json = cli('runs', '--json');
    const markdown = cli('runs');
    for (const output of [json, markdown]) {
      expect(output).not.toContain(marker);
      expect(output).not.toContain('4321');
      expect(output).not.toContain('/srv/');
    }
    const report = JSON.parse(json);
    const promptBytes = Buffer.byteLength(`${planted}\n${planted}`);
    expect(report.repeatedTasks).toBe(1);
    expect(report.taskTypes).toMatchObject([
      { taskType: 'claim (started by hand)', app: 'managed app', count: 3, medianDurationMs: 20 * 60_000,
        p90DurationMs: 30 * 60_000, prompts: 3, medianPromptBytes: promptBytes, largestPromptBytes: promptBytes },
      { taskType: 'internal', app: 'PortOS', count: 1 },
    ]);
    const blocked = { outcome: 'blocked', errorCategory: 'other', claimCheck: 'unverified: repository-mismatch', count: 1 };
    expect(report.didNotFinish).toHaveLength(3);
    expect(report.didNotFinish).toEqual(expect.arrayContaining([
      { ...blocked, cause: 'local suite did not finish' },
      { ...blocked, cause: 'permission refused' },
      { outcome: 'failure', errorCategory: 'rate-limit', claimCheck: 'verified: other', cause: 'other', count: 1 },
    ]));
    expect(markdown).toContain('## Why runs did not finish');
    expect(markdown).toContain('1 tasks ran more than once.');
  });

  it.each([
    ['The required full server test run timed out after an hour', 'local suite did not finish'],
    ['GitHub never acquired a hosted runner for the CI run', 'no hosted runner'],
    ['The job was still queued for a hosted runner', 'no hosted runner'],
    ['This needs the owner to choose a plan', 'needs the owner'],
    ['Blocked by #12 until it merges', 'waiting for another issue'],
    ['Delivery checks did not pass.', 'delivery checks did not pass'],
    ['The full suite passed and the branch was pushed', 'other'],
    [undefined, 'none'],
  ])('names the known cause of "%s"', (reason, cause) => {
    expect(reasonCause(reason)).toBe(cause);
  });

  it('breaks media job failures down by kind, renderer and scrubbed reason without private text', () => {
    const at = new Date(Date.now() - 60 * 60_000).toISOString();
    write('logs/portos-server-error.log', [
      `${at}: ❌ media-job [a1b2c3d4] local image failed: CLI exited with code 3 at ${homePath}/${fakeName}`,
      `${at}: ❌ media-job [e5f6a7b8] local image failed: CLI exited with code 7 at ${homePath}/${fakeName}`,
      `${at}: ❌ media-job [0a1b2c3d] codex video failed: Safety block for ${fakeToken}`,
    ].join('\n'));
    const report = JSON.parse(cli('logs', '--json'));
    expect(report.mediaFailures).toHaveLength(2);
    expect(report.mediaFailures[0]).toMatchObject({ kind: 'image', renderer: 'local', count: 2 });
    expect(report.mediaFailures[1]).toMatchObject({ kind: 'video', renderer: 'codex', count: 1 });
    expect(report.mediaFailures[0].reason).toMatch(/code <n>/);
    expect(report.attributed).toEqual([]);
    expect(cli('logs')).toContain('## Media job failures');
  });

  it('groups normalized PM2 shapes across rotated files and reports first and last seen', () => {
    const first = new Date(Date.now() - 120 * 60_000).toISOString();
    const last = new Date(Date.now() - 60 * 60_000).toISOString();
    const old = new Date(Date.now() - 4 * 86_400_000).toISOString();
    write('logs/portos-server-error.log', [
      `Untimed ${privateText}`,
      `${last}: Failed to open 'Other Person' /var/private/testing job-5678 timeout 42 ${fakeToken} Other Person`,
      `${last}: EADDRINUSE: port 1234`,
      `${old}: Invalid JSON ${privateText}`,
      `    at Example.malformed (${homePath}:7:9)`,
    ].join('\n'));
    write('logs/portos-server-error__2026-01-01T00-00-00.log.gz', gzipSync(
      `${first}: Failed to open '${fakeName}' ${homePath} job-1234 timeout 123 ${fakeToken} ${fakeName}\n`,
    ));
    write('logs/portos-server-out.log', `${first}: Invalid JSON ${privateText}`);

    const result = JSON.parse(cli('logs', '--days', '3', '--json'));
    expect(result).toMatchObject({ days: 3, status: 'ok', linesWithoutTimestamp: 1, unreadableLogs: 0 });
    expect(result.shapes).toEqual([
      { shape: 'failed to open <quoted> <path> job <id> timeout <n> <redacted> <text>', count: 2, firstSeen: first, lastSeen: last, entriesWithStack: 0 },
      { shape: 'eaddrinuse : port <n>', count: 1, firstSeen: last, lastSeen: last, entriesWithStack: 0 },
    ]);
  });

  it('formats unattributed placeholders and process counts in Markdown', () => {
    const stamp = new Date(Date.now() - 60_000).toISOString();
    write('logs/portos-server-error.log', `${stamp}: Failed to open '${fakeName}' ${homePath}`);
    write('logs/portos-cos-error.log', `no timestamp ${privateText}`);
    const markdown = cli('logs');
    expect(markdown).toContain('failed to open &lt;quoted&gt; &lt;path&gt;');
    expect(markdown).toContain('| portos-cos | 0 | 1 |');
    expect(markdown).toContain('| portos-server | 1 | 0 |');
  });

  it('reports bare-marker lines as unattributed shapes and folds idle unrelated processes', () => {
    const stamp = new Date(Date.now() - 60_000).toISOString();
    write('src/bare.js', [
      'console.warn(`⚠️ ${name}: ${detail}`);',
      'console.warn(`⚠️ ${detail}`);',
    ].join('\n'));
    write('logs/portos-server-error.log', [
      `${stamp}: ⚠️ widget-sync: EACCES permission denied`,
      `${stamp}: ⚠️ cache-warm: ETIMEDOUT connect timeout`,
    ].join('\n'));
    write('logs/other-app-error.log', `no timestamp ${privateText}`);
    write('logs/another-app-error.log', `no timestamp ${privateText}`);

    const result = JSON.parse(cli('logs', '--json'));
    expect(result.attributed).toEqual([]);
    expect(result.shapes.map(({ shape }) => shape).sort()).toEqual([
      '<text> : eacces permission denied',
      '<text> : etimedout connect timeout',
    ].sort());
    for (const shape of result.shapes) expect(shape.candidates).toBeGreaterThan(0);

    const markdown = cli('logs', '--all-processes');
    expect(markdown).toContain('2 other processes, 2 untimestamped lines skipped.');
    expect(markdown).not.toContain('<process');
    // The default run never opens other apps' logs.
    expect(cli('logs')).not.toContain('other processes');
    expect(JSON.parse(cli('logs', '--json')).linesWithoutTimestamp).toBe(0);
  });

  it('skips logs last written before the window', () => {
    const stamp = new Date(Date.now() - 60_000).toISOString();
    write('logs/portos-server-error.log', `${stamp}: EADDRINUSE: port 1234`);
    write('logs/portos-cos-error.log', `${stamp}: EADDRINUSE: port 5678`);
    const stale = new Date(Date.now() - 30 * 86_400_000);
    utimesSync(join(root, 'logs/portos-cos-error.log'), stale, stale);
    expect(JSON.parse(cli('logs', '--json')).processes.map(({ process }) => process)).toEqual(['portos-server']);
  });

  it('limits attributed entries to one feature area with --area', () => {
    const stamp = new Date(Date.now() - 60_000).toISOString();
    write('logs/portos-server-error.log', [
      `${stamp}: ❌ media-job queue change notification failed: boom`,
      `${stamp}: EADDRINUSE: port 1234`,
    ].join('\n'));
    const all = JSON.parse(cli('logs', '--json'));
    expect(all.attributed).toHaveLength(1);
    const [{ locations: [location] }] = all.attributed;
    const owner = areasForFile(location.replace(/:\d+$/, ''))[0];
    expect(owner).toBeDefined();
    const scoped = JSON.parse(cli('logs', '--json', '--area', owner.id));
    expect(scoped).toMatchObject({ area: owner.id, shapes: [], mediaFailures: [] });
    expect(scoped.attributed).toEqual(all.attributed);
    const other = FEATURE_AREAS.find(({ id }) => id !== owner.id).id;
    expect(JSON.parse(cli('logs', '--json', '--area', other)).attributed).toEqual([]);
  });

  it('indexes fixture sources: bare markers stay unattributed, specific statements stay attributed', () => {
    write('src/a.js', [
      'console.warn(`⚠️ ${name}: ${detail}`);',
      'console.warn(`⚠️ ${name} ${detail}`);',
      'console.warn(`⚠️ stream error: ${detail}`);',
      'console.error(`${detail} broke`);',
    ].join('\n'));
    const find = indexStderrSources({ root, files: ['src/a.js'] });
    expect(find('⚠️ stream error: boom')).toEqual({ head: '⚠️ stream error: ', locations: ['src/a.js:3'] });
    expect(find('⚠️ widget: boom')).toEqual({ bare: true, candidates: 2 });
    expect(find.variableFirst).toEqual(['src/a.js:1', 'src/a.js:2', 'src/a.js:4']);
  });

  it('never attributes an unmatched bare-marker warning to a variable-first site with a static tail', () => {
    write('src/b.js', [
      'console.warn(`⚠️ ${name}: ${detail}`);',
      'console.warn(`⚠️ ${migration}: skipping ${kind} with invalid id "${id}" (left in backup)`);',
    ].join('\n'));
    const find = indexStderrSources({ root, files: ['src/b.js'] });
    expect(find('⚠️ Something unrelated')).toEqual({ bare: true, candidates: 2 });
  });

  it('keeps media failures in their own table, folds multiline entries and tallies each process safely', () => {
    const earlier = new Date(Date.now() - 120 * 60_000).toISOString();
    const later = new Date(Date.now() - 60 * 60_000).toISOString();
    const failure = stamp => `${stamp}: ❌ media-job [abc01234] local video failed: ${privateText}`;
    write('logs/portos-server-error-1.log', [
      `${later}:     at Example.orphan (${homePath}:1:8)`,
      ...Array(29).fill(failure(later)),
      `Additional diagnostic for ${privateText}`,
      `    at Example.first (${homePath}:2:8)`,
      `${later}:     at Example.second (${homePath}:3:8)`,
      `${later}: ❌ media-job [abc01234] mediaJobQueue persist on archive prune failed: ${privateText}`,
      `${later}: ❌ media-job queue change notification failed: ${privateText}`,
    ].join('\n'));
    write('logs/portos-server-error-1__2026-01-01T00-00-00.log.gz', gzipSync(failure(earlier)));
    write('logs/portos-cos-error.log', `no timestamp ${privateText}\n    at Example.report (${homePath}:3:8)`);
    write('logs/example-owner-model-error.log', `no timestamp ${privateText}`);

    const result = JSON.parse(cli('logs', '--json', '--all-processes'));
    expect(result).toMatchObject({ status: 'ok', linesWithoutTimestamp: 3, unreadableLogs: 0, entriesWithStack: 1, shapes: [] });
    expect(result.mediaFailures).toEqual([
      expect.objectContaining({ kind: 'video', renderer: 'local', count: 30, firstSeen: earlier, lastSeen: later, entriesWithStack: 1 }),
    ]);
    expect(result.attributed).toEqual([
      { head: '❌ media-job [', locations: [expect.stringMatching(/^server\/services\/mediaJobQueue\/persistence\.js:\d+$/)],
        count: 1, firstSeen: later, lastSeen: later, entriesWithStack: 0 },
      { head: '❌ media-job queue change notification failed: ', locations: [expect.stringMatching(/^server\/services\/mediaJobQueue\/persistence\.js:\d+$/)],
        count: 1, firstSeen: later, lastSeen: later, entriesWithStack: 0 },
    ]);
    expect(result.processes).toEqual([
      { process: '<process 1>', entries: 0, linesWithoutTimestamp: 1 },
      { process: 'portos-cos', entries: 0, linesWithoutTimestamp: 2 },
      { process: 'portos-server', entries: 32, linesWithoutTimestamp: 0 },
    ]);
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
      days: 10, area: null, fixCommits: 3, fixesAlsoTouchingUnowned: 0, featureCommits: 2, featuresTouchingRegistry: 1, registryShare: 0.5,
      areas: [{ area: 'client', count: 3 }, { area: 'server', count: 3 }],
      featureAreas: [{ area: '(unowned)', count: 3 }],
      files: [{ path: 'client/component.js', count: 3 }, { path: 'server/widget.jsx', count: 3 }],
      pairs: [{ paths: ['client/component.js', 'server/widget.jsx'], count: 3 }],
    });
    expect(cli('fixes')).toContain('1 of 2 feature commits touched a registry (50.0%)');
  });

  it('counts a fix touching owned and unowned files once, under the owned area', () => {
    const git = (...args) => execFileSync('git', [
      '-c', 'user.name=Example Author', '-c', 'user.email=example@example.com', '-c', 'commit.gpgSign=false',
      '-c', 'core.hooksPath=.git/no-hooks', ...args,
    ], { cwd: root, stdio: 'pipe' });
    function commit(subject, ...paths) {
      for (const file of paths) write(file, subject);
      git('add', '--', ...paths);
      git('commit', '-m', subject);
    }
    const owned = 'client/src/pages/DataDog.jsx';
    const ownerId = areasForFile(owned)[0].id;
    expect(areasForFile('tools/helper.js')).toEqual([]);
    git('init', '-b', 'main');
    commit('chore: seed', owned, 'tools/helper.js');
    commit('fix: both kinds of file', owned, 'tools/helper.js');
    commit('fix: only unowned', 'tools/helper.js');
    const report = JSON.parse(cli('fixes', '--json', '--days', '10'));
    expect(report.fixCommits).toBe(2);
    expect(report.fixesAlsoTouchingUnowned).toBe(1);
    expect(report.featureAreas).toEqual([{ area: '(unowned)', count: 1 }, { area: ownerId, count: 1 }]);
    expect(cli('fixes')).toContain('Also touched shared or unowned files: 1');
  });
});
