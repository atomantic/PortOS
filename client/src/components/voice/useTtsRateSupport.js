// Reads the engine registry once and reports why the speed control is disabled, if it is.
import { useEffect, useState } from 'react';
import { listVoiceEngines } from '../../services/apiVoice';
import { ttsRateDisabledReason } from '../../lib/ttsEngineRate';

export function useTtsRateSupport(engineId, enabled) {
  const [engines, setEngines] = useState([]);
  useEffect(() => {
    if (!enabled) return undefined;
    let active = true;
    listVoiceEngines({ silent: true })
      .then((data) => { if (active) setEngines(Array.isArray(data?.engines) ? data.engines : []); })
      .catch(() => { /* Registry unreachable: the control stays enabled and the server still forces rate 1.0. */ });
    return () => { active = false; };
  }, [enabled]);
  return ttsRateDisabledReason(engines, engineId || 'piper');
}
