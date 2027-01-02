// Play an audio or video element at any level: `media.volume` throws above 1, so a louder level goes through a Web Audio gain node.

import { getAudioContext, resumeAudioContext } from './audioContext.js';

// An element can feed only one source node in its lifetime, so its nodes stay with it.
const levels = new WeakMap();

// Opening the output device can block the first play event. Do that inside the
// play gesture, before the picture clock starts counting elapsed seconds.
export function prepareMediaMix() {
  try {
    resumeAudioContext(getAudioContext()).catch(() => {});
  } catch { /* Without Web Audio, playback uses the element's own volume. */ }
}

// Called while the element plays, which follows the user's press of play: a suspended context would silence what it carries.
function route(media, state) {
  // Tracks in one mix need the same output clock. A native element can start
  // hundreds of milliseconds behind another routed through Web Audio.
  if ((state.mix || state.level > 1) && !state.gain && !state.unavailable) {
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
  if (state.gain) prepareMediaMix();
}

function apply(media, state) {
  const level = state.level * state.fade;
  if (state.gain && state.gain.gain.value !== level) state.gain.gain.value = level;
  const volume = state.gain ? 1 : Math.min(1, level);
  if (media.volume !== volume) media.volume = volume;
}

function stateFor(media) {
  let state = levels.get(media);
  if (!state) {
    state = { level: 1, fade: 1, gain: null };
    levels.set(media, state);
    media.addEventListener('play', () => {
      route(media, state);
      apply(media, state);
    });
  }
  return state;
}

/** The share of its set level an element plays at now, from 0 to 1: a fade follows the playback clock without replacing the level. */
export function setMediaFade(media, fade) {
  // An element that was never faded keeps its own level untouched.
  if (fade === 1 && !levels.has(media)) return;
  const state = stateFor(media);
  if (state.fade === fade) return;
  state.fade = fade;
  apply(media, state);
}

/** 1 is the recorded level. Create a gain node on play for boosts and tracks in a synchronized mix. */
export function setMediaLevel(media, level, { mix = false } = {}) {
  const state = stateFor(media);
  if (state.level === level && state.connected) return;
  state.mix = mix;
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
