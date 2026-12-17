import express from '../lib/http/index.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { startLoopbackServer, closeLoopbackServer } from '../lib/testHelper.js';
import { activeVideoModelDownloads, cancelVideoModelDownload, watchVideoModelDownload } from './videoGen/modelDownloads.js';
import { verifyPinnedHfCache } from './hfPinnedCache.js';

vi.mock('./hfPinnedCache.js', () => ({ verifyPinnedHfCache: vi.fn() }));

// startHfDownloadStream's cache short-circuit (`if (existing.cached) continue`)
// must be bypassable via `force` — otherwise a repair that deleted one shard of
// a multi-file repo (leaving the rest cached) would skip the re-download and
// never pull the deleted shard back. Mock the IO-bound cache inspect + HF fetch
// so the pure stream-control logic is exercised in isolation.

vi.mock('../lib/hfCache.js', async (importOriginal) => ({
  ...(await importOriginal()),
  inspectModelCache: vi.fn(async () => ({ cached: true, sizeBytes: 100, snapshotPath: '/snap' })),
  findCachedRepoFile: vi.fn(async () => null),
}));

vi.mock('./hfDownload.js', () => ({
  // Resolve with the real `{ ok, sizeBytes }` shape downloadHfRepo always
  // returns — a bare undefined would read as a failure to the outcome logging.
  downloadHfRepo: vi.fn(() => ({ promise: Promise.resolve({ ok: true, sizeBytes: 100 }), kill: vi.fn() })),
}));

// The manifest write is the same class of IO collaborator as the two above: this
// suite exercises stream control, and a real write would land in the developer's
// own `data/`. Doubled so the recording can be ASSERTED instead of merely allowed.
vi.mock('./modelManifest.js', () => ({
  recordModelInstall: vi.fn(async () => null),
}));
vi.mock('./modelScan.js', () => ({
  rescanDownloadedRevision: vi.fn(async () => {}),
}));
vi.mock('./hfToken.js', () => ({
  getHfToken: vi.fn(async () => 'hf_test_token'),
}));

import { startHfDownloadStream } from './hfDownloadStream.js';
import { inspectModelCache } from '../lib/hfCache.js';
import { downloadHfRepo } from './hfDownload.js';
import { recordModelInstall } from './modelManifest.js';
import { rescanDownloadedRevision } from './modelScan.js';
import { getHfToken } from './hfToken.js';

// Minimal req/res doubles. Disconnect detection lives on `res` (see
// onClientDisconnect), so `res.on` records handlers and `disconnect()` fires
// them the way a real client hang-up would.
const makeReqRes = () => {
  const frames = [];
  const req = { on: vi.fn() };
  const handlers = {};
  const res = {
    writableEnded: false,
    writeHead: vi.fn(),
    write: vi.fn((chunk) => { frames.push(chunk); }),
    end: vi.fn(function end() { res.writableEnded = true; }),
    on: vi.fn((event, cb) => { handlers[event] = cb; }),
  };
  const disconnect = () => handlers.close?.();
  return { req, res, frames, disconnect };
};

const parseFrames = (frames) => frames
  .map((f) => f.replace(/^data: /, '').trim())
  .filter(Boolean)
  .map((f) => JSON.parse(f));

describe('startHfDownloadStream force', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    inspectModelCache.mockResolvedValue({ cached: true, sizeBytes: 100, snapshotPath: '/snap' });
  });

  it('skips the HF fetch for a cached repo when force is unset (Download button)', async () => {
    const { req, res, frames } = makeReqRes();
    await startHfDownloadStream({ req, res, repo: 'org/encoder' });
    expect(downloadHfRepo).not.toHaveBeenCalled();
    const events = parseFrames(frames);
    expect(events.some((e) => e.type === 'log' && /already cached/.test(e.message))).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'complete' });
  });

  it('re-fetches a cached repo when force is set (repair re-download)', async () => {
    const { req, res, frames } = makeReqRes();
    await startHfDownloadStream({ req, res, repo: 'org/encoder', force: true });
    // The whole point of the fix: a still-cached repo (surviving shards) is
    // re-downloaded instead of skipped, so a deleted shard is pulled back.
    expect(downloadHfRepo).toHaveBeenCalledWith(expect.objectContaining({ repo: 'org/encoder' }));
    const events = parseFrames(frames);
    expect(events.at(-1)).toMatchObject({ type: 'complete', message: 'org/encoder downloaded.' });
  });

  it('uses the immutable revision for cache inspection and download', async () => {
    inspectModelCache.mockResolvedValueOnce({ cached: false, sizeBytes: 0, snapshotPath: null });
    const revision = '1111111111111111111111111111111111111111';
    const { req, res } = makeReqRes();
    await startHfDownloadStream({
      req, res,
      repos: [{ repo: 'org/pinned', revision, only: [] }],
    });
    expect(inspectModelCache).toHaveBeenCalledWith('org/pinned', { revision });
    expect(downloadHfRepo).toHaveBeenCalledWith(expect.objectContaining({
      repo: 'org/pinned', revision,
    }));
  });
});

// The download flow used to surface progress ONLY on the SSE stream to the
// browser — a headless/PM2 server log had no record the multi-GB pull ever
// ran. These assert the server-side console visibility added to the driver.
describe('startHfDownloadStream server-side logging', () => {
  let logSpy;
  let errorSpy;

  // res double whose `close` handler we can fire on demand (to simulate the
  // EventSource client hanging up mid-download). The handler lives on `res`,
  // not `req` — see onClientDisconnect.
  const makeLoggingReqRes = () => {
    let closeHandler;
    const req = { on: vi.fn() };
    const res = {
      writableEnded: false,
      writeHead: vi.fn(),
      write: vi.fn(() => true),
      end: vi.fn(function end() { res.writableEnded = true; }),
      on: vi.fn((ev, cb) => { if (ev === 'close') closeHandler = cb; }),
    };
    return { req, res, fireClose: () => closeHandler?.() };
  };

  const logged = (spy) => spy.mock.calls.map((c) => String(c[0]));

  beforeEach(() => {
    vi.clearAllMocks();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('logs start, per-file progress, and completion for a fresh download', async () => {
    inspectModelCache.mockResolvedValue({ cached: false });
    downloadHfRepo.mockImplementation(({ onEvent }) => ({
      promise: (async () => {
        onEvent({ type: 'progress', step: 1, total: 2, file: 'model-00001-of-00002.safetensors' });
        return { ok: true, sizeBytes: 4096 };
      })(),
      kill: vi.fn(),
    }));

    const { req, res } = makeLoggingReqRes();
    await startHfDownloadStream({ req, res, repo: 'org/flux-fresh' });

    const lines = logged(logSpy);
    expect(lines.some((l) => l.includes('Downloading HuggingFace repo: org/flux-fresh'))).toBe(true);
    expect(lines.some((l) => l.includes('org/flux-fresh: model-00001-of-00002.safetensors (1/2)'))).toBe(true);
    expect(lines.some((l) => l.includes('download complete: org/flux-fresh (4096 bytes)'))).toBe(true);
    expect(errorSpy).not.toHaveBeenCalled();
    // Every HF weight pull in PortOS comes through here, so this is the one place
    // the model manifest learns a repo landed — keyed by the cache directory the
    // scan and the delete route both address it by, not by the repo string.
    expect(recordModelInstall).toHaveBeenCalledWith(expect.objectContaining({
      backend: 'huggingface',
      id: 'hf:models--org--flux-fresh',
      sizeBytes: 4096,
      action: { type: 'hf-model', dirName: 'models--org--flux-fresh' },
    }));
    // A scan recorded for this repo may have judged another revision.
    expect(rescanDownloadedRevision).toHaveBeenCalledWith('org/flux-fresh');
  });

  it('does not record a repo that was already cached, or one whose download failed', async () => {
    inspectModelCache.mockResolvedValue({ cached: true, sizeBytes: 100 });
    const cachedRun = makeLoggingReqRes();
    await startHfDownloadStream({ req: cachedRun.req, res: cachedRun.res, repo: 'org/already-here' });
    expect(recordModelInstall).not.toHaveBeenCalled();

    inspectModelCache.mockResolvedValue({ cached: false });
    downloadHfRepo.mockImplementation(() => ({
      promise: Promise.resolve({ ok: false, errorKind: 'gated_repo', errorMessage: 'gated' }),
      kill: vi.fn(),
    }));
    const failedRun = makeLoggingReqRes();
    await startHfDownloadStream({ req: failedRun.req, res: failedRun.res, repo: 'org/gated' });
    expect(recordModelInstall).not.toHaveBeenCalled();
  });

  it('does not log every byte-progress tick', async () => {
    inspectModelCache.mockResolvedValue({ cached: false });
    downloadHfRepo.mockImplementation(({ onEvent }) => ({
      promise: (async () => {
        onEvent({
          type: 'progress', stage: 'download', step: 1, total: 1,
          file: 'weights.safetensors',
        });
        onEvent({
          type: 'progress', stage: 'download', step: 1, total: 1,
          file: 'weights.safetensors', downloaded: 1024, totalBytes: 4096,
        });
        onEvent({
          type: 'progress', stage: 'download', step: 1, total: 1,
          file: 'weights.safetensors', downloaded: 2048, totalBytes: 4096,
        });
        return { ok: true, sizeBytes: 4096 };
      })(),
      kill: vi.fn(),
    }));

    const { req, res } = makeLoggingReqRes();
    await startHfDownloadStream({ req, res, repo: 'org/big-file' });

    const fileLines = logged(logSpy).filter((l) => l.includes('org/big-file: weights.safetensors'));
    expect(fileLines).toHaveLength(1);
  });

  it('logs the forced re-fetch marker', async () => {
    inspectModelCache.mockResolvedValue({ cached: true, sizeBytes: 10 });
    downloadHfRepo.mockImplementation(() => ({
      promise: Promise.resolve({ ok: true, sizeBytes: 10 }),
      kill: vi.fn(),
    }));

    const { req, res } = makeLoggingReqRes();
    await startHfDownloadStream({ req, res, repo: 'org/flux-force', force: true });

    expect(logged(logSpy).some((l) => l.includes('Downloading HuggingFace repo: org/flux-force (forced re-fetch)'))).toBe(true);
  });

  it('logs a cache hit without spawning a download', async () => {
    inspectModelCache.mockResolvedValue({ cached: true, sizeBytes: 2048 });

    const { req, res } = makeLoggingReqRes();
    await startHfDownloadStream({ req, res, repo: 'org/flux-cached' });

    expect(downloadHfRepo).not.toHaveBeenCalled();
    expect(logged(logSpy).some((l) => l.includes('already cached: org/flux-cached (2048 bytes)'))).toBe(true);
  });

  it('logs a failed download at error level (non-cancelled)', async () => {
    inspectModelCache.mockResolvedValue({ cached: false });
    downloadHfRepo.mockImplementation(() => ({
      promise: Promise.resolve({ ok: false, errorKind: 'auth', errorMessage: 'gated repo' }),
      kill: vi.fn(),
    }));

    const { req, res } = makeLoggingReqRes();
    await startHfDownloadStream({ req, res, repo: 'org/flux-fail' });

    expect(logged(errorSpy).some((l) => l.includes('download failed: org/flux-fail — gated repo'))).toBe(true);
  });

  it('logs cancellation and kills the child on client disconnect', async () => {
    inspectModelCache.mockResolvedValue({ cached: false });
    let resolveDownload;
    const kill = vi.fn();
    downloadHfRepo.mockImplementation(() => ({
      promise: new Promise((resolve) => { resolveDownload = resolve; }),
      kill,
    }));

    const { req, res, fireClose } = makeLoggingReqRes();
    const done = startHfDownloadStream({ req, res, repo: 'org/flux-cancel' });

    // Wait until the driver has actually spawned the download (currentHandle
    // set) before simulating the client hanging up.
    await vi.waitFor(() => expect(downloadHfRepo).toHaveBeenCalled());
    fireClose();

    expect(kill).toHaveBeenCalled();
    expect(logged(logSpy).some((l) => l.includes('cancelled (client disconnect)'))).toBe(true);

    // A cancelled result must NOT be logged as a failure.
    resolveDownload({ ok: false, errorKind: 'cancelled', errorMessage: 'Cancelled' });
    await done;
    expect(logged(errorSpy).some((l) => l.includes('download failed'))).toBe(false);
  });
});

// ── Single-file + first-success-wins fallbacks (#3112) ──────────────────────
// `fallbacks` exists because the Ingredients IC weight lives in TWO repos with
// different access: a gated first-party repo and the un-gated ~708 GB
// `DeepBeepMeep/LTX-2` aggregate mirror. That makes two behaviors mandatory —
// single-file pulls (a snapshot of the mirror would fill the user's disk) and
// advancing to the next source on failure (so a user with no HF token succeeds).
describe('startHfDownloadStream single-file + fallbacks (#3112)', () => {
  const CANDIDATES = [
    { repo: 'org/official', only: ['weight.safetensors'] },
    { repo: 'org/mirror-708gb', only: ['weight.safetensors'] },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    inspectModelCache.mockResolvedValue({ cached: false, sizeBytes: 0, snapshotPath: null });
    downloadHfRepo.mockImplementation(() => ({
      promise: Promise.resolve({ ok: true, sizeBytes: 1000 }),
      kill: vi.fn(),
    }));
  });

  // The inverse of `only`: still snapshot the repo, but drop paths the runtime
  // never loads. MiniMax Music 3 ships a 20 GB captioner and 10 GB of
  // original-format checkpoints beside the 29 GB its diffusers pipeline reads.
  it('forwards `ignore` globs for a snapshot pull', async () => {
    const { req, res } = makeReqRes();
    await startHfDownloadStream({ req, res, repos: [{ repo: 'org/bundle', ignore: ['extra/*', 'legacy.pth'] }] });
    expect(downloadHfRepo).toHaveBeenCalledWith(expect.objectContaining({
      repo: 'org/bundle',
      only: null,
      ignore: ['extra/*', 'legacy.pth'],
    }));
  });

  it('forwards `only` so the helper never enumerates the repo', async () => {
    const { req, res } = makeReqRes();
    await startHfDownloadStream({ req, res, fallbacks: [CANDIDATES[0]], cachedFile: async () => false });
    expect(downloadHfRepo).toHaveBeenCalledWith(expect.objectContaining({
      repo: 'org/official',
      only: ['weight.safetensors'],
    }));
  });

  it('stops at the first success without touching the mirror', async () => {
    const { req, res, frames } = makeReqRes();
    await startHfDownloadStream({ req, res, fallbacks: CANDIDATES, cachedFile: async () => false });
    expect(downloadHfRepo).toHaveBeenCalledTimes(1);
    expect(downloadHfRepo.mock.calls[0][0].repo).toBe('org/official');
    expect(parseFrames(frames).at(-1)).toMatchObject({ type: 'complete', repos: ['org/official'] });
  });

  it('advances to the mirror when the gated repo fails', async () => {
    downloadHfRepo.mockImplementation(({ repo }) => ({
      promise: Promise.resolve(repo === 'org/official'
        ? { ok: false, errorKind: 'gated_repo', errorMessage: 'gated' }
        : { ok: true, sizeBytes: 1000 }),
      kill: vi.fn(),
    }));

    const { req, res, frames } = makeReqRes();
    await startHfDownloadStream({ req, res, fallbacks: CANDIDATES, cachedFile: async () => false });
    expect(downloadHfRepo.mock.calls.map((c) => c[0].repo)).toEqual(['org/official', 'org/mirror-708gb']);
    const events = parseFrames(frames);
    // The retried failure must NOT reach the client as an error — otherwise the UI
    // flashes a red "gated repo" banner for something the mirror then delivers.
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'complete', repos: ['org/mirror-708gb'] });
  });

  it('reports every attempt when all sources fail', async () => {
    downloadHfRepo.mockImplementation(({ repo, onEvent }) => {
      onEvent({ type: 'error', kind: 'x', message: `${repo} broke` });
      return {
        promise: Promise.resolve({ ok: false, errorKind: 'x', errorMessage: `${repo} broke` }),
        kill: vi.fn(),
      };
    });

    const { req, res, frames } = makeReqRes();
    await startHfDownloadStream({ req, res, fallbacks: CANDIDATES, cachedFile: async () => false });
    const events = parseFrames(frames);
    const terminal = events.filter((event) => event.type === 'error');
    expect(terminal).toHaveLength(1);
    const last = terminal[0];
    // Every attempt failed the SAME way, so that kind is still the honest
    // verdict and survives into the terminal frame — flattening it would strip
    // the signal the UI keys its "accept the license" affordance off.
    expect(last).toMatchObject({ type: 'error', kind: 'x' });
    expect(last.message).toContain('org/official broke');
    expect(last.message).toContain('org/mirror-708gb broke');
  });

  it('falls back to all_sources_failed when the attempts disagree on why', async () => {
    // Two different causes have no single honest kind, so the generic one is
    // correct here — the per-attempt reasons are still in the message.
    downloadHfRepo.mockImplementation(({ repo, onEvent }) => {
      const kind = repo === 'org/official' ? 'gated_repo' : 'network';
      onEvent({ type: 'error', kind, message: `${repo} broke` });
      return {
        promise: Promise.resolve({ ok: false, errorKind: kind, errorMessage: `${repo} broke` }),
        kill: vi.fn(),
      };
    });

    const { req, res, frames } = makeReqRes();
    await startHfDownloadStream({ req, res, fallbacks: CANDIDATES, cachedFile: async () => false });
    const terminal = parseFrames(frames).filter((event) => event.type === 'error');
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({ type: 'error', kind: 'all_sources_failed' });
  });

  it('keeps a gated failure actionable for a single-candidate weight', async () => {
    // The LTX-2.5 upscaler has NO mirror, so its one candidate is the whole
    // chain. Before, its 401 was flattened to `all_sources_failed` and the
    // client lost the cue to prompt for license acceptance + an HF token.
    downloadHfRepo.mockImplementation(({ repo, onEvent }) => {
      const message = `Access to ${repo} is gated. Accept the license and save your Hugging Face token.`;
      onEvent({ type: 'error', kind: 'gated_repo', message });
      return {
        promise: Promise.resolve({ ok: false, errorKind: 'gated_repo', errorMessage: message }),
        kill: vi.fn(),
      };
    });

    const { req, res, frames } = makeReqRes();
    await startHfDownloadStream({
      req,
      res,
      fallbacks: [{ repo: 'org/gated-only', only: ['weight.safetensors'], revision: 'a'.repeat(40) }],
      cachedFile: async () => false,
    });
    const terminal = parseFrames(frames).filter((event) => event.type === 'error');
    expect(terminal).toHaveLength(1);
    expect(terminal[0].kind).toBe('gated_repo');
    expect(terminal[0].message).toMatch(/Accept the license/);
  });

  it('does not roll onto the next source after a user cancel', async () => {
    downloadHfRepo.mockImplementation(() => ({
      promise: Promise.resolve({ ok: false, errorKind: 'cancelled', errorMessage: 'Cancelled' }),
      kill: vi.fn(),
    }));

    const { req, res } = makeReqRes();
    await startHfDownloadStream({ req, res, fallbacks: CANDIDATES, cachedFile: async () => false });
    // Cancel means "stop", not "try somewhere else".
    expect(downloadHfRepo).toHaveBeenCalledTimes(1);
  });

  it('defers the already-cached verdict to cachedFile, not the repo-wide flag', async () => {
    // The aggregate mirror reports `cached: true` off ANY resident weight. Without
    // the per-file predicate the driver would skip a weight the user doesn't have.
    inspectModelCache.mockResolvedValue({ cached: true, sizeBytes: 700e9, snapshotPath: '/snap' });

    const { req, res } = makeReqRes();
    await startHfDownloadStream({ req, res, fallbacks: [CANDIDATES[1]], cachedFile: async () => false });
    expect(downloadHfRepo).toHaveBeenCalledTimes(1);
  });

  it('short-circuits when cachedFile says the weight is already resident', async () => {
    inspectModelCache.mockResolvedValue({ cached: false, sizeBytes: 0, snapshotPath: null });

    const { req, res, frames } = makeReqRes();
    await startHfDownloadStream({ req, res, fallbacks: CANDIDATES, cachedFile: async () => true });
    expect(downloadHfRepo).not.toHaveBeenCalled();
    const last = parseFrames(frames).at(-1);
    expect(last).toMatchObject({ type: 'complete' });
    // Present already ⇒ don't fall through to the mirror for something we have.
    expect(last.repos).toEqual(['org/official']);
  });

  it('never reports the aggregate repo size for a single-file cache hit', async () => {
    // 700 GB of unrelated weights is not this weight's footprint; reporting it
    // would put a wildly wrong number on the download badge.
    inspectModelCache.mockResolvedValue({ cached: true, sizeBytes: 700e9, snapshotPath: '/snap' });

    const { req, res, frames } = makeReqRes();
    await startHfDownloadStream({ req, res, fallbacks: [CANDIDATES[1]], cachedFile: async () => true });
    expect(parseFrames(frames).at(-1).sizeBytes).toBe(0);
  });

  it('never inspects the whole repo for a single-file pull (#3112)', async () => {
    // inspectModelCache recursively stats EVERY weight in the snapshot. Against a
    // populated 708 GB mirror that's the expensive walk the single-file path
    // exists to avoid — and its verdict would be wrong anyway (cached off any
    // unrelated resident file). It must not be called at all.
    const { req, res } = makeReqRes();
    await startHfDownloadStream({ req, res, fallbacks: CANDIDATES, cachedFile: async () => false });
    expect(inspectModelCache).not.toHaveBeenCalled();
  });

  it('does NOT treat a single-file pull as cached when no predicate is supplied', async () => {
    // Fail-safe direction: a caller that forgot `cachedFile` must re-fetch (cheap,
    // etag no-op) rather than inherit the repo-wide `cached: true` and skip a
    // weight the user doesn't have.
    inspectModelCache.mockResolvedValue({ cached: true, sizeBytes: 700e9, snapshotPath: '/snap' });
    const { req, res } = makeReqRes();
    await startHfDownloadStream({ req, res, fallbacks: [CANDIDATES[0]] });
    expect(downloadHfRepo).toHaveBeenCalledTimes(1);
  });

  it('rejects an empty fallbacks list rather than silently completing', async () => {
    const { req, res, frames } = makeReqRes();
    await startHfDownloadStream({ req, res, fallbacks: [] });
    expect(downloadHfRepo).not.toHaveBeenCalled();
    expect(parseFrames(frames)).toEqual([{ type: 'error', message: 'No repo specified for download.' }]);
  });
});

// ── Multi-repo `repos:` — ALL must succeed, unlike `fallbacks` above ────────
describe('startHfDownloadStream repos (ALL must succeed)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    inspectModelCache.mockResolvedValue({ cached: false, sizeBytes: 0, snapshotPath: null });
  });

  it('reports an error and stops when one of several required repos fails, instead of completing', async () => {
    downloadHfRepo
      .mockReturnValueOnce({ promise: Promise.resolve({ ok: true, sizeBytes: 100 }), kill: vi.fn() })
      .mockReturnValueOnce({
        promise: Promise.resolve({ ok: false, errorKind: 'download_failed', errorMessage: 'network reset' }),
        kill: vi.fn(),
      });

    const { req, res, frames } = makeReqRes();
    await startHfDownloadStream({ req, res, repos: ['org/repo-a', 'org/repo-b'] });

    const parsed = parseFrames(frames);
    expect(parsed.some((f) => f.type === 'complete')).toBe(false);
    expect(parsed.at(-1)).toMatchObject({ type: 'error', repo: 'org/repo-b' });
    // A required repo failing must stop the chain rather than rolling on.
    expect(downloadHfRepo).toHaveBeenCalledTimes(2);
  });

  it('completes once every required repo succeeds', async () => {
    // Explicit mockReturnValue (not -Once) so this test's total doesn't depend
    // on how many queued mockReturnValueOnce entries earlier tests left behind.
    downloadHfRepo.mockReturnValue({ promise: Promise.resolve({ ok: true, sizeBytes: 100 }), kill: vi.fn() });
    const { req, res, frames } = makeReqRes();
    await startHfDownloadStream({ req, res, repos: ['org/repo-a', 'org/repo-b'] });

    const parsed = parseFrames(frames);
    expect(parsed.at(-1)).toMatchObject({ type: 'complete', repos: ['org/repo-a', 'org/repo-b'], sizeBytes: 200 });
  });

  it('downloads only the exact files declared by a required aggregate target', async () => {
    downloadHfRepo.mockReturnValue({ promise: Promise.resolve({ ok: true, sizeBytes: 50 }), kill: vi.fn() });
    const { req, res, frames } = makeReqRes();
    await startHfDownloadStream({
      req,
      res,
      repos: [
        { repo: 'org/base', only: [] },
        { repo: 'org/adapters', only: ['profile/high.safetensors', 'profile/low.safetensors'] },
      ],
      pythonPath: '/runtime/bin/python3',
    });
    expect(downloadHfRepo).toHaveBeenNthCalledWith(2, expect.objectContaining({
      repo: 'org/adapters',
      only: ['profile/high.safetensors', 'profile/low.safetensors'],
      pythonPath: '/runtime/bin/python3',
    }));
    expect(parseFrames(frames).at(-1)).toMatchObject({ type: 'complete' });
  });
});

// The real `downloadHfRepo` emits its own terminal frame on every exit. These
// doubles do the same, so the stream proves it never forwards them: the stream
// driver owns the single terminal frame.
const realisticDownload = (outcomes) => ({ repo, onEvent }) => {
  const outcome = outcomes[repo] ?? { ok: true, sizeBytes: 100 };
  return {
    promise: Promise.resolve().then(() => {
      if (outcome.ok) onEvent({ type: 'complete', sizeBytes: outcome.sizeBytes, repo });
      else onEvent({ type: 'error', message: outcome.errorMessage, kind: outcome.errorKind, repo });
      return outcome;
    }),
    kill: vi.fn(),
  };
};
const terminals = (frames) => parseFrames(frames).filter((f) => f.type === 'complete' || f.type === 'error');

describe('startHfDownloadStream terminal frame ownership (#23758)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    inspectModelCache.mockResolvedValue({ cached: false, sizeBytes: 0, snapshotPath: null });
  });

  it('emits no complete until every required repo has succeeded', async () => {
    downloadHfRepo.mockImplementation(realisticDownload({
      'org/repo-b': { ok: false, errorKind: 'download_failed', errorMessage: 'network reset' },
    }));
    const { req, res, frames } = makeReqRes();
    await startHfDownloadStream({ req, res, repos: ['org/repo-a', 'org/repo-b'] });
    expect(terminals(frames)).toEqual([expect.objectContaining({ type: 'error', repo: 'org/repo-b', message: 'org/repo-b: network reset' })]);
  });

  it('emits exactly one complete for a successful multi-repo download', async () => {
    downloadHfRepo.mockImplementation(realisticDownload({}));
    const { req, res, frames } = makeReqRes();
    await startHfDownloadStream({ req, res, repos: ['org/repo-a', 'org/repo-b'] });
    expect(terminals(frames)).toEqual([expect.objectContaining({ type: 'complete', repos: ['org/repo-a', 'org/repo-b'], sizeBytes: 200 })]);
  });

  it('emits exactly one complete for a single repo, after the install is recorded', async () => {
    downloadHfRepo.mockImplementation(realisticDownload({}));
    let completeBeforeRecord = false;
    const { req, res, frames } = makeReqRes();
    recordModelInstall.mockImplementationOnce(async () => {
      completeBeforeRecord = terminals(frames).length > 0;
    });
    await startHfDownloadStream({ req, res, repo: 'org/solo' });
    expect(completeBeforeRecord).toBe(false);
    expect(terminals(frames)).toHaveLength(1);
  });

  it('emits exactly one error for a failed single repo', async () => {
    downloadHfRepo.mockImplementation(realisticDownload({
      'org/solo': { ok: false, errorKind: 'gated_repo', errorMessage: 'denied' },
    }));
    const { req, res, frames } = makeReqRes();
    await startHfDownloadStream({ req, res, repo: 'org/solo' });
    expect(terminals(frames)).toEqual([expect.objectContaining({ type: 'error', kind: 'gated_repo' })]);
  });

  it('emits no terminal frame on cancel', async () => {
    downloadHfRepo.mockImplementation(realisticDownload({
      'org/solo': { ok: false, errorKind: 'cancelled', errorMessage: 'Cancelled' },
    }));
    const { req, res, frames } = makeReqRes();
    await startHfDownloadStream({ req, res, repo: 'org/solo' });
    expect(terminals(frames)).toEqual([]);
  });

  it('downgrades a fallback failure to a log and emits one complete', async () => {
    downloadHfRepo.mockImplementation(realisticDownload({
      'org/official': { ok: false, errorKind: 'gated_repo', errorMessage: 'denied' },
    }));
    const { req, res, frames } = makeReqRes();
    await startHfDownloadStream({ req, res, fallbacks: [{ repo: 'org/official' }, { repo: 'org/mirror' }] });
    expect(terminals(frames)).toEqual([expect.objectContaining({ type: 'complete', repos: ['org/mirror'] })]);
    expect(parseFrames(frames).some((f) => f.type === 'log' && f.message.includes('trying the next source'))).toBe(true);
  });

  it('inspects the cache once per target when requiresHfToken is set', async () => {
    downloadHfRepo.mockImplementation(realisticDownload({}));
    vi.stubGlobal('fetch', vi.fn(async () => ({ status: 200 })));
    try {
      const { req, res } = makeReqRes();
      await startHfDownloadStream({ req, res, repos: ['org/repo-a', 'org/repo-b'], requiresHfToken: true });
      expect(inspectModelCache).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// The bug this guards was invisible to the doubles above: it depended on Node's
// real `IncomingMessage` lifecycle, so it needs a real socket. `express.json()`
// finishes reading a POST body before the handler runs, leaving `req.complete
// === true` — so a `req.on('close')` listener attached before the first `await`
// fired immediately and read as a client disconnect. The download aborted
// before its first frame, the stream closed empty, and because an empty stream
// carries no `error` event the UI reported the install as a success.
describe('startHfDownloadStream over a real socket (POST body already consumed)', () => {
  let server;
  let baseUrl;

  const startServer = async () => {
    const express = (await import('../lib/http/index.js')).default;
    const app = express();
    app.use(express.json());
    app.post('/download', (req, res) => {
      // Mirrors POST /api/music/models: hand the response straight to the driver.
      startHfDownloadStream({ req, res, repo: 'org/model' });
    });
    app.get('/download', (req, res) => {
      startHfDownloadStream({ req, res, repo: 'org/model' });
    });
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  };

  const collect = async (init) => {
    const res = await fetch(`${baseUrl}/download`, init);
    const text = await res.text();
    return text.split('\n\n').map((f) => f.replace(/^data: /, '').trim()).filter(Boolean).map((f) => JSON.parse(f));
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    inspectModelCache.mockResolvedValue({ cached: false, sizeBytes: 0 });
    downloadHfRepo.mockImplementation(({ onEvent }) => ({
      promise: Promise.resolve().then(() => {
        onEvent({ type: 'progress', stage: 'download', step: 1, total: 1, file: 'weights.safetensors' });
        return { ok: true, sizeBytes: 1234 };
      }),
      kill: vi.fn(),
    }));
    await startServer();
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('downloads on a POST instead of closing an empty stream', async () => {
    const events = await collect({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ engine: 'minimax-music3', repo: 'org/model' }),
    });

    expect(downloadHfRepo).toHaveBeenCalledTimes(1);
    expect(events.length).toBeGreaterThan(0);
    expect(events.at(-1)).toMatchObject({ type: 'complete' });
    // The exact shape of the old failure: a 200 that streamed nothing at all.
    expect(events).not.toHaveLength(0);
  });

  it('still downloads on a GET (the shape every other caller uses)', async () => {
    const events = await collect({ method: 'GET' });
    expect(downloadHfRepo).toHaveBeenCalledTimes(1);
    expect(events.at(-1)).toMatchObject({ type: 'complete' });
  });
});

describe('startHfDownloadStream requiresHfToken preflight', () => {
  const gatedRepo = 'Org/Gated-Model';
  const headStatus = (status) => vi.fn(async () => ({ status }));

  beforeEach(() => {
    vi.clearAllMocks();
    inspectModelCache.mockResolvedValue({ cached: false, sizeBytes: 0, snapshotPath: null });
    getHfToken.mockResolvedValue('hf_test_token');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('blocks with HF_TOKEN_MISSING when no token is saved and the anonymous probe is refused', async () => {
    getHfToken.mockResolvedValue(null);
    const fetchMock = headStatus(401);
    vi.stubGlobal('fetch', fetchMock);
    const { req, res, frames } = makeReqRes();
    await startHfDownloadStream({ req, res, repo: gatedRepo, requiresHfToken: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].headers).toEqual({});
    expect(downloadHfRepo).not.toHaveBeenCalled();
    const events = parseFrames(frames);
    expect(events).toEqual([expect.objectContaining({ type: 'error', kind: 'hf_token_missing', code: 'HF_TOKEN_MISSING', repo: gatedRepo })]);
    expect(events[0].message).toContain('https://huggingface.co/Org/Gated-Model');
    expect(frames.join('')).not.toContain('hf_test_token');
  });

  it('blocks with a gated_repo error when the token has no access, before any bytes move', async () => {
    const fetchMock = headStatus(403);
    vi.stubGlobal('fetch', fetchMock);
    const { req, res, frames } = makeReqRes();
    await startHfDownloadStream({ req, res, repo: gatedRepo, requiresHfToken: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(downloadHfRepo).not.toHaveBeenCalled();
    expect(parseFrames(frames)).toEqual([expect.objectContaining({ type: 'error', kind: 'gated_repo', code: 'HF_GATED', repo: gatedRepo })]);
  });

  it('proceeds to the download when the token has access (valid token path)', async () => {
    vi.stubGlobal('fetch', headStatus(200));
    const { req, res, frames } = makeReqRes();
    await startHfDownloadStream({ req, res, repo: gatedRepo, requiresHfToken: true });
    expect(downloadHfRepo).toHaveBeenCalledWith(expect.objectContaining({ repo: gatedRepo }));
    expect(parseFrames(frames).at(-1)).toMatchObject({ type: 'complete' });
  });

  it('lets a no-token download of an open repo proceed (the anonymous probe finds no gate)', async () => {
    getHfToken.mockResolvedValue(null);
    vi.stubGlobal('fetch', headStatus(200));
    const { req, res, frames } = makeReqRes();
    await startHfDownloadStream({ req, res, repo: gatedRepo, requiresHfToken: true });
    expect(downloadHfRepo).toHaveBeenCalledWith(expect.objectContaining({ repo: gatedRepo }));
    expect(parseFrames(frames).at(-1)).toMatchObject({ type: 'complete' });
  });

  it('never blocks an already-cached target, even offline with no token', async () => {
    getHfToken.mockResolvedValue(null);
    inspectModelCache.mockResolvedValue({ cached: true, sizeBytes: 100, snapshotPath: '/snap' });
    const fetchMock = headStatus(403);
    vi.stubGlobal('fetch', fetchMock);
    const { req, res, frames } = makeReqRes();
    await startHfDownloadStream({ req, res, repo: gatedRepo, requiresHfToken: true });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(downloadHfRepo).not.toHaveBeenCalled();
    expect(parseFrames(frames).at(-1)).toMatchObject({ type: 'complete' });
  });

  it('still checks a forced re-fetch of a cached target', async () => {
    getHfToken.mockResolvedValue(null);
    inspectModelCache.mockResolvedValue({ cached: true, sizeBytes: 100, snapshotPath: '/snap' });
    vi.stubGlobal('fetch', headStatus(401));
    const { req, res, frames } = makeReqRes();
    await startHfDownloadStream({ req, res, repo: gatedRepo, requiresHfToken: true, force: true });
    expect(downloadHfRepo).not.toHaveBeenCalled();
    expect(parseFrames(frames)).toEqual([expect.objectContaining({ kind: 'hf_token_missing' })]);
  });

  it('leaves a model without requiresHfToken untouched (no preflight, no token lookup)', async () => {
    const fetchMock = headStatus(403);
    vi.stubGlobal('fetch', fetchMock);
    const { req, res } = makeReqRes();
    await startHfDownloadStream({ req, res, repo: gatedRepo });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getHfToken).not.toHaveBeenCalled();
    expect(downloadHfRepo).toHaveBeenCalled();
  });
});

describe('server-owned Video Gen downloads', () => {
  it('cancels the worker only when explicitly requested', async () => {
    const { req, res, frames, disconnect } = makeReqRes();
    const videoModel = { modelId: 'cancel-model' };
    const spawned = Promise.withResolvers();
    const worker = Promise.withResolvers();
    const kill = vi.fn(() => worker.resolve({ ok: false, errorKind: 'cancelled' }));
    verifyPinnedHfCache.mockResolvedValueOnce({ status: 'partial', cached: false });
    downloadHfRepo.mockImplementationOnce(() => {
      spawned.resolve();
      return { promise: worker.promise, kill };
    });
    const download = startHfDownloadStream({ req, res, videoModel, repo: 'example/cancel', revision: 'b'.repeat(40) });
    await spawned.promise;
    disconnect();
    expect(kill).not.toHaveBeenCalled();
    expect(cancelVideoModelDownload(videoModel)).toBe(true);
    await download;
    expect(kill).toHaveBeenCalledOnce();
    expect(parseFrames(frames).some(frame => frame.type === 'canceled')).toBe(false);
    expect(cancelVideoModelDownload(videoModel)).toBe(false);
  });

  it('keeps the worker alive across a real HTTP disconnect and replays progress without spawning again', async () => {
    const app = express();
    const videoModel = { modelId: 'pinned-model' };
    const revision = 'a'.repeat(40);
    const repo = 'example/pinned';
    const worker = Promise.withResolvers();
    const spawned = Promise.withResolvers();
    const kill = vi.fn();
    const progress = { type: 'progress', stage: 'download', file: 'connector.bin', downloaded: 23 };
    verifyPinnedHfCache
      .mockResolvedValueOnce({ status: 'partial', cached: false })
      .mockResolvedValueOnce({ status: 'ok', cached: true });
    downloadHfRepo.mockClear();
    downloadHfRepo.mockImplementationOnce(({ onEvent }) => {
      onEvent(progress);
      spawned.resolve();
      return { promise: worker.promise, kill };
    });
    app.post('/download', (req, res) => startHfDownloadStream({ req, res, videoModel, repo, revision }));
    app.get('/progress', (req, res) => watchVideoModelDownload(videoModel, req, res));
    const server = await startLoopbackServer(app);
    const url = `http://127.0.0.1:${server.address().port}`;
    const controller = new AbortController();
    try {
      const initial = await fetch(`${url}/download`, { method: 'POST', signal: controller.signal });
      expect(initial.ok).toBe(true);
      await spawned.promise;
      controller.abort();
      expect(activeVideoModelDownloads()).toEqual([videoModel]);
      const recovered = await fetch(`${url}/progress`);
      const reader = recovered.body.getReader();
      const { value } = await reader.read();
      const [frame] = parseFrames([new TextDecoder().decode(value)]);
      expect(frame).toMatchObject(progress);
      expect(kill).not.toHaveBeenCalled();
      worker.resolve({ ok: true, sizeBytes: 23 });
      let rest = '';
      const decoder = new TextDecoder();
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        rest += decoder.decode(chunk.value, { stream: true });
      }
      expect(rest).toContain('"type":"complete"');
      expect(downloadHfRepo).toHaveBeenCalledTimes(1);
      expect(activeVideoModelDownloads()).toEqual([]);
    } finally {
      controller.abort();
      worker.resolve({ ok: false, errorKind: 'cancelled' });
      server.closeAllConnections();
      await closeLoopbackServer(server);
    }
  });

  it('reports an error instead of completion when the worker leaves a partial snapshot', async () => {
    const { req, res, frames } = makeReqRes();
    const videoModel = { modelId: 'pinned-model' };
    const revision = 'a'.repeat(40);
    const repo = 'example/pinned';
    verifyPinnedHfCache.mockResolvedValue({ status: 'partial', cached: false });
    recordModelInstall.mockClear();
    downloadHfRepo.mockImplementationOnce(({ onEvent }) => {
      onEvent({ type: 'complete', sizeBytes: 23 });
      return { promise: Promise.resolve({ ok: true, sizeBytes: 23 }), kill: vi.fn() };
    });
    await startHfDownloadStream({ req, res, videoModel, repo, revision });
    const events = parseFrames(frames);
    expect(events.some(event => event.type === 'complete')).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'error', kind: 'incomplete_snapshot' });
    expect(recordModelInstall).not.toHaveBeenCalled();
    const lateObserver = makeReqRes();
    watchVideoModelDownload(videoModel, lateObserver.req, lateObserver.res);
    expect(parseFrames(lateObserver.frames)).toEqual([events.at(-1)]);
  });
});
