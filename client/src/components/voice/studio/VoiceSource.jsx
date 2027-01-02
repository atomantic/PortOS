// Capture or import a performance, or generate one locally using the selected speech engine.

import { memo, useEffect, useRef, useState } from 'react';
import { createStreamAnalyser } from '../../../lib/audioRecorder';
import VoiceDirection, { validatePerformanceRequest } from './VoiceDirection';
import ZonosSetup from './ZonosSetup';
import { isDirectedEngine } from '../../../../../server/lib/voice/performance.js';
import { TTS_ENGINE_REGISTRY } from '../../../../../server/lib/voice/engines.js';
import { Link } from '../../../lib/router';
import { formatTimecode } from '../../../lib/formatters';
import { formatVoiceLabel } from '../../../lib/voiceLabel';
import { useSocketResource } from '../../../hooks/useSocketResource';
import useAsyncAction from '../../../hooks/useAsyncAction';
import { listVoices, fetchPiperVoice } from '../../../services/apiVoice';
import { ArrowLeft, Mic, Square, Upload, Wand2, Loader2 } from '../../icons';
import FilePickerButton from '../../ui/FilePickerButton';
import LimitedTextarea, { isTextOverLimit } from '../../ui/LimitedTextarea';

const NO_EVENTS = [];
const voiceKey = item => item.voice || item.name;

function PresetPicker({ engine, catalog, voice, patch }) {
  const [download, downloading] = useAsyncAction(async () => {
    await fetchPiperVoice(voice.name, { silent: true });
    await catalog.refetch();
  });
  if (catalog.loading) return <p role="status">Loading voices…</p>;
  if (catalog.error || !catalog.data?.length) {
    return <p role="alert">No voices available. <button className="underline" type="button" onClick={catalog.refetch}>Retry</button></p>;
  }
  return <div className="min-w-0">
    <label htmlFor="sample-preset">Voice</label>
    <select id="sample-preset" className="vs-field" disabled={downloading} value={voice ? voiceKey(voice) : ''} onChange={e => patch({ choice: e.target.value })}>
      {!voice && <option value="">Choose an available voice</option>}
      {catalog.data.map(item => <option key={voiceKey(item)} value={voiceKey(item)}>{formatVoiceLabel(item, engine)}</option>)}
    </select>
    {voice?.downloaded === false && <button type="button" className="port-studio-btn mt-2" disabled={downloading} onClick={download}>
      {downloading ? 'Downloading…' : `Download voice${voice.sizeMB ? ` · ${voice.sizeMB} MB` : ''}`}
    </button>}
  </div>;
}

function Generator({ take, status, showSetup }) {
  const { draft: { engine, choice, text }, patch } = take;
  const directed = isDirectedEngine(engine);
  const size = engine === 'zonos-small' ? 'small' : engine === 'zonos-mini' ? 'mini' : '';
  const miniReady = size === 'mini' && status?.zonos?.mini;
  const auk = engine === 'auk';
  const catalog = useSocketResource(async ({ signal }) => {
    const result = await listVoices(engine, { signal, silent: true });
    if (result.engine !== engine || !Array.isArray(result.voices)) throw new Error('Voice list unavailable.');
    return result.voices;
  }, { enabled: !directed && (!size || miniReady), resourceKey: engine, events: NO_EVENTS });
  const voices = catalog.data || [];
  const voice = choice ? voices.find(item => voiceKey(item) === choice) : voices.find(item => item.downloaded !== false) || voices[0];
  const directedValidation = directed ? validatePerformanceRequest(take.draft) : null;
  const render = directed ? directedValidation.request : voice?.downloaded !== false && voice && { engine, voice: voiceKey(voice), text };
  const ready = size ? status?.zonos?.[size] && !status.zonos.busy
    : !auk || (status?.ready && !status.busy && status.state !== 'running');
  const canGenerate = Boolean(render && ready && text.trim() && !isTextOverLimit(text, 1000) && !take.busy);
  const submitHint = !canGenerate && !take.busy ? (
    !ready ? (
      size
        ? (!status?.zonos ? 'Checking Zonos setup…'
          : !status.zonos.supported ? 'Local Zonos requires Apple Silicon.'
            : status.zonos.busy ? 'Wait for Zonos setup to finish.'
              : 'Install this Zonos model above first.')
        : (!status ? 'Checking AuK setup…'
          : status.busy || status.state === 'running' ? 'Wait for AuK to finish.'
            : 'Set up AuK-Flash before generating.')
    ) : !text.trim() ? 'Enter a line to speak.'
      : isTextOverLimit(text, 1000) ? 'Shorten the line to 1,000 characters or fewer.'
        : directed ? directedValidation.blockers[0]
          : !voice ? 'Choose an available voice.'
            : voice.downloaded === false ? 'Download the selected voice first.'
              : ''
  ) : '';
  const submit = event => {
    event.preventDefault();
    if (canGenerate) take.importTake(null, render);
  };
  return <form onSubmit={submit} className="text-sm">
    <fieldset disabled={Boolean(take.busy)} className="min-w-0 space-y-3">
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,11rem),1fr))] gap-2">
        <div className="min-w-0">
          <label htmlFor="sample-engine">Speech engine</label>
          <select id="sample-engine" className="vs-field" value={engine} onChange={e => { patch({ engine: e.target.value, choice: '', rightsConfirmed: false }); take.clearError(); }}>
            {Object.entries(TTS_ENGINE_REGISTRY).map(([id, entry]) => <option key={id} value={id}>{entry.label}</option>)}
            <option value="qwen-design">Qwen3 · Voice design</option>
            <option value="zonos-small">Zonos 3 Small · Directed voice</option>
          </select>
        </div>
        {!directed && (!size || miniReady) && <PresetPicker {...{ engine, catalog, voice, patch }} />}
      </div>
      {size && <ZonosSetup key={size} size={size} status={status?.zonos} />}
      {directed && <VoiceDirection draft={take.draft} patch={patch} />}
      {auk && <div>
        {!status?.ready && <button type="button" className="text-port-accent underline" onClick={showSetup}>Check AuK setup</button>}
        {status?.busy && <p role="status">AuK is busy. Wait for the current render.</p>}
      </div>}
      <div><label htmlFor="sample-dialogue">Line to speak</label>
        <LimitedTextarea id="sample-dialogue" className="vs-field" rows={3} limit={1000} value={text} onChange={e => patch({ text: e.target.value })} />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className="port-btn port-btn-primary gap-2" disabled={!canGenerate}><Wand2 size={16} /> Generate base</button>
        {submitHint && <p role="status" className="text-xs text-port-text-muted">{submitHint}</p>}
        {!auk && <Link className="text-xs text-port-accent underline" to="/settings/voice">Voice setup</Link>}
      </div>
    </fieldset>
  </form>;
}

const SourceArt = memo(function SourceArt() {
  return <svg aria-hidden="true" viewBox="0 0 560 116" className="w-full max-w-lg" fill="none">
    {Array.from({ length: 23 }, (_, i) => {
      const d = Array.from({ length: 281 }, (__, k) => {
        const x = k / 280;
        const y = 58 + 48 * Math.sin(17 * x + i / 7) * Math.sin(Math.PI * x) ** 2 * Math.cos(5 * x + i / 17);
        return `${k ? 'L' : 'M'}${2 * k} ${y.toFixed(2)}`;
      }).join('');
      return <path key={i} d={d} stroke="currentColor" className={i < 11 ? 'text-port-accent' : 'text-port-accent-2'} opacity={0.35 + i / 40} />;
    })}
  </svg>;
});

function MicMeter({ stream }) {
  const meter = useRef(null);
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    let graph;
    try {
      graph = createStreamAnalyser(stream);
    } catch {
      setUnavailable(true);
      return undefined;
    }
    const frame = new Float32Array(graph.analyser.fftSize);
    let animation;
    const draw = () => {
      // A queued frame can run after the ref detaches and before passive cleanup.
      if (!meter.current) return;
      graph.analyser.getFloatTimeDomainData(frame);
      const peak = frame.reduce((max, sample) => Math.max(max, Math.abs(sample)), 0);
      const db = Math.max(-60, 20 * Math.log10(peak));
      meter.current.value = db;
      animation = requestAnimationFrame(draw);
    };
    draw();
    return () => { cancelAnimationFrame(animation); graph.close(); };
  }, [stream]);
  return unavailable ? <span className="text-xs">Input meter unavailable</span>
    : <label htmlFor="sample-meter" className="flex w-full max-w-sm flex-col gap-1 py-5 text-xs">Mic input · dBFS
      <meter id="sample-meter" ref={meter} min="-60" max="0" low="-35" high="-3" optimum="-12" className="w-full" />
    </label>;
}

function Recorder({ mic }) {
  if (!mic.supported) return <p className="text-xs text-port-text-muted">Recording needs microphone access over HTTPS or loopback.</p>;
  const { recording, opening, take, saving } = mic;
  const label = recording ? 'Stop recording' : opening ? 'Opening mic…' : take ? 'Retry recording import' : 'Record';
  return <div className="flex flex-wrap items-center justify-center gap-2">
    <button type="button" className={`port-btn gap-2 ${recording ? 'port-btn-danger' : 'port-btn-primary'}`}
      disabled={opening || saving} onClick={recording ? mic.stop : take ? mic.retry : mic.start}>
      {recording ? <Square size={16} /> : <Mic size={16} />} {label}
    </button>
    {recording && <span className="font-mono text-port-error">{formatTimecode(mic.elapsed, 1)}</span>}
    {mic.unsaved && <button type="button" className="port-studio-btn" disabled={saving} onClick={mic.discard}>Discard</button>}
  </div>;
}

export default function VoiceSource({ take, status, showSetup, reference, recipe }) {
  const generating = take.draft.open;
  const setGenerating = open => take.patch({ open, engine: take.draft.engine || (status?.ready ? 'auk' : 'piper') });
  const [drag, setDrag] = useState(false);
  const mic = take.mic;
  const blocked = mic.unsaved || mic.opening;
  const upload = file => { if (file) take.importTake(file); };
  return <div className="space-y-3 text-sm">
    {take.busy && (
      <div className="flex flex-wrap items-center gap-2 p-4">
        <span role="status" className="inline-flex items-center gap-2">
          <Loader2 size={18} aria-hidden="true" className="animate-spin" />
          <span>{take.busy}</span>
        </span>
        {!reference && take.cancelImport && (
          <button type="button" className="port-studio-btn" onClick={take.cancelImport}>Cancel</button>
        )}
      </div>
    )}
    {take.error && <p role="alert" className="text-port-error">{take.error} {reference && <button className="underline" onClick={take.retry}>Retry</button>}</p>}
    {recipe && <p className="text-port-accent break-words">Using settings from {recipe.label}</p>}
    {!reference && !take.busy && (generating ? <button type="button" className="port-studio-btn" onClick={() => { setGenerating(false); take.clearError(); }}>
      <ArrowLeft size={14} /> Record or upload</button> :
      <div className="vs-source">
        {mic.stream ? <MicMeter stream={mic.stream} /> : <SourceArt />}
        <h2 className="text-lg font-semibold">{mic.recording ? 'Recording your voice' : 'Start with a voice'}</h2>
        <p className="text-xs text-port-text-muted">One clean performance · up to 2 minutes</p>
        <div className="my-3 flex flex-wrap items-center justify-center gap-2">
          <Recorder mic={mic} />
          {!blocked && <>
            <FilePickerButton className={`port-btn port-btn-secondary gap-2 cursor-pointer ${drag ? 'ring-2 ring-port-accent' : ''}`}
              accept="audio/*,.wav,.mp3,.flac,.m4a,.aiff" onChange={event => upload(event.target.files?.[0])}
              onDragOver={event => { event.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
              onDrop={event => { event.preventDefault(); setDrag(false); upload(event.dataTransfer.files?.[0]); }}>
              <Upload size={16} /> Upload audio
            </FilePickerButton>
            <button type="button" className="port-btn port-btn-secondary gap-2" onClick={() => { setGenerating(true); take.clearError(); }}>
              <Wand2 size={16} /> Generate
            </button>
          </>}
        </div>
        {mic.error && <p role="alert" className="text-port-error">{mic.error}</p>}
        {!blocked && <p className="text-xs text-port-text-muted">WAV, MP3 or browser audio · AuK, Piper, Qwen3 or Zonos</p>}
      </div>)}
    {!reference && generating && <Generator {...{ take, status, showSetup }} />}
    {!reference && !generating && !take.busy && <p className="text-center text-xs text-port-text-muted">
      Use audio you own or have permission to edit and train on. Nothing is sent to an external service.
    </p>}
  </div>;
}
