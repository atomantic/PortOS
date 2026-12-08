/**
 * Selectable Code Animation tasks. The Last Resort benchmark is one of them: fixed brief and variations, both pure code.
 *
 * Pure-code tasks keep the HTML Pages story contract: one offline document, no imported assets.
 * Creative mode is every other Code Animation run, and it may call the shared creative tools.
 */

import {
  HTML_STORY_BASELINE,
  HTML_STORY_LAST_RESORT_VARIATIONS,
  htmlStoryChallenge,
} from '../htmlStoryBench.js';

export const CODE_ANIMATION_ASSET_PURE = 'pure-code';
export const CODE_ANIMATION_ASSET_CREATIVE = 'creative';

export const CODE_ANIMATION_ASSET_MODES = Object.freeze([
  Object.freeze({
    id: CODE_ANIMATION_ASSET_PURE,
    allowsAssets: false,
    label: 'Pure code',
    summary: 'One standalone HTML document. No libraries, network, remote assets, catalog items, or generated music and pictures. The Last Resort benchmark uses this mode.',
  }),
  Object.freeze({
    id: CODE_ANIMATION_ASSET_CREATIVE,
    allowsAssets: true,
    label: 'Creative',
    summary: 'The animation may use music, Cast & Sets catalog items, and generated images or video. Provider policy still decides which services may run.',
  }),
]);

export const CODE_ANIMATION_TASKS = Object.freeze([
  Object.freeze({
    id: HTML_STORY_BASELINE,
    label: 'The Last Resort: fixed benchmark',
    assetMode: CODE_ANIMATION_ASSET_PURE,
    storyChallenge: HTML_STORY_BASELINE,
    acceptsSeed: false,
    summary: 'Sends the locked Last Resort brief to each selected model. One render, no planning pass, no external assets.',
  }),
  Object.freeze({
    id: HTML_STORY_LAST_RESORT_VARIATIONS,
    label: 'The Last Resort: variations',
    assetMode: CODE_ANIMATION_ASSET_PURE,
    storyChallenge: HTML_STORY_LAST_RESORT_VARIATIONS,
    acceptsSeed: true,
    summary: 'Each model writes its own production brief from the Last Resort seed, then renders that brief. The seed is editable. The film stays one offline document.',
  }),
]);

export const codeAnimationTask = (id) => CODE_ANIMATION_TASKS.find((task) => task.id === id) || null;

export const codeAnimationAssetMode = (id) => CODE_ANIMATION_ASSET_MODES.find((mode) => mode.id === id) || null;

/** Public task row: no full brief. The story catalog still owns that text. */
export function presentCodeAnimationTask(task) {
  const challenge = htmlStoryChallenge(task.storyChallenge);
  return {
    id: task.id,
    label: task.label,
    summary: task.summary,
    assetMode: task.assetMode,
    allowsAssets: false,
    acceptsSeed: task.acceptsSeed,
    storyChallenge: task.storyChallenge,
    mode: challenge?.mode || 'fixed',
  };
}
