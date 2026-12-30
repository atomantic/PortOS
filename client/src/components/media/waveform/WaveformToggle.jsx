import { setWaveformsShown, useWaveformsShown } from './waveformPreference.js';

/** Turns lane waveforms on or off for this browser. */
export default function WaveformToggle({ className = '' }) {
  const shown = useWaveformsShown();
  return (
    <label className={`flex items-center gap-1 whitespace-nowrap pointer-coarse:min-h-11 ${className}`}>
      <input type="checkbox" checked={shown} onChange={(event) => setWaveformsShown(event.target.checked)} className="accent-port-accent" />
      Waveforms
    </label>
  );
}
