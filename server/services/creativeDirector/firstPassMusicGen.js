/**
 * Creative Director — first-pass music-bed generation (#1928).
 *
 * Decides whether to render, derives the prompt, and enqueues it on the media job
 * queue's `'audio'` kind (generation is the Pipeline Audio stage's `generateMusic`).
 * The track attaches to the project's `musicBed` via `creativeDirectorMusicBedHook`,
 * so it lands even if the user navigated away.
 */

import { enqueueJob } from '../mediaJobQueue/index.js';
import { DEFAULT_ENGINE_ID } from '../pipeline/musicGen.js';

// A music-gen prompt is a short mood/style brief, not the full treatment.
export const MUSIC_BED_PROMPT_CHARS = 400;
/**
 * Pure: derive a music-gen prompt for a project's first-pass bed. The project
 * name anchors the subject; the treatment logline (once auto-compose has run)
 * gives the richest mood/genre signal, falling back to the styleSpec the user
 * set at creation. Returns '' when neither is present, so the caller can skip
 * rather than queue a contentless render.
 */
export function buildMusicBedPrompt(project) {
  if (!project || typeof project !== 'object') return '';
  const name = typeof project.name === 'string' ? project.name.trim() : '';
  const logline = typeof project.treatment?.logline === 'string' ? project.treatment.logline.trim() : '';
  const styleSpec = typeof project.styleSpec === 'string' ? project.styleSpec.trim() : '';
  const detail = logline || styleSpec;
  return name && detail ? `${name} — ${detail}` : name || detail;
}

/**
 * Enqueue a first-pass music-bed render, or report why it was skipped. Never
 * throws: it must not fail the auto-cast seeding it follows.
 * Returns `{ mode, enqueued, jobId?, reason?, promptChars?, maxPromptChars? }`; `mode` echoes the resolved engine.
 */
export async function enqueueFirstPassMusicBed(project, { engine } = {}) {
  if (!project || typeof project !== 'object' || !project.id) {
    return { mode: engine || DEFAULT_ENGINE_ID, enqueued: false, reason: 'no-project' };
  }
  // Never clobber an existing bed (idempotent re-run).
  if (project.musicBed && typeof project.musicBed.filename === 'string' && project.musicBed.filename) {
    return { mode: engine || DEFAULT_ENGINE_ID, enqueued: false, reason: 'has-music-bed' };
  }
  const prompt = buildMusicBedPrompt(project);
  if (prompt.length > MUSIC_BED_PROMPT_CHARS) {
    return {
      mode: engine || DEFAULT_ENGINE_ID,
      enqueued: false,
      reason: 'prompt-too-long',
      promptChars: prompt.length,
      maxPromptChars: MUSIC_BED_PROMPT_CHARS,
    };
  }
  // An explicit `engine` wins; otherwise an installed local one is chosen, never a hosted one.
  const { resolveMusicEngineSelection } = await import('../musicEngineCatalog.js');
  const { selection } = await resolveMusicEngineSelection({ engineId: engine });
  if (!selection) {
    return { mode: engine || DEFAULT_ENGINE_ID, enqueued: false, reason: 'engine-not-ready' };
  }
  const resolvedEngine = selection.engine;
  if (!prompt) {
    return { mode: resolvedEngine, enqueued: false, reason: 'no-prompt' };
  }
  const queued = await enqueueJob({
    kind: 'audio',
    params: {
      prompt,
      ...selection,
      // Tag so creativeDirectorMusicBedHook files the track onto `musicBed`.
      creativeDirectorMusicBed: { projectId: project.id },
    },
  });
  console.log(`🎼 CD first-pass music bed: queued for project ${project.id.slice(0, 8)} (${resolvedEngine})`);
  return { mode: resolvedEngine, enqueued: true, jobId: queued.jobId };
}
