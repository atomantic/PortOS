/**
 * Voice isolation of one Music Video audio layer as an SSE job slot: `start({ projectId, layerId })`,
 * `stageLabel` progress, cancel, and an `onIsolated(project)` callback with the project carrying the layer on its voice stem.
 *
 * The same demucs job as "Separate vocals", run on a layer's file; the first run installs demucs.
 */

import useSseJobSlot from '../../../hooks/useSseJobSlot.js';
import {
  isolateMusicVideoAudioLayerVoice,
  musicVideoLayerIsolationEventsUrl,
  cancelMusicVideoLayerIsolation,
} from '../../../services/apiMusicVideo.js';

const STAGE_LABELS = {
  preparing: 'Preparing…',
  provision: 'Creating the demucs environment…',
  installing: 'Installing demucs (first run only)…',
  separating: 'Isolating the voice…',
  attaching: 'Switching the layer to the voice…',
};

export default function useMusicVideoLayerIsolation({ onIsolated } = {}) {
  const slot = useSseJobSlot({
    startRequest: ({ projectId, layerId }) => isolateMusicVideoAudioLayerVoice(projectId, layerId, { silent: true }),
    eventsUrl: musicVideoLayerIsolationEventsUrl,
    cancelRequest: cancelMusicVideoLayerIsolation,
    onComplete: (frame) => { if (frame.project) onIsolated?.(frame.project); },
    successToast: () => 'Voice isolated. Use original switches the layer back',
    errorFallback: 'Voice isolation failed',
    canceledMessage: 'Voice isolation cancelled',
    lostConnectionMessage: 'Lost connection to the voice isolation',
    startErrorFallback: 'Could not start voice isolation',
  });
  return { ...slot, stageLabel: STAGE_LABELS[slot.stage] || (slot.active ? 'Isolating the voice…' : null) };
}
