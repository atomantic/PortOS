import { join } from 'node:path';
import { readFile, readdir } from 'node:fs/promises';
import { PATHS, atomicWrite, ensureDir, safeJSONParse, tryReadFile, rmGuarded } from '../../lib/fileUtils.js';
import { ANALYSIS_KINDS } from '../../lib/writersRoomPresets.js';
import { createRevisionCache, fileRevision } from '../../lib/fileRevisionCache.js';
import { createRecordWriteQueue } from '../../lib/fileWriteQueue.js';
import { writersRoomEvents } from '../writersRoomEvents.js';
import { assertValidWorkId, nowIso } from './_shared.js';

// Analysis id == kind. Each work keeps at most one snapshot per kind on disk
// (a successful re-run overwrites the previous snapshot via atomicWrite).
export const isValidAnalysisId = (id) => typeof id === 'string' && ANALYSIS_KINDS.includes(id);
const LEGACY_ANALYSIS_ID_RE = /^wr-analysis-[0-9a-f-]+$/i;

const root = () => join(PATHS.data, 'writers-room');
const analysisDir = (workId) => {
  // Defense-in-depth: refuse path-traversal-shaped workIds before
  // interpolating them into the on-disk path. Mirrors the guard in
  // characters.js / places.js.
  assertValidWorkId(workId);
  return join(root(), 'works', workId, 'analysis');
};
const analysisPath = (workId, id) => join(analysisDir(workId), `${id}.json`);

// ---------- storage ----------

export async function listAnalysisIds(workId) {
  const dir = analysisDir(workId);
  await ensureDir(dir);
  // A directory that cannot be listed must not read as "no analyses": media cleanup deletes on that answer.
  const entries = await readdir(dir, { withFileTypes: true }).catch((err) => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  return entries
    .filter((e) => e.isFile() && e.name.endsWith('.json'))
    .map((e) => e.name.replace(/\.json$/, ''))
    .filter(isValidAnalysisId);
}

export async function loadAnalysis(workId, id) {
  const content = await readFile(analysisPath(workId, id), 'utf-8').catch((err) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (content === null) return null;
  const parsed = safeJSONParse(content, null, { allowArray: false, logError: true, context: analysisPath(workId, id) });
  // `allowArray: false` only rejects a root array — a bare JSON scalar
  // (corrupted analysis) still parses, and callers spread this into a
  // response object, so guard for a genuine object here.
  return parsed && typeof parsed === 'object' ? parsed : null;
}

const searchLoglines = createRevisionCache();

export async function loadWorkSearchLogline(workId) {
  const id = 'evaluate';
  const path = analysisPath(workId, id);
  const revision = await fileRevision(path);
  if (revision === null) return null;
  const cached = searchLoglines.get(path, revision);
  if (cached !== undefined) return cached;
  const analysis = await loadAnalysis(workId, id);
  const logline = analysis?.status === 'succeeded' ? analysis.result?.logline ?? null : null;
  searchLoglines.set(path, revision, logline);
  return logline;
}

// Serializes load→modify→save cycles per analysis FILE (`workId:analysisId`) so concurrent
// read-modify-write callers (HTTP route, media-job hook) can't clobber each other's edits.
export const withAnalysisLock = createRecordWriteQueue();

export async function saveAnalysis(workId, snapshot) {
  await ensureDir(analysisDir(workId));
  await atomicWrite(analysisPath(workId, snapshot.id), snapshot);
  // Analysis files move no database row, so this is how the media usage index hears of a new scene picture.
  writersRoomEvents.emit('work-changed', { workId, draftId: snapshot.draftVersionId ?? null, part: 'analysis' });
}

// ---------- startup recovery ----------

// Walk every wr-analysis-<uuid>.json file in a work's analysis dir, group by
// kind, keep the latest per kind (by completedAt|createdAt), rewrite as
// <kind>.json, and delete the legacy files. Idempotent — once a work has
// been migrated the dir contains only <kind>.json so this is a noop.
async function migrateLegacyAnalyses(workId) {
  const dir = analysisDir(workId);
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const legacy = entries
    .filter((e) => e.isFile() && e.name.endsWith('.json'))
    .map((e) => e.name.replace(/\.json$/, ''))
    .filter((id) => LEGACY_ANALYSIS_ID_RE.test(id));
  if (legacy.length === 0) return 0;
  const loaded = (await Promise.all(legacy.map(async (id) => {
    const path = join(dir, `${id}.json`);
    const content = await tryReadFile(path);
    if (content === null) return null;
    const parsed = safeJSONParse(content, null, { allowArray: false, logError: true, context: path });
    // `allowArray: false` only rejects a root array — a bare JSON scalar
    // (corrupted legacy file) still parses, so also guard the shape here.
    return parsed && typeof parsed === 'object' ? { id, snapshot: parsed } : null;
  }))).filter(Boolean);

  const latestPerKind = new Map();
  for (const { snapshot } of loaded) {
    if (!ANALYSIS_KINDS.includes(snapshot.kind)) continue;
    const ts = snapshot.completedAt || snapshot.createdAt || '';
    const prev = latestPerKind.get(snapshot.kind);
    if (!prev || ts > prev.ts) latestPerKind.set(snapshot.kind, { snapshot, ts });
  }

  for (const [kind, { snapshot }] of latestPerKind) {
    await saveAnalysis(workId, { ...snapshot, id: kind });
  }
  await Promise.all(legacy.map((id) => rmGuarded(join(dir, `${id}.json`)).catch(() => {})));
  return legacy.length;
}

/**
 * Boot-time housekeeping for analyses:
 *   1. Migrate any legacy wr-analysis-<uuid>.json snapshots into the per-kind
 *      layout (one snapshot per kind, file named <kind>.json).
 *   2. Mark any `running` snapshot or `attempt` as `failed` — a server restart
 *      kills in-flight LLM calls but the pre-call record is already on disk, so
 *      without this the UI would spin forever on a phantom row.
 * Idempotent; called fire-and-forget at boot.
 */
export async function recoverStuckAnalyses() {
  const worksRoot = join(root(), 'works');
  const workEntries = await readdir(worksRoot, { withFileTypes: true }).catch(() => []);
  let migrated = 0;
  let recovered = 0;
  await Promise.all(
    workEntries
      .filter((e) => e.isDirectory())
      .map(async (entry) => {
        migrated += await migrateLegacyAnalyses(entry.name).catch(() => 0);
        const ids = await listAnalysisIds(entry.name).catch(() => []);
        await Promise.all(ids.map((id) => withAnalysisLock(`${entry.name}:${id}`, async () => {
          const a = await loadAnalysis(entry.name, id);
          const failed = { status: 'failed', error: 'Server restarted while this analysis was running', completedAt: nowIso() };
          if (a?.status === 'running') await saveAnalysis(entry.name, { ...a, ...failed });
          else if (a?.attempt?.status === 'running') {
            await saveAnalysis(entry.name, { ...a, attempt: { ...failed, createdAt: a.attempt.createdAt } });
          } else return;
          recovered += 1;
        })));
      })
  );
  if (migrated > 0) console.log(`📝 wr: migrated ${migrated} legacy analysis file(s) to per-kind layout`);
  if (recovered > 0) console.log(`📝 wr: recovered ${recovered} stuck analysis snapshot(s) on boot`);
}
