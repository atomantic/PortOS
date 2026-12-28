import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Replace the disk + state + config deps so the spooler's batching/spooling
// wiring can be asserted in isolation. Tiny caps trip the truncation paths
// without pushing MB through the pipeline.
vi.mock('node:fs/promises', () => ({
  appendFile: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../lib/fileCore.js', async (original) => ({
  ...await original(),
  atomicWrite: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../lib/backupSnapshotBoundary.js', () => ({
  withBackupAssetPublication: vi.fn((work) => work()),
}));

vi.mock('../cos/cosAgentLifecycle.js', () => ({
  appendAgentOutputLines: vi.fn().mockResolvedValue(undefined),
  updateAgent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../lib/tuiHandshake.js', () => ({
  OUTPUT_BUFFER_HEADROOM: 100,
  OUTPUT_BUFFER_CAP: 50,
  RAW_SPOOL_MAX_BYTES: 100,
}));

import { appendFile } from 'node:fs/promises';
import { atomicWrite } from '../../lib/fileCore.js';
import { appendAgentOutputLines, updateAgent } from '../cos/cosAgentLifecycle.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { createOutputSpooler, createTranscriptWriteReporter } from './outputSpooler.js';

const OUTPUT_FILE = '/tmp/agent/output.txt';
const RAW_FILE = '/tmp/agent/raw.txt';

const makeSpooler = () => createOutputSpooler({ agentId: 'agent-1', outputFile: OUTPUT_FILE, rawFile: RAW_FILE });

describe('createOutputSpooler', () => {
  let warnSpy;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    warnSpy.mockRestore();
  });

  it('appendLine flushes to output.txt AND the agent state stream on drain', async () => {
    const s = makeSpooler();
    s.appendLine('hello world');
    await s.drainLines();

    expect(appendAgentOutputLines).toHaveBeenCalledWith('agent-1', ['hello world']);
    expect(appendFile).toHaveBeenCalledWith(OUTPUT_FILE, 'hello world\n');
    expect(s.getOutputBuffer()).toBe('hello world\n');
  });

  it('dedupes an immediately-repeated line and ignores blank lines', async () => {
    const s = makeSpooler();
    s.appendLine('same');
    s.appendLine('same');   // consecutive duplicate → dropped
    s.appendLine('   ');    // blank after trim → dropped
    s.appendLine('next');
    await s.drainLines();

    expect(appendAgentOutputLines).toHaveBeenCalledWith('agent-1', ['same', 'next']);
    expect(s.getOutputBuffer()).toBe('same\nnext\n');
  });

  it('warns once and flags metadata when the output buffer overflows HEADROOM', async () => {
    const s = makeSpooler();
    s.appendLine('x'.repeat(200)); // > HEADROOM (100) → truncate to CAP (50)
    s.appendLine('y'.repeat(200)); // trips again, but warn/metadata fire only once

    const warns = warnSpy.mock.calls.filter(a => String(a[0]).includes('parsed-output buffer exceeded'));
    expect(warns).toHaveLength(1);
    const metaCalls = vi.mocked(updateAgent).mock.calls.filter(([, p]) => p?.metadata?.outputBufferTruncated === true);
    expect(metaCalls).toHaveLength(1);
    // Buffer is kept at the CAP tail, never unbounded.
    expect(s.getOutputBuffer().length).toBeLessThanOrEqual(50);
  });

  it('pushRaw appends raw chunks to raw.txt on drain', async () => {
    const s = makeSpooler();
    s.pushRaw('abc');
    await s.drainRaw();
    expect(appendFile).toHaveBeenCalledWith(RAW_FILE, 'abc');
  });

  it('batches a sustained raw stream once per five seconds while status stays responsive', async () => {
    const s = makeSpooler();
    for (let tick = 0; tick < 40; tick++) {
      s.pushRaw(`${tick % 10}`);
      if (tick === 0) s.appendLine('running');
      await vi.advanceTimersByTimeAsync(250);
      if (tick === 0) {
        expect(appendAgentOutputLines).toHaveBeenCalledWith('agent-1', ['running']);
        expect(appendFile).not.toHaveBeenCalledWith(RAW_FILE, expect.anything());
      }
    }
    expect(vi.mocked(appendFile).mock.calls.filter(([path]) => path === RAW_FILE))
      .toEqual([[RAW_FILE, '01234567890123456789'], [RAW_FILE, '01234567890123456789']]);
  });

  it('drains raw output immediately and includes chunks arriving during an in-flight append', async () => {
    const s = makeSpooler();
    let finishAppend;
    vi.mocked(appendFile).mockImplementationOnce(() => new Promise(resolve => { finishAppend = resolve; }));
    s.pushRaw('first');
    await vi.advanceTimersByTimeAsync(5000);
    s.pushRaw('tail');
    let drained = false;
    const drain = s.drainRaw().then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    finishAppend();
    await drain;
    expect(vi.mocked(appendFile).mock.calls.filter(([path]) => path === RAW_FILE))
      .toEqual([[RAW_FILE, 'first'], [RAW_FILE, 'tail']]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(vi.mocked(appendFile).mock.calls.filter(([path]) => path === RAW_FILE)).toHaveLength(2);
  });

  it.each([
    ['parsed line', 'appendLine', OUTPUT_FILE, 250, ['first\n', 'second\n']],
    ['raw chunk', 'pushRaw', RAW_FILE, 5000, ['first', 'second']],
  ])('saves a %s added during a write without further output', async (_kind, add, file, windowMs, written) => {
    const s = makeSpooler();
    let finishAppend;
    vi.mocked(appendFile).mockImplementationOnce(() => new Promise(resolve => { finishAppend = resolve; }));
    s[add]('first');
    await vi.advanceTimersByTimeAsync(windowMs);
    s[add]('second');
    finishAppend();
    await vi.advanceTimersByTimeAsync(windowMs);
    expect(vi.mocked(appendFile).mock.calls.filter(([path]) => path === file).map(([, data]) => data)).toEqual(written);
  });

  it('atomically replaces the raw spool once it crosses the cap, warning + flagging once', async () => {
    const s = makeSpooler();
    s.pushRaw('a'.repeat(80)); // under cap (100) → appendFile
    await s.drainRaw();
    s.pushRaw('b'.repeat(80)); // 80 + 80 = 160 > cap → replace the spool
    await s.drainRaw();

    expect(atomicWrite).toHaveBeenCalledExactlyOnceWith(RAW_FILE, 'b'.repeat(80), { createParent: false });

    const warns = warnSpy.mock.calls.filter(a => String(a[0]).includes('raw PTY spool reached'));
    expect(warns).toHaveLength(1);
    const metaCalls = vi.mocked(updateAgent).mock.calls.filter(([, p]) => p?.metadata?.rawSpoolTruncated === true);
    expect(metaCalls).toHaveLength(1);
  });

  it('drainLines / drainRaw are no-ops when nothing is pending', async () => {
    const s = makeSpooler();
    await s.drainLines();
    await s.drainRaw();
    expect(appendFile).not.toHaveBeenCalled();
    expect(appendAgentOutputLines).not.toHaveBeenCalled();
  });

  it('reports output.txt write failures once per file', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = makeSpooler();
    const err = new Error('ENOSPC: no space');
    err.code = 'ENOSPC';
    vi.mocked(appendFile).mockRejectedValueOnce(err);

    s.appendLine('line 1');
    await s.drainLines();

    // First failure should be logged
    const logs = errorSpy.mock.calls.filter(([msg]) => msg.includes('output.txt write failed'));
    expect(logs).toHaveLength(1);
    expect(logs[0][0]).toContain('ENOSPC');

    // Metadata should be updated
    const metaCalls = vi.mocked(updateAgent).mock.calls.filter(
      ([, p]) => p?.metadata?.transcriptWriteFailed?.file === 'output.txt'
    );
    expect(metaCalls).toHaveLength(1);

    errorSpy.mockRestore();
  });

  it('reports raw.txt write failures once per file', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = makeSpooler();
    const err = new Error('EACCES: permission denied');
    err.code = 'EACCES';
    vi.mocked(appendFile).mockRejectedValueOnce(err);

    s.pushRaw('chunk 1');
    await s.drainRaw();

    // First failure should be logged
    const logs = errorSpy.mock.calls.filter(([msg]) => msg.includes('raw.txt write failed'));
    expect(logs).toHaveLength(1);
    expect(logs[0][0]).toContain('EACCES');

    errorSpy.mockRestore();
  });
});

describe('createOutputSpooler — run directory removed under the spool', () => {
  let errorSpy;
  let logSpy;
  const enoent = () => Object.assign(new Error("ENOENT: no such file or directory, open '/tmp/agent/raw.txt'"), { code: 'ENOENT' });
  const transcriptFlags = () => vi.mocked(updateAgent).mock.calls.filter(([, p]) => p?.metadata?.transcriptWriteFailed);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    errorSpy.mockRestore();
    logSpy.mockRestore();
  });

  it('still logs and flags ENOENT while the run is live (no final drain yet)', async () => {
    const s = makeSpooler();
    vi.mocked(appendFile).mockRejectedValueOnce(enoent());

    s.pushRaw('chunk');
    await vi.advanceTimersByTimeAsync(5000);

    expect(errorSpy.mock.calls.filter(([m]) => String(m).includes('raw.txt write failed (ENOENT)'))).toHaveLength(1);
    expect(transcriptFlags()).toHaveLength(1);
  });

  it('treats a straggler flush that hits a removed directory after the final drain as benign', async () => {
    const s = makeSpooler();
    s.pushRaw('before');
    await s.drainRaw();
    expect(appendFile).toHaveBeenCalledWith(RAW_FILE, 'before');

    // The completion path archived the directory; a late chunk now cannot land.
    vi.mocked(appendFile).mockRejectedValueOnce(enoent());
    s.pushRaw('late');
    await vi.advanceTimersByTimeAsync(5000);

    expect(errorSpy).not.toHaveBeenCalled();
    expect(transcriptFlags()).toHaveLength(0);
  });

  it('does not let the debounce timer start a second flush while a drain is writing', async () => {
    const s = makeSpooler();
    let finishAppend;
    vi.mocked(appendFile).mockImplementationOnce(() => new Promise((resolve) => { finishAppend = resolve; }));

    s.pushRaw('a');
    let drained = false;
    const drain = s.drainRaw().then(() => { drained = true; });
    await vi.advanceTimersByTimeAsync(5000);
    s.pushRaw('b'); // arrives mid-drain; the drain, not the timer, must write it
    await vi.advanceTimersByTimeAsync(5000);

    expect(appendFile).toHaveBeenCalledTimes(1);
    expect(drained).toBe(false);

    finishAppend();
    await drain;
    expect(appendFile).toHaveBeenCalledTimes(2);
    expect(appendFile).toHaveBeenLastCalledWith(RAW_FILE, 'b');
  });
});

describe('createOutputSpooler — force-kill flushOutput', () => {
  let warnSpy;

  beforeEach(() => {
    vi.clearAllMocks();
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it('writes waiting raw and parsed output before the kill completes the run', async () => {
    const s = makeSpooler();
    s.appendLine('last status line');
    s.pushRaw('last raw bytes');

    await s.flushOutput();

    expect(appendAgentOutputLines).toHaveBeenCalledWith('agent-1', ['last status line']);
    expect(appendFile).toHaveBeenCalledWith(OUTPUT_FILE, 'last status line\n');
    expect(appendFile).toHaveBeenCalledWith(RAW_FILE, 'last raw bytes');
  });

  it('logs a refused drain and still drains the raw pipeline', async () => {
    const s = makeSpooler();
    s.appendLine('status');
    s.pushRaw('raw tail');
    vi.mocked(withBackupAssetPublication).mockImplementationOnce(() => Promise.reject(new Error('BACKUP_SNAPSHOT_BUSY')));

    await expect(s.flushOutput()).resolves.toBeUndefined();

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('parsed output drain failed for agent-1 during force kill: BACKUP_SNAPSHOT_BUSY'));
    expect(appendFile).toHaveBeenCalledWith(RAW_FILE, 'raw tail');
  });
});

describe('createTranscriptWriteReporter', () => {
  let errorSpy;

  beforeEach(() => {
    vi.clearAllMocks();
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  it('logs the first failure for a file with error code and message', async () => {
    const reporter = createTranscriptWriteReporter({ agentId: 'agent-1' });
    const err = new Error('ENOSPC: no space left on device');
    err.code = 'ENOSPC';

    reporter.report('output.txt', err);

    expect(errorSpy).toHaveBeenCalledWith(
      '❌ agent agent-1 output.txt write failed (ENOSPC): ENOSPC: no space left on device'
    );
    expect(vi.mocked(updateAgent)).toHaveBeenCalledWith('agent-1', {
      metadata: { transcriptWriteFailed: { file: 'output.txt', code: 'ENOSPC' } },
    });
  });

  it('logs fallback to error string when err.code is undefined', async () => {
    const reporter = createTranscriptWriteReporter({ agentId: 'agent-1' });
    const err = new Error('unknown failure');

    reporter.report('output.txt', err);

    expect(errorSpy).toHaveBeenCalledWith(
      '❌ agent agent-1 output.txt write failed (error): unknown failure'
    );
    expect(vi.mocked(updateAgent)).toHaveBeenCalledWith('agent-1', {
      metadata: { transcriptWriteFailed: { file: 'output.txt', code: 'unknown' } },
    });
  });

  it('logs only once per file — subsequent failures on the same file are silent', async () => {
    const reporter = createTranscriptWriteReporter({ agentId: 'agent-1' });
    const err = new Error('disk full');
    err.code = 'ENOSPC';

    reporter.report('output.txt', err);
    reporter.report('output.txt', err);
    reporter.report('output.txt', err);

    const logs = errorSpy.mock.calls.filter(([msg]) => msg.includes('output.txt write failed'));
    expect(logs).toHaveLength(1);
    expect(vi.mocked(updateAgent)).toHaveBeenCalledTimes(1);
  });

  it('reports different files independently', async () => {
    const reporter = createTranscriptWriteReporter({ agentId: 'agent-1' });
    const err = new Error('disk full');
    err.code = 'ENOSPC';

    reporter.report('output.txt', err);
    reporter.report('raw.txt', err);
    reporter.report('state', err);

    const logs = errorSpy.mock.calls.filter(([msg]) => msg.includes('write failed'));
    expect(logs).toHaveLength(3);
    expect(vi.mocked(updateAgent)).toHaveBeenCalledTimes(3);
  });

  it('handles state append failures', async () => {
    const reporter = createTranscriptWriteReporter({ agentId: 'agent-1' });
    const err = new Error('state write failed');
    err.code = 'EIO';

    reporter.report('state', err);

    expect(errorSpy).toHaveBeenCalledWith(
      '❌ agent agent-1 state write failed (EIO): state write failed'
    );
  });
});
