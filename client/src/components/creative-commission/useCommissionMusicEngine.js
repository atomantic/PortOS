/** Which music engine a commission's track or music bed will use, the longest track that makes, and what to warn about. */
import { useEffect, useState } from 'react';
import { chooseMusicEngine } from '../../../../server/lib/music/musicEngineChoice.js';
import { musicEngineReadinessMessage } from '../../../../server/lib/generationModes.js';
import { listMusicEngines } from '../../services/apiMusic.js';

function readinessWarning({ engine, model, reason }) {
  if (!reason) return null;
  if (reason === 'no-ready-engine') return 'No music engine is ready on this machine, so a run makes nothing. Set one up in Music → Generate.';
  if (!engine) return 'The configured music engine is no longer available. Choose an installed engine before enabling this commission.';
  if (reason === 'runtime-unavailable') return `${musicEngineReadinessMessage(engine, reason)} Install its runtime from Music → Generate.`;
  if (reason === 'model-unavailable' && !model) return 'The configured music model is no longer available. Choose an installed model before enabling this commission.';
  return musicEngineReadinessMessage(engine, reason);
}

function lengthLimit(longest, chosen) {
  if (!longest) return null;
  if (longest.durationFixed) return { text: `${longest.name} chooses the length.` };
  const uses = chosen.id === longest.id ? '' : `A track of this length uses ${chosen.name}. `;
  return { seconds: longest.maxDurationSec, text: `${uses}${longest.name} makes at most ${longest.maxDurationSec} seconds.`, advice: 'Enter a shorter length.' };
}

/** `{ catalog, engine, limit, warning }`. `limit` is for the length of a track; all are empty while the engines load. */
export default function useCommissionMusicEngine({ sketchSet, targetAbility, generation, musicTaste }) {
  const isTrack = targetAbility === 'music';
  const makesMusic = !sketchSet && (isTrack || targetAbility === 'music-video');
  const [catalog, setCatalog] = useState(null);
  useEffect(() => {
    if (!makesMusic) return undefined;
    let cancelled = false;
    listMusicEngines({ silent: true })
      .then((value) => { if (!cancelled) setCatalog(value); })
      .catch(() => { if (!cancelled) setCatalog({ engines: [], defaultEngine: null, error: true }); });
    return () => { cancelled = true; };
  }, [makesMusic]);

  if (!makesMusic || !catalog) return { catalog: null, engine: null, limit: null, warning: null };
  if (catalog.error) {
    return { catalog, engine: null, limit: null, warning: 'Music engine readiness could not be checked. Open Music → Generate before enabling this commission.' };
  }
  const picked = isTrack && musicTaste.enabled ? { engineId: musicTaste.musicEngineId, modelId: musicTaste.musicModelId } : {};
  const choose = (seconds) => chooseMusicEngine(catalog, { ...picked, seconds });
  const longest = choose(Infinity).engine;
  if (!isTrack) {
    const seconds = generation.durationMode === 'auto' ? 0 : Number(generation.targetDurationSeconds);
    const stopsEarly = longest && seconds > longest.maxDurationSec
      ? `The music stops after ${longest.maxDurationSec} seconds. ${longest.name} makes no longer track.` : null;
    return { catalog, engine: longest, limit: null, warning: readinessWarning(choose(seconds)) ?? stopsEarly };
  }
  const chosen = choose(Number(generation.lengthSeconds));
  return { catalog, engine: chosen.engine, limit: lengthLimit(longest, chosen.engine), warning: readinessWarning(chosen) };
}
