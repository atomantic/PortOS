// Play an audio or video element at any level: `media.volume` throws above 1, so a louder level goes through a Web Audio gain node.

import { getAudioContext, resumeAudioContext } from './audioContext.js';

// An element can feed only one source node in its lifetime, so its nodes stay with it.
const levels = new WeakMap();

// Called while the element plays, which follows the user's press of play: a suspended context would silence what it carries.
function route(media, state) {
  if (state.level > 1 && !state.gain && !state.unavailable) {
    try {
      const context = getAudioContext();
      const gain = context.createGain();
      state.source = context.createMediaElementSource(media);
      state.gain = gain;
    } catch {
      // No Web Audio here: the element's own volume still applies, capped at 100%.
      state.unavailable = true;
    }
  }
  if (state.gain && !state.connected) {
    state.source.connect(state.gain);
    state.gain.connect(getAudioContext().destination);
    state.connected = true;
  }
  if (state.gain) resumeAudioContext(getAudioContext()).catch(() => {});
}

function apply(media, state) {
  if (state.gain && state.gain.gain.value !== state.level) state.gain.gain.value = state.level;
  const volume = state.gain ? 1 : Math.min(1, state.level);
  if (media.volume !== volume) media.volume = volume;
}

/** Set how loud `media` plays: 1 is its recorded level, and more is louder. The gain node is made only once it plays above 1. */
export function setMediaLevel(media, level) {
  let state = levels.get(media);
  if (!state) {
    state = { level: 1, gain: null };
    levels.set(media, state);
    media.addEventListener('play', () => {
      route(media, state);
      apply(media, state);
    });
  }
  if (state.level === level && state.connected) return;
  state.level = Math.max(0, level);
  if (!media.paused && !state.connected) route(media, state);
  apply(media, state);
}

/** Take an element that is leaving the page out of the audio graph. Setting its level again puts it back. */
export function releaseMediaLevel(media) {
  const state = levels.get(media);
  state?.source?.disconnect();
  state?.gain?.disconnect();
  if (state) state.connected = false;
}
