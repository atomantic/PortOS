import useListResource from '../../hooks/useListResource';
import { getSettings } from '../../services/apiSystem.js';
import { IMAGE_GEN_MODE, IMAGE_PIN_MODES, isModeUsable } from '../../lib/imageGenModes.js';
import { loomBackendChoices } from './useLoomVideoBackends';

const readSettings = () => getSettings({ silent: true }).then((settings) => [settings]);

/**
 * The image providers a story can pick: Auto, the usable ones, and `selected` so a saved choice is always
 * shown. External is left out because it can't take the reference images a story image needs.
 */
export default function useLoomImageBackends(selected, enabled = true) {
  const { items: [settings = null], state, error, retry } = useListResource(readSettings, { enabled });
  const backends = loomBackendChoices(IMAGE_PIN_MODES, selected, (id) => id !== IMAGE_GEN_MODE.EXTERNAL && isModeUsable(settings, id));
  return { backends, error: state === 'error' ? error : null, retry };
}
