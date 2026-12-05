import { describe, expect, it, vi } from 'vitest';
import { verifyMacAppSignature } from './macCodesign.js';

const BUNDLE = '/tmp/Example.app';
const TEAM = 'TEAM123456';
const report = (lines, success = true) => (_cmd, _args, onLine) => {
  lines.forEach(onLine);
  return { success, error: success ? undefined : 'display failed' };
};

describe('verifyMacAppSignature', () => {
  it('verifies the bundle and pins the Apple certificate before accepting its team report', async () => {
    const run = vi.fn().mockResolvedValueOnce({ success: true }).mockImplementationOnce(report([`TeamIdentifier=${TEAM}`]));
    await expect(verifyMacAppSignature(BUNDLE, TEAM, { run })).resolves.toBeNull();
    expect(run).toHaveBeenNthCalledWith(1, '/usr/bin/codesign', [
      '--verify', '--deep', '--strict', '-R',
      `=anchor apple generic and certificate leaf[subject.OU] = "${TEAM}"`, BUNDLE,
    ], null, expect.objectContaining({ timeoutMs: 120_000 }));
    expect(run).toHaveBeenNthCalledWith(2, '/usr/bin/codesign', ['-dv', '--verbose=2', BUNDLE], expect.any(Function), expect.any(Object));
  });

  it('stops after failed strict verification', async () => {
    const run = vi.fn().mockResolvedValue({ success: false, error: 'invalid resource' });
    await expect(verifyMacAppSignature(BUNDLE, TEAM, { run })).resolves.toMatch(/invalid resource/);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each([
    { lines: [], success: true, error: /missing/ },
    { lines: ['TeamIdentifier=OTHER12345'], success: true, error: /OTHER12345/ },
    { lines: [`TeamIdentifier=${TEAM}`, 'TeamIdentifier=OTHER12345'], success: true, error: /ambiguous/ },
    { lines: [`TeamIdentifier=${TEAM}`], success: false, error: /display failed/ },
  ])('refuses a failed or untrusted display report ($lines, $success)', async ({ lines, success, error }) => {
    const run = vi.fn().mockResolvedValueOnce({ success: true }).mockImplementationOnce(report(lines, success));
    await expect(verifyMacAppSignature(BUNDLE, TEAM, { run })).resolves.toMatch(error);
  });
});
