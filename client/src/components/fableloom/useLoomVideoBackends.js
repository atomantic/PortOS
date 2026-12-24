import { Cloud, Cpu, Layers } from '../icons';
import useListResource from '../../hooks/useListResource';
import { getVideoGenModelContext } from '../../services/apiImageVideo.js';
import { GENERATION_MODE_LABELS, VIDEO_GEN_MODES } from '../../../../server/lib/generationModes.js';

const readContext = () => getVideoGenModelContext({ silent: true }).then((context) => [context]);

/** What this install renders video with: its local models, its usable providers and the one Auto stands for. */
export function useVideoContext(enabled = true) {
  const { items: [context = null], state, error, retry } = useListResource(readContext, { enabled });
  return { context, error: state === 'error' ? error : null, retry };
}

/** The video providers a story can pick: Auto, the usable ones, and `selected` so a saved choice is always shown. */
export default function useLoomVideoBackends(selected, enabled = true) {
  const { context, error, retry } = useVideoContext(enabled);
  const backends = [
    { id: 'auto', label: 'Auto', icon: Layers },
    ...VIDEO_GEN_MODES
      .filter((id) => id === 'local' || id === selected || context?.usableBackends?.includes(id))
      .map((id) => ({ id, label: GENERATION_MODE_LABELS[id], icon: id === 'local' ? Cpu : Cloud })),
  ];
  return { backends, autoLabel: GENERATION_MODE_LABELS[context?.defaultBackend], error, retry };
}
