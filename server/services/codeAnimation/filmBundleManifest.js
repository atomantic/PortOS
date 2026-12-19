/** Nonexecuting validation of the standalone Production Film bundle manifest. */
import { z } from '../../lib/schema/index.js';
import { PRODUCTION_FILM_MAX_ITEMS } from '../../lib/projectBundles/productionFilmBundleLimits.js';
import { isDeepStrictEqual } from 'node:util';
import { normalizeBlenderMotionReferences } from '../../lib/musicVideo/musicVideoBlender.js';
import { ServerError } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { createFilmSchema } from '../../lib/codeAnimation/films.js';
import { filmBundleCatalogSchema } from '../../lib/projectBundles/filmBundleCatalogValidation.js';
import { isFilmBundleAssetName } from '../writersRoom/filmBundleArchive.js';
import { filmBundleMediaAreas } from '../writersRoom/filmBundleReferences.js';
import { isPortableFilmWorkspacePath } from '../film/bundleWorkspaceSnapshot.js';
import { isValidVideoHistoryId } from '../../lib/video/videoHistoryReadValidation.js';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const size = z.number().int().min(0).max(50 * 1024 ** 3);
const file = z.strictObject({ path: z.string(), size, sha256: hash });
const asset = z.strictObject({ area: z.enum(['images', 'imageRefs', 'videos', 'videoThumbnails', 'music', 'audio', 'models']), filename: z.string(), size, sha256: hash });
const envelope = z.strictObject({ format: z.literal('portos.production-film.bundle'), version: z.literal(1),
  project: z.unknown(), catalog: z.unknown(), workspace: z.strictObject({ exists: z.boolean(), directories: z.array(z.string()).max(PRODUCTION_FILM_MAX_ITEMS), files: z.array(file).max(PRODUCTION_FILM_MAX_ITEMS) }),
  assets: z.array(asset).max(PRODUCTION_FILM_MAX_ITEMS), videoHistory: z.array(z.unknown()).max(1000) });
const idPattern = /^[A-Za-z0-9_-]{1,100}$/;
const fail = message => new ServerError(message, { status: 400, code: 'PRODUCTION_FILM_BUNDLE_INVALID' });
const keyOf = (area, filename) => `${area}\u0000${filename}`;
const record = value => value && typeof value === 'object' && !Array.isArray(value);

export function validateProductionFilmBundle(raw) {
  const parsed = envelope.safeParse(raw);
  if (!parsed.success) throw fail('Invalid Production Film bundle manifest');
  const manifest = parsed.data;
  const pending = [{ value: manifest, depth: 0 }];
  let visited = 0;
  while (pending.length) {
    const { value, depth } = pending.pop();
    if (++visited > 100000 || depth > 64) throw fail('Production Film manifest exceeds nesting limits');
    if (!value || typeof value !== 'object') continue;
    for (const key of Object.keys(value)) {
      if (['__proto__', 'constructor', 'prototype'].includes(key)) throw fail('Unsafe manifest key');
      pending.push({ value: value[key], depth: depth + 1 });
      if (pending.length + visited > 100000) throw fail('Production Film manifest exceeds nesting limits');
    }
  }
  const project = manifest.project;
  if (!record(project) || project.kind !== 'film' || !idPattern.test(project.id || '') || !record(project.film)) throw fail('Invalid Production Film project');
  validateRequest(createFilmSchema, { title: project.title, timeline: project.film.timeline });
  if (project.createdAt != null && (typeof project.createdAt !== 'string' || project.createdAt.length > 100)) throw fail('Invalid Film project timestamp');
  const audio = project.film.audio;
  if (!record(audio) || (audio.filename != null && (!['track', 'upload'].includes(audio.source) || !isFilmBundleAssetName('music', audio.filename)))) throw fail('Unsupported Film soundtrack');
  const workspace = manifest.workspace;
  if (workspace.files.some(file => file.path.toLowerCase() === 'renders/pending.json')) throw fail('Pending Film renders cannot be transferred; finish or cancel them first');
  if ((!workspace.exists && (workspace.files.length || workspace.directories.length)) || workspace.files.length + workspace.directories.length > PRODUCTION_FILM_MAX_ITEMS) throw fail('Invalid Film workspace');
  const names = new Map();
  for (const [kind, paths] of [['directory', workspace.directories], ['file', workspace.files.map(value => value.path)]]) for (const path of paths) {
    if (!isPortableFilmWorkspacePath(path)) throw fail('Unsafe Film workspace path');
    const folded = path.normalize('NFC').toLowerCase();
    if (names.has(folded)) throw fail('Duplicate Film workspace path');
    names.set(folded, { kind, path });
  }
  for (const { path } of names.values()) {
    const parts = path.split('/');
    for (let index = 1; index < parts.length; index++) {
      const parent = parts.slice(0, index).join('/');
      const entry = names.get(parent.normalize('NFC').toLowerCase());
      if (!entry || entry.kind !== 'directory' || entry.path !== parent) throw fail('Film workspace parent directory is missing');
    }
  }
  const assets = new Map();
  for (const entry of manifest.assets) {
    if (!isFilmBundleAssetName(entry.area, entry.filename) || assets.has(keyOf(entry.area, entry.filename))) throw fail('Unsafe or duplicate Film media');
    assets.set(keyOf(entry.area, entry.filename), entry);
  }
  const used = new Set();
  const need = (area, filename) => { const key = keyOf(area, filename), value = assets.get(key); if (!value) throw fail('Referenced Film media is missing'); used.add(key); return value; };
  if (audio.filename) need('music', audio.filename);
  if (project.bundleImport !== undefined) {
    if (!record(project.bundleImport) || !Array.isArray(project.bundleImport.media) || project.bundleImport.media.length > PRODUCTION_FILM_MAX_ITEMS) throw fail('Invalid retained Film media');
    for (const retained of project.bundleImport.media) {
      if (!record(retained) || !isFilmBundleAssetName(retained.area, retained.localFilename)) throw fail('Invalid retained Film media');
      const found = need(retained.area, retained.localFilename);
      if (found.sha256 !== retained.sha256 || found.size !== retained.size) throw fail('Retained Film media changed');
    }
  }
  const motion = project.film.motionReferences ?? {};
  if (!record(motion) || !isDeepStrictEqual(motion, normalizeBlenderMotionReferences(motion))) throw fail('Invalid motion references');
  for (const refs of Object.values(motion)) {
    if (!Array.isArray(refs) || refs.length > 100) throw fail('Invalid motion references');
    for (const ref of refs) { if (!record(ref) || typeof ref.filename !== 'string') throw fail('Invalid motion reference'); need('videos', ref.filename); }
  }
  const videos = new Map();
  for (const row of manifest.videoHistory) {
    if (!record(row) || (row.createdAt != null && (typeof row.createdAt !== 'string' || row.createdAt.length > 100)) || !isValidVideoHistoryId(row.id) || videos.has(row.id) || !isFilmBundleAssetName('videos', row.filename)
      || (row.thumbnail && !isFilmBundleAssetName('videoThumbnails', row.thumbnail))) throw fail('Invalid Film video history');
    need('videos', row.filename);
    if (row.thumbnail) need('videoThumbnails', row.thumbnail);
    videos.set(row.id, row);
  }
  if (project.acceptedOutput) {
    const accepted = project.acceptedOutput;
    if (!record(accepted) || !videos.has(accepted.videoId) || videos.get(accepted.videoId).filename !== accepted.filename
      || (accepted.thumbnail || null) !== (videos.get(accepted.videoId).thumbnail || null)) throw fail('Accepted Film output history is missing or inconsistent');
    const output = need('videos', accepted.filename);
    if (accepted.renderHash != null && accepted.renderHash !== output.sha256) throw fail('Accepted Film output checksum differs from its record');
  }
  const catalog = manifest.catalog;
  if (!record(catalog) || catalog.version !== 1 || catalog.ref?.kind !== 'production-film' || catalog.ref?.id !== project.id
    || !Array.isArray(catalog.ingredients) || catalog.ingredients.length > 500) throw fail('Invalid Production Film Catalog slice');
  const grouped = new Map();
  for (const entry of catalog.ingredients) {
    if (!record(entry) || !Array.isArray(entry.media) || !Array.isArray(entry.tags) || typeof entry.roleForExportedRef !== 'string') throw fail('Invalid Catalog item');
    const base = { id: entry.id, type: entry.type, name: entry.name, payload: entry.payload, tags: entry.tags };
    const existing = grouped.get(entry.id);
    if (existing && !isDeepStrictEqual(existing.base, base)) throw fail('Conflicting Catalog records');
    const item = existing || { base, roles: [], media: [] };
    if (!existing) grouped.set(entry.id, item);
    item.roles.push(entry.roleForExportedRef);
    for (const media of entry.media) {
      const area = filmBundleMediaAreas[media?.kind];
      if (!area || typeof media.mediaKey !== 'string') throw fail('Unsupported Catalog media');
      const referenced = need(area, media.mediaKey);
      if (!item.media.some(value => value.kind === media.kind && value.sha256 === referenced.sha256)) item.media.push({ kind: media.kind, sha256: referenced.sha256 });
    }
  }
  if (used.size !== assets.size) throw fail('Unreferenced Film media');
  const items = [...grouped.values()].map(({ base, roles, media }) => ({ ...base, roles: [...new Set(roles)], media }));
  validateRequest(filmBundleCatalogSchema, { workId: project.id, items });
  const digests = new Map();
  let total = 0;
  for (const entry of [...workspace.files, ...manifest.assets]) {
    const previous = digests.get(entry.sha256);
    if (previous !== undefined && previous !== entry.size) throw fail('Conflicting asset sizes');
    if (previous === undefined) { digests.set(entry.sha256, entry.size); total += entry.size; }
  }
  if (digests.size > PRODUCTION_FILM_MAX_ITEMS || !Number.isSafeInteger(total) || total > 100 * 1024 ** 3) throw fail('Film assets exceed bundle limits');
  return { manifest, project, assets, items, digests, videos };
}
