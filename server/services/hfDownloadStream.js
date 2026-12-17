// SSE driver for HuggingFace repo pre-download endpoints. Image gen and video
// gen both expose `POST /…/models/:id/download` (and video also a separate
// `/text-encoder/download`); without this helper each route open-codes the
// same `writeHead → send → cache-check → in-flight check → spawn → cleanup`
// flow. A single in-flight Map keyed by repo also dedupes across routes:
// FLUX-family repos referenced by both image and video gen would otherwise
// spawn two concurrent children.
//
// Lives in services rather than lib because it drives `downloadHfRepo` — a
// python child process that reads settings for its venv and HF token. The pure
// SSE plumbing it builds on (`openSseStream`, `onClientDisconnect`) stays in
// `lib/sseDownload.js` (issue #4901).

import { findCachedRepoFile, inspectModelCache, isHfCommit, repoToDirName } from '../lib/hfCache.js';
import { hfInventoryRow } from '../lib/modelInventory.js';
import { openSseStream, onClientDisconnect } from '../lib/sseDownload.js';
import { downloadHfRepo } from './hfDownload.js';
import { preflightHfAccess } from './hfAccessPreflight.js';
import { getHfToken } from './hfToken.js';
import { recordModelInstall } from './modelManifest.js';
import { rescanDownloadedRevision } from './modelScan.js';
import { verifyPinnedHfCache } from './hfPinnedCache.js';
import { runVideoModelDownload } from './videoGen/modelDownloads.js';

const inFlight = new Map(); // repo -> { promise, kill }

export async function startHfDownloadStream({ req, res, videoModel, ...options }) {
  if (videoModel) return runVideoModelDownload(videoModel, req, res, session =>
    runDownload({ ...options, verifyPinned: true }, session));
  const { send, safeEnd } = openSseStream(res);
  const controller = new AbortController();
  onClientDisconnect(req, res, () => {
    controller.abort();
    safeEnd();
  });
  try {
    await runDownload(options, { send, signal: controller.signal });
  } finally {
    safeEnd();
  }
}

// Three input shapes, two semantics:
//  - `repo` (single string) / `repos` (ordered array) — ALL must succeed. Used
//    when a model has auxiliary repos that must be present alongside the main
//    weights (e.g. HiDream's separate Llama-3.1 text encoder). Sequential;
//    short-circuits on any single-repo error.
//  - `fallbacks` (ordered array of `{ repo, only? }`) — FIRST SUCCESS wins, and
//    a failure advances to the next entry. Used when the same file lives in
//    several repos with different access (Ingredients: gated first-party repo,
//    then an un-gated mirror), so a user with no HF token still succeeds.
//
// `only` (array of exact repo-relative filenames, per entry) forwards to the
// helper's single-file mode — MANDATORY for aggregate repos where a snapshot is
// catastrophic (the ~708 GB DeepBeepMeep/LTX-2 mirror).
//
// `ignore` (array of fnmatch globs, per entry) is the inverse: still snapshot
// the repo, but drop paths the runtime never loads — extra checkpoint formats
// or a bundled sibling model. Ignored when `only` is set for the same entry.
const normalizeOnly = (v) => (Array.isArray(v) ? v.filter((f) => typeof f === 'string' && f.length > 0) : []);
const normalizeRevision = (v) => (typeof v === 'string' && v.length > 0 ? v : null);
const normalizeTarget = (target) => {
  if (typeof target === 'string' && target.length > 0) return { repo: target, only: [], ignore: [], revision: null };
  if (!target || typeof target.repo !== 'string' || target.repo.length === 0) return null;
  return {
    repo: target.repo,
    only: normalizeOnly(target.only),
    ignore: normalizeOnly(target.ignore),
    revision: normalizeRevision(target.revision),
  };
};

function normalizeDownloadTargets({ repo, revision, repos, fallbacks }) {
  const firstSuccessWins = Array.isArray(fallbacks);
  const targetInputs = firstSuccessWins
    ? fallbacks
    : (Array.isArray(repos) ? repos : [revision ? { repo, revision } : repo]);
  return { firstSuccessWins, targets: targetInputs.map(normalizeTarget).filter(Boolean) };
}

// Cache verdict for one target, shared by the access preflight and the
// download loop so both agree on what is already on disk (and so the recursive
// `inspectModelCache` walk runs once per target). For a single-file pull the
// repo-wide verdict is both the wrong question AND too expensive to ask: it
// recursively stats every weight in the snapshot, and an aggregate mirror
// reports `cached` off any unrelated resident file — so it would skip the file
// the user actually asked for. Defer to the caller's per-file predicate instead.
async function computeCacheVerdict({ repo: r, only: onlyFiles, revision }, { verifyPinned, cachedFile }) {
  const singleFile = onlyFiles.length > 0;
  if (verifyPinned && isHfCommit(revision)) {
    const existing = await verifyPinnedHfCache(r, { revision, only: onlyFiles, integrity: true });
    return { singleFile, existing, alreadyHave: existing.cached };
  }
  const existing = singleFile
    ? { cached: false, sizeBytes: 0 }
    : await inspectModelCache(r, { revision });
  const alreadyHave = singleFile
    ? (typeof cachedFile === 'function'
      ? await cachedFile({ repo: r, only: onlyFiles, revision })
      : (await Promise.all(onlyFiles.map((file) => findCachedRepoFile(r, file, { revision })))).every(Boolean))
    : existing.cached;
  return { singleFile, existing, alreadyHave };
}

// A requiresHfToken model (gated HF repo) is checked before ANY target is
// fetched, so a missing token or an unaccepted license stops the download
// before bytes move. Already-cached targets are skipped, so an offline
// re-open of a resident model is never blocked. `force` re-fetches, so a
// forced target counts as uncached. Returns false when the stream is finished
// (blocked or aborted); verdicts are stored for the download loop to reuse.
async function runAccessPreflight(targets, verdictFor, { force, send, signal }) {
  const uncached = [];
  for (const target of targets) {
    const { alreadyHave } = await verdictFor(target);
    if (signal.aborted) return false;
    if (!alreadyHave || force) uncached.push(target);
  }
  if (uncached.length === 0) return true;
  const access = await preflightHfAccess(uncached, { token: await getHfToken() });
  if (signal.aborted) return false;
  if (access.ok) return true;
  console.log(`🔐 HuggingFace download blocked before fetch: ${access.repo} (${access.code})`);
  send({ type: 'error', kind: access.kind, code: access.code, message: access.message, repo: access.repo });
  return false;
}

// Report an already-resident target. Returns the bytes to add to the total.
function reportCachedTarget({ repo: r, only: onlyFiles }, { singleFile, existing }, send) {
  // A single-file pull has no repo-wide total to report (we deliberately
  // never computed one) — and claiming the aggregate mirror's resident bytes
  // would be a wildly wrong number on the badge anyway. Report 0 and let the
  // badge fall back to the registry's size estimate.
  if (singleFile) {
    console.log(`📦 HuggingFace weight already cached: ${onlyFiles.join(', ')} (${r})`);
    send({ type: 'log', message: `${onlyFiles.join(', ')} already cached.`, repo: r, sizeBytes: 0 });
    return 0;
  }
  console.log(`📦 HuggingFace repo already cached: ${r} (${existing.sizeBytes} bytes)`);
  send({ type: 'log', message: `${r} already cached (${existing.sizeBytes} bytes).`, repo: r, sizeBytes: existing.sizeBytes });
  return existing.sizeBytes || 0;
}

// Fetch one target and, on success, verify and record it. Returns the helper's
// `{ ok, ... }` result, or null when the stream is finished (aborted, or a
// duplicate in-flight pull was refused with its own error frame).
//
// The helper (`downloadHfRepo`) emits its own `complete`/`error` frames on
// every exit, but it only knows about ITS repo. Those are always swallowed
// here: `runDownload` is the sole owner of terminal frames, emitted once after
// every required repo, pinned verification and `recordModelInstall` finish.
async function runTargetDownload(target, { isLastTarget, singleFile }, ctx) {
  const { repo: r, only: onlyFiles, ignore: ignorePatterns, revision } = target;
  const { send, signal, force, pythonPath, verifyPinned, firstSuccessWins } = ctx;
  // Dedupe key includes the filenames: an aggregate repo hosts many unrelated
  // weights, so two single-file pulls of DIFFERENT files from the same repo are
  // not duplicates and must not block each other.
  const revisionKey = revision ? `@${revision}` : '';
  const flightKey = singleFile ? `${r}${revisionKey}::${onlyFiles.join(',')}` : `${r}${revisionKey}`;
  if (inFlight.has(flightKey)) {
    console.log(`⏭️  HuggingFace download already running for ${flightKey} — refusing duplicate`);
    send({ type: 'error', message: `Another download for ${r} is already running.`, kind: 'already_running', repo: r });
    return null;
  }
  // Server-side visibility for a pull that used to surface only on the SSE
  // stream (the browser) — a headless/PM2 log had no record the multi-GB
  // fetch ever ran. Log the start, each file as it streams, and the outcome.
  console.log(`⬇️  Downloading HuggingFace repo: ${r}${singleFile ? ` (${onlyFiles.length} file(s) only)` : ''}${force ? ' (forced re-fetch)' : ''}`);
  const handle = downloadHfRepo({
    repo: r,
    revision,
    only: singleFile ? onlyFiles : null,
    ignore: ignorePatterns,
    pythonPath,
    onEvent: (ev) => {
      if (ev.type === 'complete' || ev.type === 'error') {
        // A failure we're about to retry against the next candidate isn't a
        // user-facing error — downgrade it to a log so the UI doesn't flash a
        // red "gated repo" banner for something the mirror then delivers fine.
        // Cancels are not retried and stay silent, like every other terminal.
        if (firstSuccessWins && ev.type === 'error' && ev.kind !== 'cancelled') {
          send({
            type: 'log',
            message: `${r}: ${ev.message}${isLastTarget ? '' : ' — trying the next source.'}`,
            repo: r,
          });
        }
        return;
      }
      // File-start frames only. Byte ticks arrive several times a second on
      // a large single-file pull and would drown the PM2 log.
      if (ev.type === 'progress' && ev.file && ev.downloaded == null && ev.stage !== 'verify') {
        console.log(`⬇️  ${r}: ${ev.file} (${ev.step}/${ev.total})`);
      }
      send({ ...ev, repo: r });
    },
  });
  inFlight.set(flightKey, handle);
  const cancel = () => {
    console.log(verifyPinned
      ? `🛑 HuggingFace download cancelled: ${r}`
      : '🛑 HuggingFace download cancelled (client disconnect)');
    handle.kill();
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    let result = await handle.promise;
    if (signal.aborted) return null;
    if (result?.ok && verifyPinned && isHfCommit(revision)) {
      send({ type: 'stage', stage: 'verify', repo: r });
      const verified = await verifyPinnedHfCache(r, { revision, only: onlyFiles, integrity: true });
      if (!verified.cached) {
        result = {
          ok: false,
          errorKind: 'incomplete_snapshot',
          errorMessage: verified.status === 'unverified'
            ? 'Could not verify the pinned file listing. Try Download again.'
            : 'The pinned files are incomplete or damaged. Repair the model and try again.',
        };
      }
    }
    if (signal.aborted) return null;
    if (result?.ok) {
      console.log(`✅ HuggingFace download complete: ${r} (${result.sizeBytes || 0} bytes)`);
      // Every HF weight pull in PortOS lands here — image gen, video gen and
      // music all drive this one stream — so this is the single place the model
      // manifest learns a Hub repo is now on disk. A single-file pull reports
      // only the bytes IT moved, which is a floor rather than the directory's
      // size, hence the estimate flag; the next reconcile replaces it with the
      // measured total.
      await recordModelInstall({
        ...hfInventoryRow({
          dirName: repoToDirName(r),
          name: r,
          detail: r,
          sizeBytes: result.sizeBytes,
          sizeIsEstimate: singleFile,
        }),
        source: 'download',
      });
      // A security scan judged one revision; the download may have resolved
      // another. Rescan the bytes now on disk. Informational, never awaited.
      rescanDownloadedRevision(r).catch((err) => console.log(`⚠️ Post-download model scan for ${r} skipped: ${err.message}`));
    } else if (result?.errorKind !== 'cancelled') {
      console.error(`❌ HuggingFace download failed: ${r} — ${result?.errorMessage || 'unknown error'}`);
    }
    return result ?? { ok: false };
  } finally {
    inFlight.delete(flightKey);
    signal.removeEventListener('abort', cancel);
  }
}

// ALL must succeed: there is no next candidate to fall through to, so the first
// failed repo ends the stream with its error frame (silently treating a failed
// repo as done once let the loop reach `complete` with a repo missing).
async function runRequiredDownloads(targets, verdictFor, ctx) {
  const { send, signal, force } = ctx;
  let downloadedAny = false;
  let totalSize = 0;
  for (let i = 0; i < targets.length; i += 1) {
    if (signal.aborted) return;
    const verdict = await verdictFor(targets[i]);
    if (signal.aborted) return;
    // `force` is set by a repair-initiated re-download: repairModelCache()
    // deleted the corrupt file(s), but for a multi-shard repo the remaining
    // shards still make inspectModelCache() report `cached` — so skipping here
    // would leave the just-deleted shard missing and never re-fetched. Forcing
    // re-runs the HF fetch, which is a cheap no-op for files already present
    // (etag match) and pulls only what's gone.
    if (verdict.alreadyHave && !force) {
      totalSize += reportCachedTarget(targets[i], verdict, send);
      continue;
    }
    const result = await runTargetDownload(targets[i], { isLastTarget: i === targets.length - 1, singleFile: verdict.singleFile }, ctx);
    if (!result || signal.aborted) return;
    if (!result.ok) {
      if (result.errorKind === 'cancelled') return;
      send({
        type: 'error',
        kind: result.errorKind || 'download_failed',
        message: `${targets[i].repo}: ${result.errorMessage || 'unknown error'}`,
        repo: targets[i].repo,
      });
      return;
    }
    downloadedAny = true;
    totalSize += result.sizeBytes || 0;
  }
  const names = targets.map((t) => t.repo);
  let message;
  if (names.length === 1) {
    // Preserve legacy single-repo `complete` message semantics: if it was
    // already cached on entry, surface the caller's `alreadyDownloadedMessage`
    // (or the default already-downloaded line).
    message = !downloadedAny
      ? (ctx.alreadyDownloadedMessage || `${names[0]} already downloaded.`)
      : `${names[0]} downloaded.`;
  } else {
    message = downloadedAny
      ? `Downloaded ${names.length} repos: ${names.join(', ')}`
      : `All ${names.length} repos already cached: ${names.join(', ')}`;
  }
  send({ type: 'complete', message, repos: names, sizeBytes: totalSize });
}

// FIRST SUCCESS wins; a failure advances to the next candidate.
async function runFallbackDownloads(targets, verdictFor, ctx) {
  const { send, signal, force } = ctx;
  let downloadedAny = false;
  let totalSize = 0;
  let succeededRepo = null;
  const attemptErrors = [];
  // The typed error kinds the failed attempts reported. When every attempt
  // failed the SAME way — always true for a single-candidate spec — that kind is
  // still the honest verdict, so it survives into the final frame instead of
  // being flattened to a generic `all_sources_failed` the UI can't act on. The
  // one that matters is `gated_repo`: the client keys its "accept the license
  // and save an HF token" affordance off it.
  const attemptKinds = [];
  for (let i = 0; i < targets.length; i += 1) {
    if (signal.aborted) return;
    const verdict = await verdictFor(targets[i]);
    if (signal.aborted) return;
    if (verdict.alreadyHave && !force) {
      totalSize += reportCachedTarget(targets[i], verdict, send);
      // The file being present is the whole goal — don't fall through and try
      // the mirror for something we already have.
      succeededRepo = targets[i].repo;
      break;
    }
    const result = await runTargetDownload(targets[i], { isLastTarget: i === targets.length - 1, singleFile: verdict.singleFile }, ctx);
    if (!result || signal.aborted) return;
    if (result.ok) {
      downloadedAny = true;
      succeededRepo = targets[i].repo;
      totalSize += result.sizeBytes || 0;
      break;
    }
    // A user cancel must not silently roll onto the next candidate.
    if (result.errorKind === 'cancelled') return;
    attemptErrors.push(`${targets[i].repo}: ${result.errorMessage || 'unknown error'}`);
    attemptKinds.push(result.errorKind || 'download_failed');
  }
  if (!succeededRepo) {
    const sharedKind = attemptKinds.length > 0 && attemptKinds.every((k) => k === attemptKinds[0])
      ? attemptKinds[0]
      : 'all_sources_failed';
    send({
      type: 'error',
      kind: sharedKind,
      message: `Every source failed — ${attemptErrors.join('; ')}`,
    });
    return;
  }
  send({
    type: 'complete',
    message: downloadedAny
      ? `${succeededRepo} downloaded.`
      : (ctx.alreadyDownloadedMessage || `${succeededRepo} already downloaded.`),
    repos: [succeededRepo],
    sizeBytes: totalSize,
  });
}

// `requiresHfToken` (catalog `requiresHfToken: true`) runs `preflightHfAccess`
// over every target that is not already cached, before any is fetched. It
// applies to `repos` / `repo` only; a `fallbacks` chain never sets it.
//
// `cachedFile` is the "is it already here?" predicate for a single-file pull:
// `inspectModelCache` reports the whole repo cached as soon as ANY weight is
// resident, which for an aggregate mirror is true after the first unrelated
// file — so the generic already-cached short-circuit would skip a weight the
// user doesn't have. Callers pass an async `() => boolean` that checks the one
// file instead.
async function runDownload({ repo, revision = null, repos, fallbacks, cachedFile = null, alreadyDownloadedMessage, force = false, pythonPath = null, resolvePythonPath, requiresHfToken = false, verifyPinned = false }, { send, signal }) {
  const { firstSuccessWins, targets } = normalizeDownloadTargets({ repo, revision, repos, fallbacks });
  if (targets.length === 0) {
    send({ type: 'error', message: 'No repo specified for download.' });
    return;
  }
  if (resolvePythonPath) pythonPath = await resolvePythonPath();
  if (signal.aborted) return;

  const verdicts = new Map();
  const verdictFor = async (target) => {
    if (!verdicts.has(target)) verdicts.set(target, await computeCacheVerdict(target, { verifyPinned, cachedFile }));
    return verdicts.get(target);
  };
  if (requiresHfToken && !(await runAccessPreflight(targets, verdictFor, { force, send, signal }))) return;

  const ctx = { send, signal, force, pythonPath, verifyPinned, firstSuccessWins, alreadyDownloadedMessage };
  await (firstSuccessWins ? runFallbackDownloads : runRequiredDownloads)(targets, verdictFor, ctx);
}
