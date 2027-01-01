import { describe, expect, it } from 'vitest';
import { agentSandbox, blenderReadinessSummary, classifyBlenderRun, taskNeedsBlender } from './blenderAgentReadiness.js';

const SENTINEL = 'PORTOS_BLENDER_READY 5.3.0\n';

describe('classifyBlenderRun', () => {
  it.each([
    ['success needs exit 0 and the sentinel', { code: 0, stdout: `Blender 5.3.0\n${SENTINEL}` }, { outcome: 'ready', version: '5.3.0' }],
    ['a version banner alone is not success', { code: 0, stdout: 'Blender 5.3.0\n' }, { outcome: 'sentinel-missing', version: null }],
    ['a sentinel inside other text is not success', { code: 0, stdout: `echo ${SENTINEL}` }, { outcome: 'sentinel-missing' }],
    ['a sandbox reports a child signal as an exit code', { code: 139, stdout: '' }, { outcome: 'crashed', exitCode: 139, signal: 'SIGSEGV' }],
    ['a direct crash', { code: null, signal: 'SIGABRT', stdout: '' }, { outcome: 'crashed', exitCode: null, signal: 'SIGABRT' }],
    ['a crash after the sentinel', { code: 139, stdout: SENTINEL }, { outcome: 'crashed' }],
    ['a plain failure', { code: 1, stdout: '' }, { outcome: 'exited', exitCode: 1, signal: null }],
    ['a timeout', { code: -1, timedOut: true, stdout: SENTINEL }, { outcome: 'timed-out', exitCode: null }],
    ['a cancellation', { code: -1, aborted: true, stdout: '' }, { outcome: 'canceled' }],
    ['a command that never started', { code: -1, error: 'spawn ENOENT', stdout: '' }, { outcome: 'launch-failed' }],
  ])('%s', (_name, run, expected) => {
    expect(classifyBlenderRun(run)).toMatchObject(expected);
  });
});

describe('agentSandbox', () => {
  it.each([
    ['codex', ['--sandbox', 'workspace-write', '-a', 'never'], { mode: 'workspace-write', forward: [] }],
    ['/opt/tools/codex', ['-s=read-only'], { mode: 'read-only', forward: [] }],
    ['codex', ['-c', 'sandbox_mode="read-only"', '-c', 'model="example"'], { mode: 'read-only', forward: [] }],
    ['codex', ['-s', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true', '-c', 'model_provider="example"', '--profile', 'work'],
      { mode: 'workspace-write', forward: ['-c', 'sandbox_workspace_write.network_access=true', '-p', 'work'] }],
    ['codex', ['-a', 'never'], { mode: 'config', forward: [] }],
    ['codex', ['--sandbox', 'danger-full-access'], { mode: 'none', forward: [] }],
    ['codex', ['-s', 'read-only', '--dangerously-bypass-approvals-and-sandbox'], { mode: 'none', forward: [] }],
    ['codex', ['--sandbox', 'something-new'], { mode: 'unknown', forward: [] }],
    ['claude', ['--dangerously-skip-permissions'], { mode: 'none', forward: [] }],
    ['opencode', ['--sandbox'], { mode: 'unknown', forward: [] }],
    ['cursor-agent', [], { mode: 'unknown', forward: [] }],
    [null, [], { mode: 'unknown', forward: [] }],
  ])('%s %j', (command, args, expected) => {
    expect(agentSandbox(command, args)).toEqual(expected);
  });
});

describe('taskNeedsBlender', () => {
  const task = (over = {}, metadata = {}) => ({ id: 'task-example', description: 'Example', ...over, metadata });
  it.each([
    [task({}, { analysisType: 'cast-metahuman-build' }), true],
    [task({}, { needsBlender: 'true' }), true],
    [task({}, { prompt: 'Skill: portos-blender-model (read it first)' }), true],
    [task({}, { context: 'GET /api/blender-models/bmodel-00000000-0000-4000-8000-000000000000' }), true],
    [task({ description: 'Fix the Blender wording on the settings page' }), false],
    [task({}, { needsBlender: true, executionProfile: 'public-review' }), false],
  ])('%j', (value, expected) => {
    expect(taskNeedsBlender(value)).toBe(expected);
  });
});

it('says which side is at fault', () => {
  const route = { harness: 'codex', mode: 'workspace-write' };
  const healthy = { outcome: 'ready', version: '5.2.3' };
  expect(blenderReadinessSummary({ status: 'incompatible', outcome: 'crashed', signal: 'SIGSEGV', exitCode: 139, route, host: healthy }))
    .toBe("Blender 5.2.3 works on this computer but crashed at startup (SIGSEGV, exit 139) in codex's workspace-write sandbox. This is an execution-context incompatibility, not a broken Blender install.");
  expect(blenderReadinessSummary({ status: 'unavailable', outcome: 'exited', exitCode: 1, signal: null, route, host: { outcome: 'exited', version: null } }))
    .toBe('Blender exited at startup with code 1 on this computer, outside any agent sandbox.');
  expect(blenderReadinessSummary({ status: 'unavailable', outcome: 'not-installed', route, host: { outcome: 'not-installed', version: null } }))
    .toBe('Blender was not found on this computer.');
});
