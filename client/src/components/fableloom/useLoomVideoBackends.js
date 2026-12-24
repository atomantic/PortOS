import { Cloud, Cpu, Layers } from '../icons';
import useVideoContext from '../../hooks/useVideoContext';
import { GENERATION_MODE_LABELS, VIDEO_GEN_MODES } from '../../../../server/lib/generationModes.js';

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
