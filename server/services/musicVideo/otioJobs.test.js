import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CANCEL_ALREADY_TERMINAL } from '../../lib/cancelResponse.js';

const state = vi.hoisted(() => ({ plan: null, writeOtioPackage: null, signalSeen: false }));
vi.mock('./requireProject.js', () => ({ requireProject: async (id) => ({ id }) }));
vi.mock('./otioPlan.js', () => ({
  inspectOtioPlan: vi.fn(async () => state.plan),
  assertOtioSourcesCurrent: vi.fn(async () => {}),
}));
vi.mock('./otioPackage.js', () => ({ writeOtioPackage: (...args) => state.writeOtioPackage(...args) }));

const { startOtioExport, attachOtioExport, cancelOtioExport, acquireOtioDownload } = await import('./otioJobs.js');

const stream = () => {
  const frames = [];
  return { frames, res: { writeHead: vi.fn(), write: (m) => frames.push(JSON.parse(m.replace(/^data: /, ''))), end: vi.fn(), req: { on: vi.fn() } } };
};
// The job makes a real temp dir before it writes, so wait on what the test asserts.
const settle = (ready = () => true) => vi.waitFor(() => expect(Boolean(ready())).toBe(true));

// Finished exports keep their temp dir until the download expires; give them a test-owned root.
const realTmp = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
let testTmp;
beforeAll(() => {
  testTmp = mkdtempSync(join(tmpdir(), 'otio-jobs-test-'));
  Object.assign(process.env, { TMPDIR: testTmp, TMP: testTmp, TEMP: testTmp });
});
afterAll(() => {
  for (const [key, value] of Object.entries(realTmp)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  rmSync(testTmp, { recursive: true, force: true });
});

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  state.plan = { inspection: 'insp', files: [], report: { blocking: [] } };
  state.writeOtioPackage = async () => {};
  state.signalSeen = false;
});

describe('editable cut export job', () => {
  it('refuses a second export for the project with its 409, and frees the slot when it finishes', async () => {
    let release;
    state.writeOtioPackage = () => new Promise((resolve) => { release = resolve; });
    const { jobId } = await startOtioExport('p-busy', 'insp');
    await expect(startOtioExport('p-busy', 'insp')).rejects.toMatchObject({ status: 409, code: 'OTIO_EXPORT_IN_PROGRESS' });
    await settle(() => release);
    release();
    await settle(() => { try { acquireOtioDownload('p-busy', jobId).release(); return true; } catch { return false; } });
    const next = await startOtioExport('p-busy', 'insp');
    expect(next.jobId).not.toBe(jobId);
    cancelOtioExport('p-busy', next.jobId);
  });

  it('frees the slot when preflight is stale or blocked', async () => {
    await expect(startOtioExport('p-stale', 'other')).rejects.toMatchObject({ status: 409, code: 'OTIO_PREFLIGHT_CHANGED' });
    state.plan = { inspection: 'insp', files: [], report: { blocking: ['Missing media.'] } };
    await expect(startOtioExport('p-stale', 'insp')).rejects.toMatchObject({ status: 422, code: 'OTIO_PREFLIGHT_BLOCKED' });
    state.plan = { inspection: 'insp', files: [], report: { blocking: [] } };
    await expect(startOtioExport('p-stale', 'insp')).resolves.toHaveProperty('jobId');
  });

  it('a finished export keeps its job for the download and ends its stream', async () => {
    const { jobId } = await startOtioExport('p-done', 'insp');
    await settle(() => { try { return acquireOtioDownload('p-done', jobId).release() ?? true; } catch { return false; } });
    const { frames, res } = stream();
    attachOtioExport('p-done', jobId, res);
    expect(frames).toEqual([{ type: 'complete' }]);
    expect(res.end).toHaveBeenCalled();
    const download = acquireOtioDownload('p-done', jobId);
    expect(download.path).toMatch(/editable-cut\.zip$/);
    download.release();
    expect(cancelOtioExport('p-done', jobId)).toBe(CANCEL_ALREADY_TERMINAL);
  });

  it('a cancel while running ends in one canceled frame', async () => {
    state.writeOtioPackage = (_plan, _archive, _dir, { signal }) => { state.signalSeen = true; return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))); };
    const { jobId } = await startOtioExport('p-cancel', 'insp');
    const { frames, res } = stream();
    attachOtioExport('p-cancel', jobId, res);
    await settle(() => state.signalSeen);
    expect(cancelOtioExport('p-cancel', jobId)).toEqual({ ok: true });
    // A repeat before the job settles is answered as already cancelled.
    expect(cancelOtioExport('p-cancel', jobId)).toBe(CANCEL_ALREADY_TERMINAL);
    await settle(() => frames.length);
    expect(frames).toEqual([{ type: 'canceled' }]);
    expect(res.end).toHaveBeenCalled();
    expect(() => acquireOtioDownload('p-cancel', jobId)).toThrow(expect.objectContaining({ code: 'OTIO_NOT_READY' }));
  });

  it('a failure says what the director can act on and never leaks the raw error', async () => {
    state.writeOtioPackage = async () => { throw Object.assign(new Error('/private/path exploded'), { code: 'EIO' }); };
    const { jobId } = await startOtioExport('p-fail', 'insp');
    const { frames, res } = stream();
    attachOtioExport('p-fail', jobId, res);
    await settle(() => frames.length);
    expect(frames).toEqual([{ type: 'error', error: 'Could not prepare the editable cut. Check that its local media still plays and try again.' }]);
    state.writeOtioPackage = async () => { throw Object.assign(new Error('disk'), { code: 'ENOSPC' }); };
    const full = await startOtioExport('p-fail', 'insp');
    const second = stream();
    attachOtioExport('p-fail', full.jobId, second.res);
    await settle(() => second.frames.length);
    expect(second.frames).toEqual([{ type: 'error', error: 'The export disk is full. Free space and try again.' }]);
  });

  it('reports an unknown job as expired', () => {
    expect(() => cancelOtioExport('p-x', 'nope')).toThrow(expect.objectContaining({ status: 404 }));
  });
});
