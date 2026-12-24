import useListResource from '../../hooks/useListResource';
import useVideoContext from '../../hooks/useVideoContext';
import { deriveAvailableBackends } from '../../lib/imageGenBackends';
import { getSettings } from '../../services/apiSystem.js';

const readSettings = () => getSettings({ silent: true }).then((settings) => [settings]);

/**
 * `(kind, mode)` → true when this install cannot render that kind on that backend. An image backend is on or off
 * in settings; for video the server answers. False while that is unknown, so a failed read warns about nothing.
 */
export default function useMissingBackend({ image, video }) {
  const { items: [settings] } = useListResource(readSettings, { enabled: image });
  const { context } = useVideoContext(video);
  return (kind, mode) => (kind === 'video'
    ? context?.usableBackends?.includes(mode) === false
    : Boolean(settings) && !deriveAvailableBackends(settings).some(({ id }) => id === mode));
}
