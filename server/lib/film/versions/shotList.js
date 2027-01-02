/** The numbered shot list an agent reads, so "shot 12" means the shot the Film page numbers 12. */

import { cleanShotFinishing } from '../shotFinishing.js';
import { filmVersionShots } from './versionChanges.js';

// Long free text an agent rarely needs to list a film. Each is named in `has`; a PATCH that omits them keeps them.
const LONG_TEXT_FIELDS = ['prompt', 'motionPrompt', 'endFramePrompt'];

// A shot's saved settings in the finishing save's shape, without the long text and title design code.
function shortSettings(entry) {
  const settings = cleanShotFinishing(entry) ?? {};
  const has = LONG_TEXT_FIELDS.filter((key) => key in settings);
  for (const key of has) delete settings[key];
  if (settings.textEffect?.design) {
    const { design: _design, ...textEffect } = settings.textEffect;
    settings.textEffect = textEffect;
    has.push('textEffect.design');
  }
  return { settings, has };
}

/** One row per parsed `scenes` entry, in script order. `number`, `seconds` and `take` are the Film page's. */
export function filmShotList({ scenes, finishing = null }) {
  return filmVersionShots({ scenes, finishing }).map(({ id, number, seconds, take }, index) => {
    const { heading, chapterId, startSec, takes } = scenes[index];
    return {
      number, id, scene: heading, chapterId, startSec, seconds,
      take: take ? { filename: take.filename, video: take.video } : null,
      takes: takes.length,
      ...shortSettings(finishing?.shots?.[id]),
    };
  });
}
