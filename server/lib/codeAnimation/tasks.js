/**
 * Selectable Code Animation tasks. Last Resort allows music tools. The beat-aware video uses code for both sound and picture.
 */

import {
  HTML_STORY_LAST_RESORT_DEFAULT_DURATION,
  HTML_STORY_LAST_RESORT_DURATIONS,
  htmlStoryChallenge,
  htmlStoryLastResortId,
} from '../htmlStoryBench.js';
import { CODE_ANIMATION_BEAT_VIDEO, CODE_ANIMATION_FIXED_BENCHMARK_ID, CODE_ANIMATION_VARIATIONS_ID } from './benchmarkCatalog.js';

export const CODE_ANIMATION_ASSET_PURE = 'pure-code';
export const CODE_ANIMATION_ASSET_MUSIC = 'music';
export const CODE_ANIMATION_ASSET_CREATIVE = 'creative';
export const CODE_ANIMATION_MUSIC_TOOLS = Object.freeze(['music_create', 'music_analyze', 'music_import_suno']);

export const CODE_ANIMATION_ASSET_MODES = Object.freeze([
  Object.freeze({
    id: CODE_ANIMATION_ASSET_PURE,
    allowsAssets: false,
    tools: Object.freeze([]),
    label: 'Pure code',
    summary: 'One standalone HTML document. No music tools, catalog items, or generated pictures.',
  }),
  Object.freeze({
    id: CODE_ANIMATION_ASSET_MUSIC,
    allowsAssets: false,
    tools: CODE_ANIMATION_MUSIC_TOOLS,
    label: 'Music and code',
    summary: 'Picture stays procedural code. Music tools are allowed and follow the provider policy. Catalog, image, and video generation are refused. The Last Resort benchmark uses this mode.',
  }),
  Object.freeze({
    id: CODE_ANIMATION_ASSET_CREATIVE,
    allowsAssets: true,
    tools: null,
    label: 'Creative',
    summary: 'The animation may use music, Cast & Sets catalog items, and generated images or video. Provider policy still decides which services may run.',
  }),
]);

export const CODE_ANIMATION_TASKS = Object.freeze([
  Object.freeze({
    id: CODE_ANIMATION_FIXED_BENCHMARK_ID,
    kind: 'fixed',
    label: 'The Last Resort: fixed benchmark',
    assetMode: CODE_ANIMATION_ASSET_MUSIC,
    acceptsSeed: false,
    summary: 'Sends the locked Last Resort brief for the chosen length to each selected model. The model chooses the music. Picture stays in the document. Music tools are allowed.',
  }),
  Object.freeze({
    id: CODE_ANIMATION_VARIATIONS_ID,
    kind: 'variations',
    label: 'The Last Resort: variations',
    assetMode: CODE_ANIMATION_ASSET_MUSIC,
    acceptsSeed: true,
    summary: 'Each model writes a variation at the chosen length, including which music approach to use, then renders that brief. Picture stays in the document. Music tools are allowed.',
  }),
  Object.freeze({
    id: CODE_ANIMATION_BEAT_VIDEO.id,
    storyChallenge: CODE_ANIMATION_BEAT_VIDEO.id,
    kind: 'fixed',
    label: CODE_ANIMATION_BEAT_VIDEO.label,
    assetMode: CODE_ANIMATION_ASSET_PURE,
    acceptsSeed: false,
    summary: 'Each model chooses its subject and musical style, then writes the score and animation in pure code. One timeline drives both. No music tools or external media.',
  }),
]);

/** A single challenge owns its length. Last Resort maps the selected length to a separate challenge. */
export function codeAnimationTaskChallenge(task, durationSec) {
  if (task.storyChallenge) return task.storyChallenge;
  const length = HTML_STORY_LAST_RESORT_DURATIONS.includes(durationSec) ? durationSec : HTML_STORY_LAST_RESORT_DEFAULT_DURATION;
  return htmlStoryLastResortId(task.kind, length);
}

export const codeAnimationTask = (id) => CODE_ANIMATION_TASKS.find((task) => task.id === id) || null;

export const codeAnimationAssetMode = (id) => CODE_ANIMATION_ASSET_MODES.find((mode) => mode.id === id) || null;

/** Public task row: no full brief. The story catalog still owns that text. */
export function presentCodeAnimationTask(task, durationSec) {
  const storyChallenge = codeAnimationTaskChallenge(task, durationSec);
  const challenge = htmlStoryChallenge(storyChallenge);
  const mode = codeAnimationAssetMode(task.assetMode);
  return {
    id: task.id,
    label: task.label,
    summary: task.summary,
    assetMode: task.assetMode,
    allowsAssets: mode?.allowsAssets === true,
    tools: mode?.tools || null,
    acceptsSeed: task.acceptsSeed,
    durations: task.storyChallenge ? [challenge.durationSec] : HTML_STORY_LAST_RESORT_DURATIONS,
    defaultDurationSec: task.storyChallenge ? challenge.durationSec : HTML_STORY_LAST_RESORT_DEFAULT_DURATION,
    durationSec: challenge.durationSec,
    storyChallenge,
    mode: challenge.mode,
  };
}

/** A custom benchmark task (a story challenge the person saved) as a Code Animation task row. It runs at its own length. */
export function presentCustomCodeAnimationTask(challenge) {
  const mode = codeAnimationAssetMode(CODE_ANIMATION_ASSET_MUSIC);
  return {
    id: challenge.id,
    label: challenge.runLabel,
    summary: challenge.mode === 'director'
      ? 'Your task. Each model directs its own film from your seed, then renders it.'
      : 'Your task. Every model gets your locked brief.',
    assetMode: CODE_ANIMATION_ASSET_MUSIC,
    allowsAssets: false,
    tools: mode.tools,
    acceptsSeed: challenge.mode === 'director',
    durations: [challenge.durationSec],
    defaultDurationSec: challenge.durationSec,
    durationSec: challenge.durationSec,
    storyChallenge: challenge.id,
    mode: challenge.mode,
    custom: true,
  };
}
