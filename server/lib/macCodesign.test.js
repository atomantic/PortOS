import { describe, expect, it, vi } from 'vitest';
import { promisify } from 'node:util';
import { CODESIGN_BIN, verifyMacAppSignature } from './macCodesign.js';

const TEAM = '68LWV4538W';
const BUNDLE = '/tmp/Blender.app';

function fakeRun({ verify = { success: true }, describe = { success: true, stderr: `TeamIdentifier=${TEAM}\n` } } = {}) {
  const run = vi.fn(async (_file, args) => (args[0] === '--verify' ? verify : describe));
  return run;
}

describe('verifyMacAppSignature', () => {
  it('accepts a bundle whose strict signature names the pinned team', async () => {
    const run = fakeRun();
    expect(await verifyMacAppSignature(BUNDLE, TEAM, { run })).toBeNull();
    expect(run).toHaveBeenNthCalledWith(1, CODESIGN_BIN, ['--verify', '--deep', '--strict', BUNDLE], 120_000);
    expect(run).toHaveBeenNthCalledWith(2, CODESIGN_BIN, ['-dv', '--verbose=2', BUNDLE], 30_000);
  });

  it('reads TeamIdentifier from stdout or a merged output stream', async () => {
    const run = fakeRun({ describe: { success: true, output: 'Authority=Blender\nTeamIdentifier=68LWV4538W' } });
    expect(await verifyMacAppSignature(BUNDLE, TEAM, { run })).toBeNull();
  });

  it('fails closed when deep verification fails and does not read the team', async () => {
    const run = fakeRun({ verify: { success: false, error: 'exit 3: a sealed resource is missing or invalid' } });
    expect(await verifyMacAppSignature(BUNDLE, TEAM, { run })).toMatch(/sealed resource is missing/);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('fails closed when the team is missing or different', async () => {
    const wrong = fakeRun({ describe: { success: true, stderr: 'TeamIdentifier=EVIL000000\n' } });
    expect(await verifyMacAppSignature(BUNDLE, TEAM, { run: wrong })).toBe('unexpected code-signing TeamIdentifier (EVIL000000)');
    const none = fakeRun({ describe: { success: true, stderr: 'Identifier=org.blenderfoundation.blender\n' } });
    expect(await verifyMacAppSignature(BUNDLE, TEAM, { run: none })).toBe('unexpected code-signing TeamIdentifier (none)');
  });

  it('fails closed when the display command fails or the inputs are empty', async () => {
    const run = fakeRun({ describe: { success: false, error: 'exit 1: code object is not signed' } });
    expect(await verifyMacAppSignature(BUNDLE, TEAM, { run })).toMatch(/not signed/);
    expect(await verifyMacAppSignature('', TEAM, { run })).toMatch(/missing bundle/);
    expect(await verifyMacAppSignature(BUNDLE, '', { run })).toMatch(/missing bundle/);
  });

  it('uses /usr/bin/codesign when no runner is injected', async () => {
    const execFile = (await import('./childProcess.js')).execFile;
    const original = execFile[promisify.custom];
    execFile[promisify.custom] = vi.fn(async (file, args) => {
      expect(file).toBe(CODESIGN_BIN);
      return args[0] === '--verify'
        ? { stdout: '', stderr: '' }
        : { stdout: '', stderr: `TeamIdentifier=${TEAM}\n` };
    });
    try {
      expect(await verifyMacAppSignature(BUNDLE, TEAM)).toBeNull();
      expect(execFile[promisify.custom]).toHaveBeenCalledTimes(2);
    } finally {
      execFile[promisify.custom] = original;
    }
  });
});
