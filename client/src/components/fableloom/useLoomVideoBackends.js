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

/** Auto, Local, the usable modes, and `selected` so a saved choice is always shown. */
export const loomBackendChoices = (modes, selected, isUsable) => [
  { id: 'auto', label: 'Auto', icon: Layers },
  ...modes
    .filter((id) => id === 'local' || id === selected || isUsable(id))
    .map((id) => ({ id, label: GENERATION_MODE_LABELS[id], icon: id === 'local' ? Cpu : Cloud })),
];

/** The video providers a story can pick. */
export default function useLoomVideoBackends(selected, enabled = true) {
  const { context, error, retry } = useVideoContext(enabled);
  const backends = loomBackendChoices(VIDEO_GEN_MODES, selected, (id) => context?.usableBackends?.includes(id));
  return { backends, autoLabel: GENERATION_MODE_LABELS[context?.defaultBackend], error, retry };
}
