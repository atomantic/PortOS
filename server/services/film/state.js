/**
 * The whole state of a project's Blender film, as `GET /:id/blender` and every
 * mutating answer return it: settings, tool readiness, the workspace, the
 * synced manifest, each shot's renders, cuts, jobs and notes. Reads the
 * project record, the workspace and in-memory jobs; starts no film job. The
 * tool section repeats the Code Animation execution report, whose first read
 * after a restart may re-run an unchanged configuration's own check. Inert
 * imported source skips that tool check until the user explicitly trusts it.
 */
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { blenderPlayableRender, blenderShotFrameRange, normalizeBlenderRecord } from '../../lib/musicVideo/musicVideoBlender.js';
import { readBlenderTool } from '../blenderWorkspace/toolState.js';
import { blenderMediaPath, blenderRendersDir, blenderSrcDir, blenderWorkspaceDir, blenderWorkspaceLabel, readBlenderJson, readRegularFileNames } from './workspace.js';
import { hashBlenderSources } from './hashing.js';
import { blenderFilmProblems, readBlenderManifest } from './manifest.js';
import { readBlenderRenders } from './renderIndex.js';
import { listBlenderJobs } from './jobs.js';
import { readBlenderMotionReferences } from './motionReferences.js';

export const BLENDER_NEEDS_TRUSTED_LOCAL = 'A Blender film renders on the GPU and writes into the project workspace, so it needs Blender in Trusted local mode. Switch the execution mode under Blender setup (Code Animation > Production, or this panel\'s Settings) and run the execution check.';

export const blenderCutsFile = (owner) => join(blenderRendersDir(owner), 'cuts', 'cuts.json');

const blenderToolState = () => readBlenderTool(BLENDER_NEEDS_TRUSTED_LOCAL);

function manifestState(manifest, { settings, sceneMap }, timeline, sources) {
  if (!manifest) return null;
  return {
    title: manifest.title || '',
    syncedAt: manifest.syncedAt || null,
    // The frame rate the shots were snapped to: renders wait for a sync when the setting moves off it.
    fps: manifest.fps ?? null,
    // What the film lets the operator set; the saved values are `settings.options`.
    options: manifest.options,
    shots: manifest.shots.map((shot) => ({
      id: shot.id, label: shot.label, start: shot.start, end: shot.end,
      ...(shot.renderer === 'code' ? { renderer: 'code', entry: shot.entry } : {}),
      ...(shot.space ? { space: shot.space } : {}),
      ...(shot.layers?.length ? { layers: shot.layers } : {}),
      ...(shot.handles ? { handles: shot.handles } : {}),
      set: shot.set || '', summary: shot.summary || '', action: shot.action || '', staging: shot.staging || '',
      camera: shot.camera || '', transition: shot.transition || '',
      frames: blenderShotFrameRange(shot, settings.fps).frameCount,
      sceneId: sceneMap[shot.id] || null,
    })),
    problems: blenderFilmProblems(manifest, {
      fps: settings.fps, durationSec: timeline.durationSec,
      cutEffects: timeline.cutEffects?.(manifest) || [],
    }),
    srcChanged: manifest.srcHash !== sources.tree,
  };
}

async function readCutEntries(owner) {
  const dir = join(blenderRendersDir(owner), 'cuts');
  const [listed, regularFiles] = await Promise.all([
    readBlenderJson(blenderCutsFile(owner), []),
    readRegularFileNames(dir),
  ]);
  const entries = [];
  for (const cut of Array.isArray(listed) ? listed : []) {
    if (typeof cut?.file !== 'string' || !/^(preview|final)-[0-9A-Za-z-]+\.mp4$/.test(cut.file)) continue;
    if (!regularFiles.has(cut.file)) continue;
    entries.push({ cut, file: blenderMediaPath(owner, join(dir, cut.file)) });
  }
  return entries;
}

function cutsState(entries, renders) {
  return entries
    .map(({ cut, file }) => ({
      id: cut.id, quality: cut.quality, file, createdAt: cut.createdAt,
      durationSec: cut.durationSec, missing: cut.missing || [], stale: cut.stale || [], filmLook: cut.filmLook === true,
      // `missing` and `stale` are what the cut was made from. A shot rendered since it was
      // started is not in this cut at all: the cut shows its older picture (or black), however current it was then.
      rerendered: Object.entries(renders).filter(([, render]) => String(blenderPlayableRender(render[cut.quality])?.finishedAt || '') > String(cut.createdAt))
        .map(([shotId]) => shotId),
    }))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/** The state of `project`'s Blender film. */
async function buildBlenderState(owner) {
  const record = normalizeBlenderRecord(await owner.readRecord());
  // A state read of imported source must not rearm the automatic Blender setup check.
  const inertTool = { ready: false, reason: 'Imported film source is inert on this installation.', executionMode: null, engine: null, version: null };
  const [sources, tool, manifest, workspaceInfo, filmFileInfo, timeline] = await Promise.all([
    hashBlenderSources(owner),
    record.importedCodeInert ? inertTool : blenderToolState(),
    readBlenderManifest(owner),
    lstat(blenderWorkspaceDir(owner)).catch(() => null),
    lstat(join(blenderSrcDir(owner), 'film.py')).catch(() => null),
    owner.timeline(),
  ]);
  const exists = workspaceInfo?.isDirectory() === true;
  const hasFilm = filmFileInfo?.isFile() === true;
  // The stored shots (with their `deps`) decide staleness, not the presented ones.
  const [renders, motionReferences, cutEntries] = await Promise.all([
    manifest ? readBlenderRenders(owner, manifest, { settings: record.settings, sources, skipCodeClosures: record.importedCodeInert === true }) : {},
    readBlenderMotionReferences(owner, record, manifest),
    readCutEntries(owner),
  ]);
  return {
    ...(record.importedCodeInert === true ? { importedCodeInert: true } : {}),
    settings: record.settings,
    tool,
    workspace: {
      exists,
      dir: blenderWorkspaceLabel(owner),
      // Where this machine keeps it, for the operator and a coding agent to open.
      path: blenderWorkspaceDir(owner),
      hasFilm,
      files: sources.files.size,
    },
    manifest: manifestState(manifest, record, timeline, sources),
    renders,
    // Whether the project's final video is behind these renders (null: no final joined from this film).
    finalStale: null,
    cuts: cutsState(cutEntries, renders),
    jobs: listBlenderJobs(owner),
    // A shot that left the film keeps its note in the record; the state lists the film's own shots only.
    notes: Object.fromEntries((manifest?.shots || []).flatMap(({ id }) => (record.notes[id] ? [[id, record.notes[id]]] : []))),
    motionReferences,
  };
}

export async function getBlenderState(owner) {
  return buildBlenderState(owner);
}
