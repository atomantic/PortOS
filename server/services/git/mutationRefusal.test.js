import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execGit } from '../../lib/execGit.js';
import { execGitMutation } from './mutationRefusal.js';

vi.mock('../../lib/execGit.js', () => ({ execGit: vi.fn() }));

const repo = '/example/project';
const run = () => execGitMutation(['push'], repo, 'GIT_PUSH_FAILED');

beforeEach(() => {
  vi.resetAllMocks();
});

describe('Git mutation refusals', () => {
  it('uses a bounded, single-line diagnostic and redacts remote URL credentials', async () => {
    execGit.mockResolvedValue({
      exitCode: 1,
      stdout: 'ignored',
      stderr: `\x1b[31merror:\x1b[0m failed to read https://user:fake-token@example.com/project\n  ${'x'.repeat(2048)}`
    });
    const error = await execGitMutation(['checkout', 'main'], repo, 'GIT_CHECKOUT_FAILED').catch(error => error);
    expect(error).toMatchObject({ status: 409, code: 'GIT_CHECKOUT_FAILED', exitCode: 1 });
    expect(error.message).toHaveLength(1024);
    expect(error.message).toMatch(/^error: failed to read https:\/\/\*\*\*@example\.com\/project x+$/);
    expect(execGit).toHaveBeenCalledWith(['checkout', 'main'], repo, { ignoreExitCode: true });
  });

  it('keeps the end of a refused push, where the reason is, with credentials redacted', async () => {
    execGit.mockResolvedValue({
      exitCode: 1,
      stdout: `${'x'.repeat(2048)}\n2 tests failed`,
      stderr: "error: failed to push some refs to 'https://user:fake-token@example.com/project'"
    });
    const { message } = await run().catch(error => error);
    expect(message).toHaveLength(1024);
    expect(message).toMatch(/^x+ 2 tests failed error: failed to push some refs to 'https:\/\/\*\*\*@example\.com\/project'$/);
  });

  it('uses the exit code when Git emitted no diagnostic', async () => {
    execGit.mockResolvedValue({ exitCode: 2, stderr: '', stdout: ' ' });
    await expect(run()).rejects.toMatchObject({ status: 409, code: 'GIT_PUSH_FAILED', message: 'git exited with code 2' });
  });

  it.each(['GIT_TIMEOUT', 'ABORT_ERR', 'GIT_OUTPUT_LIMIT'])('propagates a %s process rejection unchanged', async code => {
    const error = Object.assign(new Error('process failed'), { code, settlement: 'held' });
    execGit.mockRejectedValue(error);
    await expect(run()).rejects.toBe(error);
  });

  it('keeps an externally signalled command as a cancellation', async () => {
    execGit.mockResolvedValue({ exitCode: null, stdout: '', stderr: '', signal: 'SIGTERM', terminated: true });
    await expect(run()).rejects.toMatchObject({
      name: 'AbortError', message: 'git command cancelled by SIGTERM', signal: 'SIGTERM', terminated: true
    });
  });
});
