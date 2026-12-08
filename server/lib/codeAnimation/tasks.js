/**
 * Selectable Code Animation tasks. The Last Resort benchmark is the 150-second fixed brief and its variations.
 *
 * Those tasks may use music tools. Picture stays procedural code. Creative mode may also use catalog, image, and video tools.
 */

import {
  HTML_STORY_BASELINE,
  HTML_STORY_LAST_RESORT_VARIATIONS,
  htmlStoryChallenge,
} from '../htmlStoryBench.js';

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
    id: HTML_STORY_BASELINE,
    label: 'The Last Resort: fixed benchmark',
    assetMode: CODE_ANIMATION_ASSET_MUSIC,
    storyChallenge: HTML_STORY_BASELINE,
    acceptsSeed: false,
    summary: 'Sends the locked 150-second Last Resort brief to each selected model. The model chooses the music. Picture stays in the document. Music tools are allowed.',
  }),
  Object.freeze({
    id: HTML_STORY_LAST_RESORT_VARIATIONS,
    label: 'The Last Resort: variations',
    assetMode: CODE_ANIMATION_ASSET_MUSIC,
    storyChallenge: HTML_STORY_LAST_RESORT_VARIATIONS,
    acceptsSeed: true,
    summary: 'Each model writes a 150-second variation, including which music approach to use, then renders that brief. Picture stays in the document. Music tools are allowed.',
  }),
]);

export const codeAnimationTask = (id) => CODE_ANIMATION_TASKS.find((task) => task.id === id) || null;

export const codeAnimationAssetMode = (id) => CODE_ANIMATION_ASSET_MODES.find((mode) => mode.id === id) || null;

/** Public task row: no full brief. The story catalog still owns that text. */
export function presentCodeAnimationTask(task) {
  const challenge = htmlStoryChallenge(task.storyChallenge);
  const mode = codeAnimationAssetMode(task.assetMode);
  return {
    id: task.id,
    label: task.label,
    summary: task.summary,
    assetMode: task.assetMode,
    allowsAssets: mode?.allowsAssets === true,
    tools: mode?.tools || null,
    acceptsSeed: task.acceptsSeed,
    storyChallenge: task.storyChallenge,
    mode: challenge?.mode || 'fixed',
  };
}
