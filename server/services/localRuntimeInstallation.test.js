import { describe, expect, it, vi } from 'vitest';
import { detectRuntimeInstallation } from './localRuntimeInstallation.js';

const slotstream = vi.hoisted(() => ({ resolve: vi.fn() }));
vi.mock('./slotstreamServerManager.js', async (importOriginal) => ({
  ...await importOriginal(),
  resolveSlotstreamBinary: slotstream.resolve,
}));
const lmStudio = vi.hoisted(() => ({ resolve: vi.fn(), isAppInstalled: vi.fn(() => false) }));
vi.mock('./lmStudioManager.js', async (importOriginal) => ({
  ...await importOriginal(),
  resolveLmsBinary: lmStudio.resolve,
  isAppInstalled: lmStudio.isAppInstalled,
}));

describe('detectRuntimeInstallation', () => {
  it('routes Slotstream resolution through the caller command cache', async () => {
    slotstream.resolve.mockReturnValue('/example/.slotstream/bin/slotstream');
    const findCommand = vi.fn((command, resolve) => {
      expect(command).toBe('slotstream');
      return resolve();
    });

    await expect(detectRuntimeInstallation('slotstream', { findCommand })).resolves.toBe('managed');
    expect(findCommand).toHaveBeenCalledOnce();
    expect(slotstream.resolve).toHaveBeenCalledOnce();
    slotstream.resolve.mockReset();
  });

  it('detects LM Studio CLI via resolveLmsBinary even when lms is only under ~/.lmstudio/bin', async () => {
    lmStudio.resolve.mockReturnValue('/example/.lmstudio/bin/lms');
    const findCommand = vi.fn((command, resolve) => {
      expect(command).toBe('lms');
      return resolve();
    });

    await expect(detectRuntimeInstallation('lmstudio', { findCommand })).resolves.toBe('path');
    expect(findCommand).toHaveBeenCalledOnce();
    expect(lmStudio.resolve).toHaveBeenCalledOnce();
    lmStudio.resolve.mockReset();
  });
});
