/**
 * Creative Director's accepted clips and soundtrack on the shared HTML composition timeline.
 *
 * Storage: asset-file-db-indexed. The owning Creative Director record points to immutable
 * source files under data/creative-director and their rendered proofs. Pointers stay local.
 */
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { nullIfMissing } from '../../lib/codedError.js';
import { canonicalSnapshotChecksum } from '../../lib/snapshotChecksum.js';
import { assertVideoOwner } from '../../lib/creative/creativeDirectorVideoReview.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { findFfmpeg, generateThumbnail, runFfmpegProcess, safeUnder } from '../../lib/ffmpeg.js';
import { getInstanceId } from '../instanceIdentity.js';
import { DOCUMENT_RENDER_FPS as FPS } from '../musicVideo/composition/documentTiming.js';
import { getProject, mutateVideoProject } from './local.js';
import { reserveVideoAttempt, settleVideoAttempt, videoConfigurationRevision } from './videoExecution.js';
import { isToolFreeOneShotProvider } from '../../lib/provider/providerOneShotArgs.js';
import { requireFfmpeg } from '../../lib/ffmpeg/missing.js';

const namespace = 'creative-director';
const active = new Map();
const now = () => new Date().toISOString();
const blocked = message => new ServerError(message, { status: 409, code: 'VIDEO_COMPOSITION_BLOCKED' });

function orderedShots(project) {
  return [...(project.treatment?.scenes || [])].sort((a, b) => a.order - b.order);
}

/** A stopped or superseded production cannot publish a candidate or accept one. */
export function compositionBasis(project) {
  return canonicalSnapshotChecksum({
    configuration: videoConfigurationRevision(project),
    title: project.name,
    revision: project.videoWorkRevision || 0,
    execution: project.videoExecution?.id,
    cuts: project.directive && project.plan?.steps?.length
      ? project.plan.steps.map(step => [step.stepId, step.status, step.result?.jobId, step.args?.params?.durationSeconds])
      : orderedShots(project).map(shot => [shot.sceneId, shot.status, shot.renderedJobId, shot.durationSeconds, shot.intent, shot.prompt]),
    audio: project.videoExecution?.choices?.audio,
  });
}

function requireReady(project, instanceId, basis = compositionBasis(project)) {
  assertVideoOwner(project, instanceId);
  if (!project.videoDraft?.composition || project.status !== 'stitching' || !project.videoExecution?.authorized
    || project.videoExecution.inputRevision !== videoConfigurationRevision(project)
    || project.videoComposition?.readyBasis !== basis || compositionBasis(project) !== basis) {
    throw blocked('Composition is ready after all shots are accepted and production is active.');
  }
}

function patchComposition(id, instanceId, basis, change) {
  return mutateVideoProject(id, project => {
    requireReady(project, instanceId, basis);
    return { project: { ...project, videoComposition: change(project.videoComposition), updatedAt: now() } };
  });
}

/** Interior picture cuts are placed on distinct frames of the analyzed beat grid. */
export function compositionShots(project, clips, analysis, looks) {
  const last = project.targetDurationSeconds * FPS;
  if (last < clips.length) throw blocked('The video is too short to show every accepted shot.');
  const grid = [...new Set(analysis.beats.map(beat => Math.round(beat * FPS)))]
    .filter(frame => frame > 0 && frame < last).sort((a, b) => a - b);
  if (analysis.snapToBeats && grid.length < clips.length - 1) {
    throw blocked('The soundtrack has too few detected beats for these cuts. Choose another track or turn off beat snapping.');
  }
  const shots = project.directive && project.plan?.steps?.length ? [] : orderedShots(project);
  let nominal = 0;
  let start = 0;
  let nextBeat = 0;
  return clips.map((clip, index) => {
    nominal += clip.outSec - clip.inSec;
    const remaining = clips.length - index - 1;
    let end = remaining ? Math.min(last - remaining, Math.max(start + 1, Math.round(nominal * FPS))) : last;
    if (remaining && analysis.snapToBeats) {
      const limit = grid.length - remaining;
      while (nextBeat < limit && Math.abs(grid[nextBeat + 1] - end) < Math.abs(grid[nextBeat] - end)) nextBeat++;
      end = grid[nextBeat++];
    }
    const shot = shots[index];
    const sceneId = shot?.sceneId || `shot-${index + 1}`;
    const scene = {
      sceneId, order: index, label: shot?.intent || `Shot ${index + 1}`, visualIntent: shot?.prompt,
      visualLayer: 'footage', videoHistoryId: clip.clipId, startSec: start / FPS, endSec: end / FPS,
      filmLook: looks && Object.hasOwn(looks, sceneId) ? looks[sceneId] : null,
      compositionClip: { inSec: clip.inSec, outSec: clip.outSec, rate: (clip.outSec - clip.inSec) * FPS / (end - start) },
    };
    start = end;
    return scene;
  });
}

async function compositionBed(project, scratch, isCurrent, signal) {
  if (project.videoExecution.choices.audio.mode === 'silent') {
    return { path: null, analysis: { durationSec: project.targetDurationSeconds, beats: [], downbeats: [] } };
  }
  const { prepareVideoSoundtrack } = await import('./videoAudio.js');
  const { resolveMusicTrackPath } = await import('../pipeline/audioMux.js');
  const bed = await prepareVideoSoundtrack(project, isCurrent);
  const source = bed && await resolveMusicTrackPath(bed.filename);
  if (!source) throw blocked('The soundtrack could not be loaded. Check the selected track and retry.');
  const ffmpeg = requireFfmpeg(await findFfmpeg());
  const path = join(scratch, 'soundtrack.wav');
  const result = await runFfmpegProcess({ bin: ffmpeg, signal, args: ['-hide_banner', '-loglevel', 'error',
    '-stream_loop', '-1', '-i', source, '-vn', '-t', String(project.targetDurationSeconds), '-c:a', 'pcm_s16le', '-y', path] });
  if (!result.ok) throw blocked(`The soundtrack could not be prepared: ${result.reason}`);
  const { analyzeAudioFile } = await import('../../lib/audioAnalysis.js');
  const analysis = await analyzeAudioFile(path, { signal });
  if (!analysis) throw blocked('The soundtrack could not be analyzed. Choose another track.');
  return { path, analysis: { ...analysis, durationSec: project.targetDurationSeconds } };
}

async function pipelineVoiceLines(project, audioPath) {
  if (!audioPath || !project.sourceIssueId) return [];
  const { getIssue, ERR_NOT_FOUND } = await import('../pipeline/issues.js');
  const { selectPlacedVoLines } = await import('../pipeline/audioMux.js');
  const issue = await getIssue(project.sourceIssueId).catch(nullIfMissing(ERR_NOT_FOUND));
  return selectPlacedVoLines(issue?.stages?.audio?.lines);
}

function localDocument(projectId, document) {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(projectId)) throw blocked('Invalid production identifier.');
  const prefix = `${namespace}/${projectId}/composition/`;
  if (!document?.directory?.startsWith(prefix) || !/^doc-[a-z0-9]+-[a-f0-9]{8}$/.test(document.directory.slice(prefix.length))) {
    throw blocked('The composition document is missing from this install.');
  }
  return join(PATHS.data, document.directory);
}

const proofPath = (projectId, document) => `${localDocument(projectId, document)}.mp4`;

async function removeCandidate(projectId, document) {
  if (!document) return;
  await Promise.all([
    rm(proofPath(projectId, document), { force: true }),
    rm(localDocument(projectId, document), { recursive: true, force: true }),
  ]);
}

async function renderCandidate(project, input, instanceId, basis, version, signal) {
  const { loadHistory } = await import('../videoGen/history.js');
  const { prepareVideoClips } = await import('./videoAssembly.js');
  const { generateDirectorDocument } = await import('../musicVideo/composition/documentGeneration.js');
  const { encodeDocumentComposition, prepareDocumentRender } = await import('../musicVideo/composition/documentRender.js');
  const current = async () => {
    signal.throwIfAborted();
    const latest = await getProject(project.id);
    requireReady(latest, instanceId, basis);
    if (latest.videoComposition.running !== version || latest.videoExecution.authorizedAt !== project.videoExecution.authorizedAt) {
      throw blocked('Production changed during composition. Generate a new candidate.');
    }
    return latest;
  };
  if (project.voiceOverLines?.length && project.videoExecution.choices.audio.mode !== 'silent') {
    const { prepareProjectVoices } = await import('../pipeline/projectVoiceOver.js');
    await prepareProjectVoices(project.voiceOverLines, { endSec: project.targetDurationSeconds, signal });
  }
  const clips = await prepareVideoClips(project, await loadHistory());
  const cache = join(PATHS.data, 'cache');
  await mkdir(cache, { recursive: true });
  const scratch = await mkdtemp(join(cache, 'creative-director-composition-'));
  let draft;
  let persisted = false;
  try {
    const { path: audioPath, analysis } = await compositionBed(project, scratch, async () => Boolean(await current()), signal);
    const scenes = compositionShots(project, clips, { ...analysis, snapToBeats: Boolean(audioPath && project.videoDraft.composition.snapToBeats) }, input.shotLooks);
    const sections = scenes.map(({ sceneId, label, startSec, endSec }) => ({ id: sceneId, sceneId, label, startSec, endSec }));
    const timeline = { durationSec: project.targetDurationSeconds, fps: FPS, sections, beats: analysis.beats, downbeats: analysis.downbeats };
    const snapshot = {
      id: project.id, name: project.name, scenes, filmLook: input.filmLook || null, audioAnalysis: { ...analysis, sections },
      treatment: { brief: { aspectRatio: project.aspectRatio, concept: project.userStory }, styleLook: { direction: project.styleSpec } },
      composition: { mode: 'document' },
    };
    const issueLines = await pipelineVoiceLines(project, audioPath);
    const staleVoice = () => blocked('Pipeline voice-over changed. Regenerate the composition to hear the current mix.');
    const voiceBasis = canonicalSnapshotChecksum(issueLines);
    // The existing author validates and packages only deterministic functions. CD
    // owns the clip approvals, revision, proof and candidate pointer.
    const { document } = await generateDirectorDocument(project.id, { providerId: input.providerId, model: input.model }, {
      namespace, timeline,
      read: async () => { await current(); return snapshot; },
      runModel: async execute => {
        let receipt;
        let completed = false;
        try {
          const result = await execute(async ({ provider, model }) => {
            await current();
            assertAuthor(provider, model, input);
            receipt = await reserveVideoAttempt(project.id, {
              kind: 'composition', key: `composition:${version}`, expectedProductionRevision: project.videoWorkRevision || 0,
            });
            if (!receipt) throw blocked('Authoring could not start within the saved production authorization and limits.');
            await current();
          });
          completed = true;
          return result;
        } finally {
          if (receipt) await settleVideoAttempt(project.id, receipt.id, { status: completed ? 'completed' : 'failed' });
        }
      },
      publish: async (candidateDocument, verifyCurrent) => {
        await current();
        verifyCurrent(snapshot);
        return { project: snapshot, document: candidateDocument };
      },
    });
    draft = document;
    const renderProject = { ...snapshot, composition: { ...snapshot.composition, document } };
    const plan = await prepareDocumentRender(renderProject, { namespace });
    const outputPath = join(scratch, 'proof.mp4');
    const dimensions = await encodeDocumentComposition({ project: renderProject, plan, jobId: version, audioPath, outputPath, signal });
    if (audioPath && (project.voiceOverLines?.length || issueLines.length)) {
      const { mixProjectVoices } = await import('../pipeline/projectVoiceOver.js');
      await mixProjectVoices(outputPath, project.voiceOverLines || [], { durationSec: project.targetDurationSeconds, issueLines });
    }
    if (voiceBasis !== canonicalSnapshotChecksum(await pipelineVoiceLines(project, audioPath))) throw staleVoice();
    await current();
    const proof = proofPath(project.id, document);
    await withBackupAssetPublication(async () => {
      await rename(outputPath, proof);
      const candidate = { basis, voiceBasis, version, document, filmLook: input.filmLook || null,
        shotLooks: input.shotLooks || {}, width: dimensions.width, height: dimensions.height, fps: dimensions.fps };
      await mutateVideoProject(project.id, latest => {
        requireReady(latest, instanceId, basis);
        if (latest.videoComposition.running !== version || latest.videoExecution.authorizedAt !== project.videoExecution.authorizedAt) {
          throw blocked('Production changed during composition. Generate a new candidate.');
        }
        return { project: { ...latest, updatedAt: now(), videoComposition: { ...latest.videoComposition, candidate, error: null } } };
      });
      persisted = true;
    });
    await removeCandidate(project.id, project.videoComposition.candidate?.document).catch(error => {
      console.warn(`⚠️ Creative Director could not remove the prior composition candidate: ${error.message}`);
    });
  } finally {
    try {
      if (!persisted) await removeCandidate(project.id, draft);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
}

function assertAuthor(provider, model, input) {
  if (provider?.id !== input.providerId || model !== input.model || !isToolFreeOneShotProvider(provider)) {
    throw blocked('Choose an available model from an API or tool-free CLI provider.');
  }
}

/** Start explicit authoring. The existing project event carries completion and errors. */
export async function startVideoComposition(id, input) {
  const [project, instanceId] = await Promise.all([getProject(id), getInstanceId()]);
  if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  const basis = compositionBasis(project);
  requireReady(project, instanceId, basis);
  if (project.videoComposition.accepted || active.has(id)) throw blocked('A composition is being prepared or has already been accepted.');
  const { resolveMusicVideoLlm } = await import('../musicVideo/llmRoute.js');
  const { provider, selectedModel } = await resolveMusicVideoLlm({ providerId: input.providerId, model: input.model, stage: 'authoring' });
  assertAuthor(provider, selectedModel, input);
  if (active.has(id)) throw blocked('A composition is being prepared.');
  const version = randomUUID();
  const controller = new AbortController();
  active.set(id, controller);
  try {
    const { project: pending } = await patchComposition(id, instanceId, basis, state => {
      if (state.accepted) throw blocked('This composition has already been accepted.');
      return { ...state, running: version, error: null };
    });
    void renderCandidate(project, input, instanceId, basis, version, controller.signal)
      .catch(async error => {
        const latest = await getProject(id);
        if (latest?.status === 'stitching' && latest.videoComposition?.readyBasis === basis && latest.videoComposition?.running === version) {
          await patchComposition(id, instanceId, basis, state => ({ ...state, error: error.message }));
        }
      })
      .finally(async () => {
        await mutateVideoProject(id, current => {
          if (current.videoComposition?.running !== version) return { project: current, skipPersist: true };
          return { project: { ...current, updatedAt: now(), videoComposition: { ...current.videoComposition, running: null } } };
        }).finally(() => active.delete(id));
      })
      .catch(error => console.warn(`⚠️ Creative Director composition state update failed: ${error.message}`));
    return pending;
  } catch (error) {
    active.delete(id);
    throw error;
  }
}

export function cancelVideoComposition(id) {
  active.get(id)?.abort(blocked('Production paused during composition.'));
}

export async function videoCompositionProof(id, version) {
  const [project, instanceId] = await Promise.all([getProject(id), getInstanceId()]);
  if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  assertVideoOwner(project, instanceId);
  const candidate = project.videoDraft?.composition && (project.videoComposition?.candidate || project.videoComposition?.accepted);
  if (candidate?.version !== version || candidate.basis !== compositionBasis(project)) {
    throw new ServerError('Composition preview is unavailable. Generate a new candidate.', { status: 404, code: 'NOT_FOUND' });
  }
  const path = proofPath(id, candidate.document);
  if (!(await lstat(path).catch(() => null))?.isFile()) {
    throw new ServerError('Composition preview file is missing. Generate a new candidate.', { status: 404, code: 'NOT_FOUND' });
  }
  return path;
}

export async function acceptVideoComposition(id, version) {
  if (active.has(id)) throw blocked('Wait for the current composition render to finish.');
  await videoCompositionProof(id, version);
  const [project, instanceId] = await Promise.all([getProject(id), getInstanceId()]);
  if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  const result = await patchComposition(id, instanceId, compositionBasis(project), state => {
    if (state.candidate?.version !== version || state.accepted) throw blocked('The candidate changed. Preview the current version before accepting.');
    return { ...state, accepted: state.candidate, candidate: null };
  });
  const { runVideoAssembly } = await import('./videoAssembly.js');
  runVideoAssembly(id).catch(error => console.warn(`⚠️ Creative Director composition delivery failed: ${error.message}`));
  return result.project;
}

/** Promote the reviewed bytes through the existing Media History publication boundary. */
export async function publishVideoComposition(project, accepted, isCurrent) {
  const { loadHistory, mutateVideoHistory } = await import('../videoGen/history.js');
  const existing = (await loadHistory()).find(row => row.id === accepted.version);
  const existingPath = existing?.filename && safeUnder(PATHS.videos, existing.filename);
  if (existingPath && (await lstat(existingPath).catch(() => null))?.isFile()) return existing;
  const { validateVideoCut } = await import('./videoAssembly.js');
  const mode = project.videoExecution.choices.audio.mode;
  const lines = await pipelineVoiceLines(project, mode !== 'silent');
  const missing = !(await lstat(proofPath(project.id, accepted.document)).catch(() => null))?.isFile();
  if (missing || canonicalSnapshotChecksum(lines) !== accepted.voiceBasis) {
    const error = missing ? 'The accepted preview file is missing. Generate a new composition.' : 'Pipeline voice-over changed. Generate a new composition.';
    await patchComposition(project.id, project.videoOwnerInstanceId, accepted.basis, state => ({ ...state, accepted: null, error }));
    return null;
  }
  const filename = `creative-composition-${accepted.version}.mp4`;
  const target = join(PATHS.videos, filename);
  const entry = { id: accepted.version, filename, modelId: 'creative-director-composition',
    prompt: project.name, createdAt: now(), width: accepted.width, height: accepted.height,
    fps: accepted.fps, numFrames: project.targetDurationSeconds * accepted.fps };
  await mkdir(PATHS.videos, { recursive: true });
  return withBackupAssetPublication(async () => {
    if (!await isCurrent()) return null;
    const partial = join(dirname(target), `.${filename}.partial`);
    try {
      await copyFile(proofPath(project.id, accepted.document), partial, constants.COPYFILE_FICLONE);
      if (!await isCurrent()) return null;
      await rename(partial, target);
      try {
        await validateVideoCut(project, entry);
        entry.thumbnail = await generateThumbnail(target, accepted.version);
        if (!await isCurrent()) {
          await rm(target, { force: true });
          return null;
        }
        await mutateVideoHistory(history => [entry, ...history.filter(row => row.id !== entry.id)]);
      } catch (error) {
        await rm(target, { force: true });
        throw error;
      }
      return entry;
    } finally {
      await rm(partial, { force: true });
    }
  });
}
