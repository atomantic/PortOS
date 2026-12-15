import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pinPlatform } from '../lib/testHelper.js';
import { commandExists } from '../lib/commandExists.js';
import { runStreamingCommand } from '../lib/streamingSpawn.js';
import { installBackend, upgradeBackend } from './localLlmBackendInstall.js';

vi.mock('../lib/commandExists.js', () => ({ commandExists: vi.fn() }));
vi.mock('../lib/streamingSpawn.js', () => ({ runStreamingCommand: vi.fn() }));
vi.mock('./nodeRuntime.js', () => ({ assertIdleUnlessAcknowledged: vi.fn(async () => {}) }));

describe('local LLM backend installer', () => {
  let restorePlatform;
  beforeEach(() => {
    commandExists.mockReset().mockResolvedValue(true);
    runStreamingCommand.mockReset().mockResolvedValue({ success: true });
  });

  afterEach(() => restorePlatform?.());

  it('installs the LM Studio cask and forwards command output as progress', async () => {
    restorePlatform = pinPlatform('darwin');
    runStreamingCommand.mockImplementationOnce(async (_command, _args, onLine) => {
      onLine('Installing cask');
      return { success: true };
    });
    const progress = vi.fn();

    await expect(installBackend('lmstudio', progress)).resolves.toMatchObject({ success: true, backend: 'lmstudio' });
    expect(runStreamingCommand).toHaveBeenCalledExactlyOnceWith(
      'brew', ['install', '--cask', 'lm-studio'], expect.any(Function),
      expect.objectContaining({ inheritEnv: false, timeoutMs: 30 * 60 * 1000 }),
    );
    expect(progress).toHaveBeenCalledWith({ event: 'start', message: 'Installing cask' });
  });

  it.each([true, false])('checks cask presence after a failed install (present: %s)', async (present) => {
    restorePlatform = pinPlatform('darwin');
    commandExists.mockResolvedValueOnce(true).mockResolvedValueOnce(present);
    runStreamingCommand.mockResolvedValueOnce({ success: false, error: 'brew exited with code 1' });

    const result = await installBackend('lmstudio');

    expect(commandExists).toHaveBeenLastCalledWith('brew', ['list', '--cask', '--versions', 'lm-studio'], expect.any(Object));
    expect(result.success).toBe(present);
    if (!present) expect(result.error).toBe('Homebrew install failed: brew exited with code 1');
  });

  it('releases a failed upgrade so it can refresh and upgrade the cask on retry', async () => {
    restorePlatform = pinPlatform('darwin');
    runStreamingCommand.mockResolvedValueOnce({ success: false, error: 'metadata unavailable' });

    await expect(upgradeBackend('lmstudio')).resolves.toEqual({
      success: false, error: 'Homebrew refresh failed: metadata unavailable',
    });
    expect(runStreamingCommand).toHaveBeenCalledTimes(1);
    await expect(upgradeBackend('lmstudio')).resolves.toMatchObject({ success: true, backend: 'lmstudio' });
    expect(runStreamingCommand.mock.calls.map(([command, args]) => [command, args])).toEqual([
      ['brew', ['update']],
      ['brew', ['update']],
      ['brew', ['upgrade', '--cask', 'lm-studio']],
    ]);
  });

  it.each([
    ['install', installBackend],
    ['upgrade', upgradeBackend],
  ])('uses the bundled Ollama script for Linux %s', async (_name, operation) => {
    restorePlatform = pinPlatform('linux');

    await expect(operation('ollama')).resolves.toMatchObject({ success: true, backend: 'ollama' });
    expect(runStreamingCommand).toHaveBeenCalledExactlyOnceWith(
      'bash', [expect.stringMatching(/[/\\\\]scripts[/\\\\]install-ollama\.sh$/)], expect.any(Function), expect.any(Object),
    );
  });

  it('rejects unknown backends and skips automatic install and upgrade on Windows', async () => {
    restorePlatform = pinPlatform('win32');

    await expect(installBackend('unknown')).resolves.toEqual({ success: false, error: 'Unknown backend: unknown' });
    await expect(installBackend('ollama')).resolves.toMatchObject({ success: false, error: expect.stringContaining('Automatic install') });
    await expect(upgradeBackend('ollama')).resolves.toMatchObject({ success: false, error: expect.stringContaining('Automatic upgrade') });
    expect(commandExists).not.toHaveBeenCalled();
    expect(runStreamingCommand).not.toHaveBeenCalled();
  });
});
