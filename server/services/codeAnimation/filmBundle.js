/** Stream and restore standalone Production Films without executing their source. */
import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { link, lstat, mkdir, mkdtemp, open, readFile, readdir, rm, statfs } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { PATHS, syncDirectory } from '../../lib/fileUtils.js';
import { withTransaction } from '../../lib/db.js';
import { ServerError } from '../../lib/errorHandler.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { sendStagedBundle, withStagedBundleExport } from '../../lib/projectBundles/stagedBundleExport.js';
import { withTemporaryStoredZip64 } from '../../lib/projectBundles/seekableStoredZip64.js';
import { PRODUCTION_FILM_MAX_ITEMS, PRODUCTION_FILM_MAX_ZIP_ENTRIES } from '../../lib/projectBundles/productionFilmBundleLimits.js';
import { copyCheckedFile } from '../../lib/projectBundles/verifiedStagedFile.js';
import { snapshotFilmWorkspace } from '../film/bundleWorkspaceSnapshot.js';
import { activeBlenderJobs, hasBlenderSync } from '../film/jobs.js';
import { assertInsideWithoutSymlinks } from '../film/workspace.js';
import { exportSliceForRef } from '../catalogDB/facets.js';
import { filmBundleMediaAreas } from '../writersRoom/filmBundleReferences.js';
import { publishFilmBundleAssets } from '../writersRoom/filmBundleAssets.js';
import { catalogMediaPlan } from '../writersRoom/filmBundleImport.js';
import { linkFilmBundleCatalog } from '../writersRoom/filmBundleCatalogCommit.js';
import { HISTORY_UNCHANGED, mutateVideoHistory, readHistorySnapshot } from '../videoGen/history.js';
import { getInstanceId, UNKNOWN_INSTANCE_ID } from '../instanceIdentity.js';
import { emitCodeAnimationChanged } from './events.js';
import { requireFilmProject, codeAnimationFilmOwner } from './films.js';
import { createImportedFilmRecord } from './projectStore.js';
import { validateProductionFilmBundle } from './filmBundleManifest.js';

const bad = message => new ServerError(message, { status: 400, code: 'PRODUCTION_FILM_BUNDLE_INVALID' });
const conflict = message => new ServerError(message, { status: 409, code: 'PRODUCTION_FILM_BUNDLE_CONFLICT' });
const keyOf = (area, filename) => `${area}\u0000${filename}`;
const filmDirectory = id => join(PATHS.data, 'code-animation', 'films', id);

// These JSON indexes are read automatically when the restored workspace opens.
// Source files under src/ are retained as inert bytes, not parsed here.
async function validateWorkspaceIndexes(workspace, sources, project) {
  let total = 0, nodes = 0;
  for (const file of workspace.files) {
    if (!(file.path === 'manifest.json' || file.path === 'song.json' || (file.path.startsWith('renders/') && file.path.endsWith('.json')))) continue;
    if (file.size > 4 * 1024 * 1024 || (total += file.size) > 16 * 1024 * 1024) throw bad('Film workspace indexes exceed their limits');
    const bytes = await readFile(sources.get(file.sha256));
    let value;
    try { if (!isUtf8(bytes)) throw new Error('utf8'); value = JSON.parse(bytes.toString('utf8')); } catch { throw bad('Invalid Film workspace index'); }
    const pending = [{ value, depth: 0 }];
    while (pending.length) {
      const node = pending.pop();
      if (++nodes > 250000 || node.depth > 64) throw bad('Film workspace indexes exceed their nesting limits');
      if (!node.value || typeof node.value !== 'object') continue;
      for (const key of Object.keys(node.value)) {
        if (['__proto__', 'constructor', 'prototype'].includes(key)) throw bad('Unsafe Film workspace index key');
        pending.push({ value: node.value[key], depth: node.depth + 1 });
        if (nodes + pending.length > 250000) throw bad('Film workspace indexes exceed their nesting limits');
      }
    }
    if (file.path === 'manifest.json') {
      const { validateBlenderManifest } = await import('../film/manifest.js');
      const fps = Number.isFinite(value?.fps) && value.fps > 0 ? value.fps : project.film.timeline.fps;
      if (!validateBlenderManifest(value, { durationSec: 3600, fps }).manifest) throw bad('Invalid synced Film shot manifest');
    }
    if (/\/(?:stills|sheets|cuts)\.json$/.test(file.path) && !Array.isArray(value)) throw bad('Invalid Film render index');
  }
}


export async function streamProductionFilmBundle(id, res, { signal } = {}) {
  return withStagedBundleExport(async ({ snapshot }) => {
    const project = await requireFilmProject(id);
    const owner = await codeAnimationFilmOwner(id);
    if (activeBlenderJobs(owner).length || hasBlenderSync(owner)) throw conflict('Finish or cancel Film jobs before exporting');
    await assertInsideWithoutSymlinks(PATHS.data, owner.workspaceDir);
    const info = await lstat(owner.workspaceDir).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    const workspace = info ? await snapshotFilmWorkspace(owner.workspaceDir, snapshot, { signal, maxEntries: PRODUCTION_FILM_MAX_ITEMS }) : { directories: [], files: [] };
    const contents = new Map(workspace.files.map(file => [file.sha256, file.stagedPath]));
    const files = workspace.files.map(({ path, size, sha256 }) => ({ path, size, sha256 }));
    const catalog = await exportSliceForRef('production-film', id);
    const videoHistory = (await readHistorySnapshot()).filter(row => row?.codeAnimation?.kind === 'film' && row.codeAnimation.projectId === id);
    const references = [];
    const audio = project.film.audio;
    if (audio?.filename) references.push({ area: 'music', filename: audio.filename, path: join(audio.source === 'upload' ? PATHS.uploads : PATHS.music, audio.filename) });
    for (const refs of Object.values(project.film.motionReferences || {})) for (const ref of refs) references.push({ area: 'videos', filename: ref.filename, path: join(PATHS.videos, ref.filename) });
    for (const row of videoHistory) {
      references.push({ area: 'videos', filename: row.filename, path: join(PATHS.videos, row.filename) });
      if (row.thumbnail) references.push({ area: 'videoThumbnails', filename: row.thumbnail, path: join(PATHS.videoThumbnails, row.thumbnail) });
    }
    for (const retained of project.bundleImport?.media ?? []) {
      if (!retained || !/^[a-f0-9]{64}$/.test(retained.sha256 ?? '') || !Number.isSafeInteger(retained.size)) throw conflict('Invalid retained Film media provenance');
      references.push({ area: retained.area, filename: retained.localFilename, path: join(PATHS[retained.area] || '', retained.localFilename), expectedSha: retained.sha256, expectedSize: retained.size });
    }
    for (const item of catalog.ingredients) for (const media of item.media) {
      const area = filmBundleMediaAreas[media.kind];
      if (!area) throw conflict('Unsupported Production Film Catalog media');
      references.push({ area, filename: media.mediaKey, path: join(PATHS[area], media.mediaKey) });
    }
    // Validate filenames before opening their paths, even for local records.
    const { isFilmBundleAssetName } = await import('../writersRoom/filmBundleArchive.js');
    const assets = [], seen = new Set();
    for (const ref of references) {
      if (!isFilmBundleAssetName(ref.area, ref.filename)) throw conflict('Unsafe or unsupported Production Film media reference');
      const key = keyOf(ref.area, ref.filename);
      if (seen.has(key)) {
        if (ref.expectedSha) {
          const prior = assets.find(value => keyOf(value.area, value.filename) === key);
          if (prior.sha256 !== ref.expectedSha || prior.size !== ref.expectedSize) throw conflict('Retained Film media changed');
        }
        continue;
      }
      seen.add(key);
      const staged = await snapshot(ref.path);
      if (ref.expectedSha && (ref.expectedSha !== staged.sha256 || ref.expectedSize !== staged.size)) throw conflict('Retained Film media changed');
      assets.push({ area: ref.area, filename: ref.filename, size: staged.size, sha256: staged.sha256 });
      contents.set(staged.sha256, staged.path);
    }
    const manifest = { format: 'portos.production-film.bundle', version: 1, project: JSON.parse(JSON.stringify(project)), catalog, videoHistory,
      workspace: { exists: !!info, directories: workspace.directories, files }, assets };
    const plan = validateProductionFilmBundle(manifest);
    await validateWorkspaceIndexes(manifest.workspace, contents, project);
    catalogMediaPlan(catalog, plan.assets);
    if (activeBlenderJobs(owner).length || hasBlenderSync(owner)) throw conflict('Film jobs started during export');
    const after = await requireFilmProject(id);
    if (!isDeepStrictEqual(after, project)) throw conflict('Film project changed during export');
    const afterCatalog = await exportSliceForRef('production-film', id);
    if (!isDeepStrictEqual(afterCatalog.ingredients, catalog.ingredients)) throw conflict('Film Catalog links changed during export');
    const afterHistory = (await readHistorySnapshot()).filter(row => row?.codeAnimation?.kind === 'film' && row.codeAnimation.projectId === id);
    if (!isDeepStrictEqual(afterHistory, videoHistory)) throw conflict('Film video history changed during export');
    await sendStagedBundle(res, { manifest, contents, filename: 'portos-production-film.zip', signal, maxEntries: PRODUCTION_FILM_MAX_ZIP_ENTRIES });
  }, { signal });
}

async function regularDirectory(path) {
  try { await mkdir(path); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw conflict('Film workspace path conflicts with an existing file');
}

async function publishWorkspace(id, workspace, sources) {
  if (!workspace.exists) return;
  const root = filmDirectory(id), base = dirname(root);
  await assertInsideWithoutSymlinks(PATHS.data, base);
  await mkdir(base, { recursive: true });
  await assertInsideWithoutSymlinks(PATHS.data, root);
  await regularDirectory(root);
  const expected = new Set([...workspace.directories, ...workspace.files.map(file => file.path)]);
  async function checkExisting(dir, relative = '') {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (!expected.has(path) || (!entry.isDirectory() && !entry.isFile())) throw conflict('Existing Film workspace differs from the bundle');
      if (entry.isDirectory()) await checkExisting(join(dir, entry.name), path);
    }
  }
  await checkExisting(root);
  for (const path of [...workspace.directories].sort((a, b) => a.split('/').length - b.split('/').length)) {
    const target = join(root, ...path.split('/'));
    await assertInsideWithoutSymlinks(root, target);
    await regularDirectory(target);
  }
  let needed = 0;
  const missing = [];
  for (const file of workspace.files) {
    const target = join(root, ...file.path.split('/'));
    await assertInsideWithoutSymlinks(root, target);
    if (!await copyCheckedFile(target, file.sha256, file.size, undefined, { error: conflict })) { missing.push({ ...file, target }); needed += file.size; }
  }
  const space = await statfs(root), free = space.bavail * space.bsize;
  if (needed > free - Math.max(256 * 1024 * 1024, Math.floor(free * 0.05))) throw new ServerError('Insufficient space for Film workspace', { status: 507, code: 'BUNDLE_NO_SPACE' });
  const scratch = await mkdtemp(join(base, '.film-import-'));
  try {
    for (const [index, file] of missing.entries()) {
      const staged = join(scratch, String(index)), output = await open(staged, 'wx', 0o600);
      try {
        if (!await copyCheckedFile(sources.get(file.sha256), file.sha256, file.size, output, { error: conflict })) throw conflict('Film workspace source disappeared');
        await output.sync();
      } finally { await output.close(); }
      await assertInsideWithoutSymlinks(root, file.target);
      try { await link(staged, file.target); }
      catch (error) { if (error.code !== 'EEXIST' || !await copyCheckedFile(file.target, file.sha256, file.size, undefined, { error: conflict })) throw error; }
    }
    for (const path of [...workspace.directories].sort((a, b) => b.split('/').length - a.split('/').length)) await syncDirectory(join(root, ...path.split('/')));
    await syncDirectory(root);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

async function publishHistory(rows, published, stableId, projectId, timestamp) {
  const ids = new Map();
  const candidates = rows.map(source => {
    const id = stableId('video', source.id), video = published.get(keyOf('videos', source.filename));
    const thumb = source.thumbnail ? published.get(keyOf('videoThumbnails', source.thumbnail)) : null;
    if (!video || (source.thumbnail && !thumb)) throw bad('Film history media is missing');
    ids.set(source.id, id);
    const createdMs = Date.parse(source.createdAt);
    const createdAt = Number.isFinite(createdMs) && createdMs >= 0 && createdMs < 8e15 ? new Date(createdMs).toISOString() : timestamp;
    return { id, filename: video.filename, thumbnail: thumb?.filename ?? null, createdAt,
      modelId: 'production-film-bundle', prompt: typeof source.prompt === 'string' ? source.prompt.slice(0, 20000) : '',
      ...(Number.isFinite(source.durationSec) && source.durationSec >= 0 && source.durationSec <= 86400 ? { durationSec: source.durationSec } : {}),
      codeAnimation: { projectId, kind: 'film' } };
  });
  if (!candidates.length) return ids;
  await mutateVideoHistory(history => {
    let changed = false;
    for (const row of candidates) {
      const existing = history.filter(value => value?.id === row.id);
      if (existing.length > 1 || (existing.length && !isDeepStrictEqual(existing[0], row))) throw conflict('Film video history conflicts with an existing row');
      if (!existing.length) { history.push(row); changed = true; }
    }
    return changed ? history : HISTORY_UNCHANGED;
  }, { stampOrigin: false });
  return ids;
}

export async function importProductionFilmBundle(path, { signal } = {}) {
  try {
    return await withTemporaryStoredZip64(path, async archive => {
      const bytes = await archive.readSmall('manifest.json', 4 * 1024 * 1024);
      let raw;
      try { if (!isUtf8(bytes)) throw new Error('utf8'); raw = JSON.parse(bytes.toString('utf8')); } catch { throw bad('Invalid Film manifest'); }
      const plan = validateProductionFilmBundle(raw);
      const { manifest, project, digests, items, assets } = plan;
      const bySource = catalogMediaPlan(manifest.catalog, assets);
      const members = new Map(archive.entries.map(entry => [entry.name, entry.size]));
      if (members.size !== digests.size + 1 || [...digests].some(([sha, size]) => members.get(`assets/${sha}`) !== size)) throw bad('Film archive has missing or unexpected members');
      const space = await statfs(tmpdir()), free = space.bavail * space.bsize;
      const required = [...digests.values()].reduce((a, b) => a + b, 0);
      if (required > free - Math.max(256 * 1024 * 1024, Math.floor(free * 0.05))) throw new ServerError('Insufficient space to stage Film', { status: 507, code: 'BUNDLE_NO_SPACE' });
      const archiveHash = await archive.sha256(), sources = new Map();
      for (const sha of digests.keys()) sources.set(sha, await archive.extract(`assets/${sha}`, sha));
      await validateWorkspaceIndexes(manifest.workspace, sources, project);
      const instance = await getInstanceId();
      if (!instance || instance === UNKNOWN_INSTANCE_ID) throw conflict('Installation identity is unavailable');
      const stableId = (kind, source = '') => {
        const digest = createHash('sha256').update(JSON.stringify(['portos-production-film-v1', instance, archiveHash, kind, source])).digest().subarray(0, 16);
        digest[6] = (digest[6] & 0x0f) | 0x50;
        digest[8] = (digest[8] & 0x3f) | 0x80;
        const value = digest.toString('hex');
        return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
      };
      const id = stableId('project');
      const result = await withBackupAssetPublication(() => withTransaction(async client => {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`portos:production-film-import:${id}`]);
        const existing = await client.query('SELECT id, title, data FROM code_animation_projects WHERE id = $1', [id]);
        if (existing.rows[0]) {
          const row = existing.rows[0];
          if (row.data?.bundleImport?.archiveSha256 !== archiveHash || row.data?.bundleImport?.instanceId !== instance) throw conflict('Film project identity conflicts with an existing record');
          return { project: { ...row.data, id: row.id, title: row.title }, report: { reusedImport: true, catalog: row.data.bundleImport.catalogReport, notes: row.data.bundleImport.notes } };
        }
        await linkFilmBundleCatalog(id, items, { refKind: 'production-film', dryRun: true, client });
        const published = await publishFilmBundleAssets([...assets.values()], sources);
        await publishWorkspace(id, manifest.workspace, sources);
        const catalogReport = await linkFilmBundleCatalog(id, items, { refKind: 'production-film', mediaBySource: bySource, client });
        const sourceTime = Date.parse(project.createdAt);
        const timestamp = Number.isFinite(sourceTime) && sourceTime >= 0 && sourceTime < 8e15 ? new Date(sourceTime).toISOString() : '2000-01-01T00:00:00.000Z';
        const videos = await publishHistory(manifest.videoHistory, published, stableId, id, timestamp);
        const film = { ...project.film, importedCodeInert: true };
        if (film.audio?.filename) film.audio = { ...film.audio, source: 'track', filename: published.get(keyOf('music', film.audio.filename)).filename };
        film.motionReferences = Object.fromEntries(Object.entries(film.motionReferences || {}).map(([shot, refs]) => [shot, refs.map(ref => ({ ...ref, filename: published.get(keyOf('videos', ref.filename)).filename }))]));
        let acceptedOutput = null;
        if (project.acceptedOutput) {
          const accepted = project.acceptedOutput, video = published.get(keyOf('videos', accepted.filename));
          acceptedOutput = { ...accepted, videoId: videos.get(accepted.videoId), filename: video.filename, path: `/data/videos/${video.filename}`,
            thumbnail: accepted.thumbnail ? published.get(keyOf('videoThumbnails', accepted.thumbnail)).filename : null };
        }
        const notes = ['Source references to files outside the workspace are not resolved; review them before rerendering.',
          'External project links are retained in source provenance and are not activated.'];
        const data = { kind: 'film', title: project.title, film, ...(acceptedOutput ? { acceptedOutput } : {}),
          bundleImport: { archiveSha256: archiveHash, instanceId: instance, sourceProject: project, sourceCatalog: manifest.catalog,
            sourceVideoHistory: manifest.videoHistory, catalogReport, notes, media: [...assets.values()].map(asset => ({ ...asset, localFilename: published.get(keyOf(asset.area, asset.filename)).filename })) } };
        await createImportedFilmRecord(client, id, project.title, data);
        return { project: { ...data, id, title: project.title }, report: { reusedImport: false, catalog: catalogReport, notes } };
      }));
      emitCodeAnimationChanged(id);
      return result;
    }, { signal, maxEntries: PRODUCTION_FILM_MAX_ZIP_ENTRIES });
  } catch (error) { if (error.code === 'INVALID_STORED_ZIP64') throw bad('Malformed or unsupported Film ZIP64'); throw error; }
}
