import { barTime } from './scoreLanes';
import { useMemo, useState } from 'react';
import { downloadBlob } from '../../../lib/downloadBlob';
import { GHOST_BTN } from '../designerStyles';
import { analyzeSong } from './studioMix';
import toast from '../../ui/Toast';
import useMounted from '../../../hooks/useMounted';

export default function StemAndAnalysis({ score, controls, disabled }) {
  const hints = useMemo(() => analyzeSong(score), [score]);
  const [rendering, setRendering] = useState('');
  const mounted = useMounted();
  const exportStem = async (name, index) => {
    setRendering(name);
    try {
      const wav = await controls.stem(name);
      const safe = name.replace(/[^a-z0-9_-]/gi, '_');
      if (mounted.current) downloadBlob(wav, `${index + 1}-${safe}.wav`, 'audio/wav');
    } catch (error) {
      if (mounted.current) toast.error(error?.message || 'Stem export failed');
    } finally {
      if (mounted.current) setRendering('');
    }
  };
  return (
    <div className="space-y-2 text-xs">
      <details className="rounded border border-port-border p-2">
        <summary className="cursor-pointer">Arrangement · {hints.length} listening cues</summary>
        <div className="mt-2 flex flex-wrap gap-1">
          {hints.map(({ bar, text }) => (
            <button key={`${bar}-${text}`} className={`${GHOST_BTN} max-w-full whitespace-normal break-words text-left`} type="button"
              onClick={() => controls.seek(barTime(score, bar))}>Bar {bar + 1} · {text}</button>
          ))}
          {!hints.length && <p>No gaps, repeated runs, dense bars or shared bass registers detected.</p>}
        </div>
      </details>
      <details className="rounded border border-port-border p-2">
        <summary className="cursor-pointer">Export stems · 48 kHz stereo WAV</summary>
        <p className="my-2 text-gray-400">One full-length lane at unity level with its effects. Mix and audition controls are ignored.</p>
        {score.seconds > 120 ? <p>Shorten the arrangement to 120 seconds or less to export stems.</p> : (
          <div className="flex flex-wrap gap-1">
            {score.tracks.map(({ name }, index) => (
              <button type="button" className={`${GHOST_BTN} max-w-full break-all`} disabled={!!rendering || disabled}
                onClick={() => exportStem(name, index)} key={name}>{rendering === name ? 'Rendering…' : name}</button>
            ))}
          </div>
        )}
      </details>
    </div>
  );
}
