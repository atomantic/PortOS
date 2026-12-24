import useListResource from '../../hooks/useListResource';
import { getSettings } from '../../services/apiSystem.js';
import { GENERATION_MODE_LABELS } from '../../../../server/lib/generationModes.js';
import { fableLoomImageMode } from '../../../../server/lib/fableLoom/fableLoomImageMode.js';
import { asFableLoomRenderPreferences } from '../../../../server/lib/fableLoom/fableLoomProduction.js';

export const readSettings = () => getSettings({ silent: true }).then((settings) => [settings]);

/**
 * Where "Generate image" renders: `backend`, resolved as a batch resolves it, and `provider`, its name.
 * Both are null until the install's settings are known, unless the story names a provider; `retry` reads them again.
 */
export default function useSceneImage(loom) {
  const preferences = asFableLoomRenderPreferences(loom?.renderSettings);
  const { items: [settings = null], retry } = useListResource(readSettings, { enabled: Boolean(loom) });
  const named = preferences.imageMode || preferences.imageModel;
  const backend = loom && (named || settings) ? fableLoomImageMode(settings, preferences) : null;
  return { backend, provider: backend && (GENERATION_MODE_LABELS[backend] || backend), retry };
}
