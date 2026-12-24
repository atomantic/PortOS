import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.fn();
vi.mock('../../lib/childProcess.js', () => ({ spawn: (...args) => spawnMock(...args) }));
vi.mock('./githubAccounts.js', () => ({ listAccounts: vi.fn(async () => [{ id: 'acct-1', host: 'ghe.example.com' }]) }));

const { startGitHubSignIn, attachGitHubSignInClient, cancelGitHubSignIn } = await import('./githubSignIn.js');

const DEVICE_PROMPT = '\n! First copy your one-time code: ABCD-1234\nOpen this URL to continue in your web browser: https://github.com/login/device\n';

const fakeChild = () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn(() => { setImmediate(() => child.emit('close', null)); return true; });
  return child;
};

const attachFrames = (jobId) => {
  const frames = [];
  const res = { writeHead: vi.fn(), write: (msg) => frames.push(JSON.parse(msg.replace(/^data: /, ''))), end: vi.fn(), on: vi.fn() };
  expect(attachGitHubSignInClient(jobId, res)).toBe(true);
  return frames;
};

let child;
beforeEach(() => {
  child = fakeChild();
  spawnMock.mockReset().mockReturnValue(child);
});

describe('GitHub sign-in from the UI', () => {
  it('runs gh auth login --web without a browser or prompt, streams the code, and adopts a second request', async () => {
    vi.stubEnv('GH_TOKEN', 'example-env-token');
    const started = await startGitHubSignIn('GitHub.com');
    expect(started).toMatchObject({ host: 'github.com', adopted: false });
    const [cmd, args, options] = spawnMock.mock.calls[0];
    expect([cmd, ...args]).toEqual(['gh', 'auth', 'login', '--hostname', 'github.com', '--web']);
    expect(options.env).toMatchObject({ GH_BROWSER: 'true', GH_PROMPT_DISABLED: '1' });
    expect(options.env.GH_TOKEN).toBeUndefined();
    vi.unstubAllEnvs();

    const frames = attachFrames(started.jobId);
    child.stderr.emit('data', Buffer.from(DEVICE_PROMPT));
    expect(frames.at(-1)).toMatchObject({ type: 'device-code', host: 'github.com', code: 'ABCD-1234', url: 'https://github.com/login/device' });
    expect(await startGitHubSignIn('github.com')).toEqual({ jobId: started.jobId, host: 'github.com', adopted: true });
    expect(spawnMock).toHaveBeenCalledTimes(1);

    child.emit('close', 0);
    expect(frames.at(-1)).toMatchObject({ type: 'complete', host: 'github.com' });
  });

  it("signs in to a configured account's enterprise host and refuses any other host", async () => {
    await expect(startGitHubSignIn('elsewhere.example.com')).rejects.toMatchObject({ status: 404, code: 'GITHUB_HOST_UNKNOWN' });
    expect(spawnMock).not.toHaveBeenCalled();
    const started = await startGitHubSignIn('ghe.example.com');
    expect(spawnMock.mock.calls[0][1]).toEqual(['auth', 'login', '--hostname', 'ghe.example.com', '--web']);
    const frames = attachFrames(started.jobId);
    expect(cancelGitHubSignIn(started.jobId)).toEqual({ ok: true, canceled: true });
    await vi.waitFor(() => expect(frames.at(-1)).toMatchObject({ type: 'canceled' }));
  });

  it('reports a declined approval as an error frame with gh’s last line', async () => {
    const started = await startGitHubSignIn('github.com');
    const frames = attachFrames(started.jobId);
    child.stderr.emit('data', Buffer.from(`${DEVICE_PROMPT}error: access denied\n`));
    child.emit('close', 1);
    expect(frames.at(-1)).toEqual(expect.objectContaining({ type: 'error', error: 'error: access denied' }));
    expect(cancelGitHubSignIn('00000000-0000-4000-8000-000000000000')).toBeNull();
  });
});
