import { useId, useState } from 'react';
import useAsyncAction from '../../hooks/useAsyncAction.js';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import { analyzeTrack, getTrackIntel, setTrackManualTempo, setTrackSections } from '../../services/apiTracks.js';
import SectionEditor from '../musicVideo/SectionEditor.jsx';
import { FIELD_CLASS, GHOST_BTN } from './designerStyles';

const quiet = { silent: true };

export default function TrackAudioAnalysis({ trackId, renderId }) {
  const id = useId();
  const [intel, setIntel] = useState(undefined);
  const [bpm, setBpm] = useState('');
  const [offset, setOffset] = useState('0');
  const apply = record => {
    setIntel(record);
    setBpm(record?.audioAnalysis?.bpm?.toString() ?? '');
    setOffset(record?.audioAnalysis?.tempoSource === 'manual' ? String(record.audioAnalysis.beats[0] ?? 0) : '0');
  };
  const [run, busy] = useAsyncAction(async operation => apply(await operation()));
  const swapRef = useSwapFocus(intel === undefined);
  if (intel === undefined) {
    return <button ref={swapRef} type="button" className={GHOST_BTN} disabled={busy}
      onClick={() => run(() => getTrackIntel(trackId, renderId, quiet))}>{busy ? 'Loading analysis…' : 'View audio analysis'}</button>;
  }
  const analysis = intel?.audioAnalysis;
  return <section aria-label="Audio analysis" className="space-y-2 rounded border border-port-border p-2 text-sm">
    <button ref={swapRef} type="button" className={GHOST_BTN} disabled={busy} onClick={() => run(() => analyzeTrack(trackId, renderId, { refresh: !!analysis }, quiet))}>
      {analysis ? 'Reanalyze audio' : 'Analyze audio'}
    </button>
    {analysis && <>
      <p>{analysis.bpm ? `${analysis.bpm} BPM` : 'Tempo undetermined'} · {analysis.key ? `${analysis.key.key} ${analysis.key.mode}` : 'Key undetermined'}</p>
      <div className="flex flex-wrap items-end gap-2">
        <label htmlFor={`${id}-bpm`}>BPM<input id={`${id}-bpm`} type="number" step="any" min="20" max="300" value={bpm}
          onChange={e => setBpm(e.target.value)} className={`${FIELD_CLASS} block w-24`} /></label>
        <label htmlFor={`${id}-offset`}>First beat (s)<input id={`${id}-offset`} type="number" step="any" min="0" max={analysis.durationSec}
          value={offset} onChange={e => setOffset(e.target.value)} className={`${FIELD_CLASS} block w-24`} /></label>
        <button type="button" className={GHOST_BTN} disabled={busy || !(Number(bpm) >= 20 && Number(bpm) <= 300 && offset !== '' && Number(offset) >= 0 && Number(offset) <= analysis.durationSec)}
          onClick={() => run(() => setTrackManualTempo(trackId, renderId, { bpm: Number(bpm), offsetSec: Number(offset) }, quiet))}>Set tempo</button>
      </div>
      {!!analysis.sections.length && <SectionEditor sections={analysis.sections} durationSec={analysis.durationSec}
        saveSections={sections => setTrackSections(trackId, renderId, sections, quiet)} onUpdated={apply} />}
    </>}
  </section>;
}
