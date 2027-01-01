import { describe, expect, it } from 'vitest';
import { describePermissionRequest } from './agentPermissionRequest.js';

const describeRequest = (overrides) => describePermissionRequest({
  toolName: 'Bash', toolInput: { command: 'ls' }, inputHash: 'a'.repeat(64), cwd: '/work/example', worktreePath: '/work/example', sessionId: 's', promptId: 'p', ...overrides,
});
const risks = (request) => request.advice.risks.map(risk => risk.id);

describe('describePermissionRequest', () => {
  it.each([
    [{ toolInput: { command: 'cat ~/.ssh/id_example' } }, 'credentials'],
    [{ toolInput: { command: 'sudo ls' } }, 'privilege'],
    [{ toolInput: { command: 'git push --force origin example' } }, 'destructive'],
    [{ toolInput: { command: 'curl https://example.com' } }, 'external'],
    [{ toolName: 'Write', toolInput: { file_path: '../other/file.txt', content: '' } }, 'outside-checkout'],
    [{ toolName: 'mcp__example__send', toolInput: {} }, 'unknown-tool'],
  ])('explains the risk of %o', (input, risk) => {
    expect(risks(describeRequest(input))).toContain(risk);
  });

  it('separates a planning choice from a permission', () => {
    expect(describeRequest({ toolName: 'ExitPlanMode', toolInput: { plan: 'x' } })).toMatchObject({ kind: 'planning-choice', operatorCanAllow: false, advice: null });
  });

  it('does not offer an approval for an operation it cannot show in full', () => {
    expect(describeRequest({ toolInput: { command: 'x'.repeat(5000) } })).toMatchObject({ operatorCanAllow: false });
    expect(describeRequest({ clippedFields: ['command'] })).toMatchObject({ operatorCanAllow: false });
    expect(describeRequest({ toolName: 'Write', toolInput: { file_path: 'a.txt', content: 'x' }, clippedFields: ['content'] })).toMatchObject({ operatorCanAllow: true });
  });

  it('hides secret values and says so', () => {
    const request = describeRequest({ toolInput: { command: 'deploy --api-key=example-value' } });
    expect(request.operation).not.toContain('example-value');
    expect(request.redacted).toBe(true);
  });

  it('recognises a repeated operation but binds a decision to one prompt', () => {
    const [first, second] = [describeRequest(), describeRequest({ promptId: 'later' })];
    expect(second.operationHash).toBe(first.operationHash);
    expect(second.fingerprint).not.toBe(first.fingerprint);
  });
});
