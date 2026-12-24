import useListResource from '../../hooks/useListResource';
import { readSettings } from './useSceneImage';
import { GENERATION_MODE_LABELS } from '../../../../server/lib/generationModes.js';
import { fableLoomImageMode } from '../../../../server/lib/fableLoom/fableLoomImageMode.js';
import { IMAGE_GEN_MODE, IMAGE_PIN_MODES, isModeUsable } from '../../lib/imageGenModes.js';
import { loomBackendChoices } from './useLoomVideoBackends';

/**
 * The image providers a story can pick: Auto, the usable ones, and `selected` so a saved choice is always
 * shown. External is left out because it can't take the reference images a story image needs. `autoLabel` names the
 * provider that Auto stands for.
 */
export default function useLoomImageBackends(selected, enabled = true) {
  const { items: [settings = null], state, error, retry } = useListResource(readSettings, { enabled });
  const backends = loomBackendChoices(IMAGE_PIN_MODES, selected, (id) => id !== IMAGE_GEN_MODE.EXTERNAL && isModeUsable(settings, id));
  const autoLabel = settings && GENERATION_MODE_LABELS[fableLoomImageMode(settings)];
  return { backends, autoLabel, error: state === 'error' ? error : null, retry };
}
