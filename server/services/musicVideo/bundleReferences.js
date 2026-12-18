/** Bounded reference walk for native Music Video bundles. No imported source is run. */
import { ServerError } from '../../lib/errorHandler.js';
import { projectTakeAssets } from './mediaPool.js';
import { isDeterministicCodeSource } from '../../lib/musicVideo/musicVideoValidation.js';

const fail = message => new ServerError(message, { status: 422, code: 'MUSIC_VIDEO_BUNDLE_UNSUPPORTED' });
const imageKey = key => /imageids?$/i.test(key) && !/jobid$/i.test(key);
const videoKey = key => /(?:video|render)historyid$/i.test(key);
const empty = value => value == null || value === '' || (Array.isArray(value) && !value.length);
const imageKind = kind => kind === 'image' || kind === 'endImage';
const refKind = value => value?.kind === 'video' ? 'video' : imageKind(value?.kind) ? 'image'
  : ['plate', 'endPlate', 'referenceImage'].includes(value?.role) ? 'image' : null;

/** Refuse modes and live external jobs until their import boundary can retain them safely. */
export function assertSupportedMusicVideoBundle(project) {
  if (!project || typeof project !== 'object' || Array.isArray(project) || !/^mv-[A-Za-z0-9_-]{1,100}$/.test(project.id || '')
    || typeof project.name !== 'string' || !project.name.trim() || project.name.length > 200 || !Array.isArray(project.scenes) || project.scenes.length > 2000
    || project.scenes.some(scene => !scene || typeof scene !== 'object' || Array.isArray(scene))) throw fail('Invalid Music Video project');
  const record = value => value && typeof value === 'object' && !Array.isArray(value);
  if ((project.composition != null && !record(project.composition))
    || project.scenes.some(scene => scene.takes != null && (!Array.isArray(scene.takes) || scene.takes.length > 1000))
    || ['createdAt', 'updatedAt'].some(key => project[key] != null && (typeof project[key] !== 'string' || project[key].length > 100))
    || (project.trackId != null && (typeof project.trackId !== 'string' || project.trackId.length > 128))
    || (project.uploadedAudioFilename != null && typeof project.uploadedAudioFilename !== 'string')) throw fail('Invalid Music Video project fields');
  const composition = project.composition || {};
  if (composition.mode === 'eidoverse' || composition.eidoverseScene) throw fail('This Music Video depends on an Eidoverse scene; that external dependency is not yet supported by the bundle');
  if (composition.mode === 'document' || composition.document || composition.documentDraft) throw fail('Music Video composition documents and drafts are not yet supported by the bundle');
  if (composition.mode === 'blender' || project.blender) throw fail('Music Video Blender workspaces are not yet supported by the bundle');
  if (!['concat', 'composed', 'code'].includes(composition.mode || 'concat') || project.scenes.some(scene => scene?.codeClip || scene?.visualLayer === 'code')) {
    throw fail('This Music Video contains a mode or code-driven shot not yet supported by the bundle');
  }
  if (composition.codeVideo) {
    const code = composition.codeVideo;
    if (!record(code) || !Array.isArray(code.sections) || code.sections.length > 40
      || code.sections.some(section => !record(section) || typeof section.id !== 'string' || !section.id || section.id.length > 64 || !isDeterministicCodeSource(section.source))
      || new Set(code.sections.map(section => section.id)).size !== code.sections.length) throw fail('Invalid Music Video code sections');
  }
  if (project.status === 'rendering' || project.renderResume || project.renderingOn || project.renderPartialFilename
    || project.autonomousRun || (Array.isArray(project.productionRuns) && project.productionRuns.some(run => ['running', 'queued'].includes(run?.status)))) {
    throw fail('Finish or stop active Music Video jobs before exporting');
  }
  if (project.concept?.universeId || project.concept?.characterStyleId || project.visualSpec?.moodBoardId
    || project.automation?.moodBoardId || project.sourceFilm) {
    throw fail('This Music Video contains external project dependencies not yet supported by the bundle');
  }
  if (project.midiTranscription || project.vocalStemFilename || project.soundBed || (project.audioLayers && !empty(project.audioLayers))
    || (project.devArtifacts && !empty(project.devArtifacts)) || project.publishKit || (project.excerpts && !empty(project.excerpts))
    || (project.dcpExports && !empty(project.dcpExports)) || project.songRevision) {
    throw fail('This Music Video contains media or external project dependencies not yet supported by the bundle');
  }
}

/** Gather all referenced image/video identities; explicitly reject untyped asset IDs. */
export function collectMusicVideoReferences(project, collection, history) {
  assertSupportedMusicVideoBundle(project);
  const images = new Set(), videos = new Set();
  for (const asset of projectTakeAssets(project)) (asset.kind === 'video' ? videos : images).add(asset.ref);
  for (const item of collection?.items || []) {
    if (!['image', 'video'].includes(item.kind) || typeof item.ref !== 'string' || !item.ref) throw fail('Unsupported Music Video collection item');
    (item.kind === 'video' ? videos : images).add(item.ref);
  }
  for (const row of history || []) if (row?.musicVideo?.projectId === project.id || row?.musicVideoProjectId === project.id) videos.add(row.id);
  const unknown = [];
  const walk = (value, key = '', parent = null, depth = 0) => {
    if (depth > 64) throw fail('Music Video reference nesting exceeds its limit');
    if (value == null || key === 'bundleImport') return;
    if (imageKey(key)) {
      const values = Array.isArray(value) ? value : [value];
      if (values.some(ref => typeof ref !== 'string' || !ref)) throw fail('Invalid Music Video image reference');
      for (const ref of values) images.add(ref);
      return;
    }
    if (videoKey(key)) {
      if (typeof value !== 'string' || !value) throw fail('Invalid Music Video video reference');
      videos.add(value); return;
    }
    if (key === 'assetMarks' && value && typeof value === 'object' && !Array.isArray(value)) {
      for (const entry of Object.keys(value)) {
        const match = /^(image|video):(.+)$/.exec(entry);
        if (!match) throw fail('Unsupported Music Video asset mark');
        (match[1] === 'image' ? images : videos).add(match[2]);
      }
      return;
    }
    if (key === 'assetId' && typeof value === 'string' && value) {
      const kind = refKind(parent);
      if (kind) (kind === 'image' ? images : videos).add(value);
      else unknown.push(value);
      return;
    }
    if (Array.isArray(value)) { for (const item of value) walk(item, '', value, depth + 1); return; }
    if (typeof value === 'object') for (const [child, item] of Object.entries(value)) {
      if (['__proto__', 'constructor', 'prototype'].includes(child)) throw fail('Unsafe Music Video project key');
      if (!empty(item)) walk(item, child, value, depth + 1);
    }
  };
  walk(project);
  for (const id of unknown) if (images.has(id) === videos.has(id)) throw fail('An untyped Music Video asset reference cannot be resolved safely');
  return { images, videos };
}

/** Rewrite only recognized references; source provenance is kept separately by the importer. */
export function remapMusicVideoReferences(project, { images, videos, catalog }) {
  const map = (kind, ref) => {
    const target = (kind === 'image' ? images : videos).get(ref);
    if (!target) throw fail(`A Music Video ${kind} reference is missing`);
    return target;
  };
  const walk = (value, key = '', parent = null, depth = 0) => {
    if (depth > 64) throw fail('Music Video reference nesting exceeds its limit');
    if (value == null || key === 'bundleImport') return value;
    if (imageKey(key) && !empty(value)) return Array.isArray(value) ? value.map(ref => map('image', ref)) : map('image', value);
    if (videoKey(key) && !empty(value)) return map('video', value);
    if (key === 'ingredientId' && typeof value === 'string' && value) {
      if (!catalog.has(value)) throw fail('Music Video refers to an absent Catalog identity');
      return catalog.get(value);
    }
    if (key === 'assetId' && typeof value === 'string' && value) {
      const kind = refKind(parent) || (images.has(value) !== videos.has(value) ? (images.has(value) ? 'image' : 'video') : null);
      if (!kind) throw fail('An untyped Music Video asset reference cannot be resolved safely');
      return map(kind, value);
    }
    if (key === 'assetMarks' && value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).map(([entry, mark]) => {
        const match = /^(image|video):(.+)$/.exec(entry);
        if (!match) throw fail('Unsupported Music Video asset mark');
        return [`${match[1]}:${map(match[1], match[2])}`, mark];
      }));
    }
    if (Array.isArray(value)) return value.map(item => walk(item, '', value, depth + 1));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([child, item]) => [child, walk(item, child, value, depth + 1)]));
    return value;
  };
  return walk(project);
}
