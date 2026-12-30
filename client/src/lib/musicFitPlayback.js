/** Audition a fitted score before it exists: plays ranges of the original file through Web Audio with the join the render will write. */

import { joinGains } from '../../../server/lib/musicFitJoin.js';
import { acquireAudioSession, getAudioContext, resumeAudioContext } from './audioContext.js';

const CURVE_POINTS = 65;
// Lets both sides of a join be scheduled before the first one sounds.
const LEAD_SEC = 0.06;

/** One player holds the last file it decoded, so changing the join or the settings does not load it again. */
export function createFitPlayer() {
  let loaded = null;
  let sources = [];
  let release = null;
  // A newer play or a stop makes an older play that is still loading give up.
  let turn = 0;

  const stop = () => {
    turn += 1;
    for (const source of sources) {
      source.onended = null;
      source.stop();
    }
    sources = [];
    release?.();
    release = null;
  };

  const load = async (context, url) => {
    if (loaded?.url === url) return loaded.buffer;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`The score did not load (${response.status})`);
    const buffer = await context.decodeAudioData(await response.arrayBuffer());
    loaded = { url, buffer };
    return buffer;
  };

  /** Play `parts` (`fitSchedule`) of the file at `url`. Resolves true once it sounds, false when a newer call took over. */
  const play = async ({ url, parts, volume = 1, onEnded }) => {
    stop();
    const mine = turn;
    const context = getAudioContext();
    await resumeAudioContext(context);
    // A load that fails after a newer call is nobody's news.
    const buffer = await load(context, url).catch((error) => {
      if (mine === turn) throw error;
    });
    if (mine !== turn) return false;
    release = acquireAudioSession('playback');
    const startAt = context.currentTime + LEAD_SEC;
    sources = parts.map(({ atSec, sourceSec, durationSec, fadeIn, fadeOut }) => {
      const source = context.createBufferSource();
      const gain = context.createGain();
      source.buffer = buffer;
      source.connect(gain).connect(context.destination);
      gain.gain.setValueAtTime(volume, startAt);
      const fade = fadeIn ?? fadeOut;
      if (fade) {
        const curve = Float32Array.from({ length: CURVE_POINTS }, (_, i) => volume * joinGains(fade.curve, i / (CURVE_POINTS - 1))[fadeIn ? 'in' : 'out']);
        gain.gain.setValueCurveAtTime(curve, startAt + atSec + fade.atSec, fade.durationSec);
      }
      source.start(startAt + atSec, sourceSec, durationSec);
      return source;
    });
    sources.at(-1).onended = () => { stop(); onEnded?.(); };
    return true;
  };

  return { play, stop };
}
