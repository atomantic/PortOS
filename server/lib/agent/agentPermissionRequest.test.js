import { describe, expect, it } from 'vitest';
import { describePermissionRequest, permissionDenial } from './agentPermissionRequest.js';
import { DECLINE_FILE_EDIT_EXCEPTION } from './agentDeclineException.js';
import { TOOL_PERMISSION_NUDGE_TEXT } from '../tuiSignalGates.js';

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

describe('the file-edit exception in decline texts', () => {
  it('rides in the declines that are not the operator\'s own answer', () => {
    expect(TOOL_PERMISSION_NUDGE_TEXT).toContain(DECLINE_FILE_EDIT_EXCEPTION);
    for (const reason of ['expired', 'lapsed', 'applied', 'limit']) {
      expect(permissionDenial(reason).message).toContain(DECLINE_FILE_EDIT_EXCEPTION);
    }
  });

  it('is never offered after an operator deny, or on a repeat that may follow one', () => {
    for (const reason of ['denied', 'repeated']) {
      expect(permissionDenial(reason).message).not.toContain(DECLINE_FILE_EDIT_EXCEPTION);
      expect(permissionDenial(reason).message).toContain('Do not retry it');
    }
  });
});
