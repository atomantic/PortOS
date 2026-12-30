// Process a copy of the take off the UI thread and expose only the WAV for the current settings.
import { useEffect, useState } from 'react';

export default function useVoiceoverEdit(channels) {
  const [settings, setSettings] = useState({});
  const [result, setResult] = useState(null);
  const enabled = Object.values(settings).some(Boolean);
  useEffect(() => {
    if (!enabled) return undefined;
    let worker;
    let active = true;
    const dispose = () => {
      if (!active) return;
      active = false;
      worker?.terminate();
    };
    const finish = ({ wav, error, lufs, peak }) => {
      if (!active) return;
      dispose();
      const file = wav ? new File([wav], 'Edited.wav', { type: 'audio/wav' }) : null;
      setResult({ settings, file, error, lufs, peak });
    };
    const failed = () => finish({ error: 'Could not process the recording. Retry or turn off the adjustments.' });
    try {
      worker = new Worker(new URL('./voiceoverWorker.js', import.meta.url), { type: 'module' });
      worker.onmessage = ({ data }) => finish(data);
      worker.onerror = failed;
      worker.onmessageerror = failed;
      worker.postMessage({ ...settings, channels });
    } catch {
      failed();
    }
    return dispose;
  }, [enabled, settings, channels]);
  const edit = enabled && result?.settings === settings ? result : null;
  return { settings, setSettings, edit, pending: enabled && !edit };
}
