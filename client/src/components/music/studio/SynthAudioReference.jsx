import { useId, useState } from 'react';
import useSwapFocus from '../../../hooks/useSwapFocus.js';
import useYoutubeTrackImport from '../../../hooks/useYoutubeTrackImport.js';
import useMounted from '../../../hooks/useMounted.js';
import TrackImportStatus from '../TrackImportStatus.jsx';
import AlbumTrackPicker from '../AlbumTrackPicker.jsx';
import useAsyncAction from '../../../hooks/useAsyncAction.js';
import { listTrackSummaries, trackAudioUrl } from '../../../services/apiTracks.js';
import { analyzeSynthReference } from '../../../services/apiMusic.js';
import { isYoutubeVideoUrl } from '../../../lib/youtubeUrl.js';
import { FIELD_CLASS, GHOST_BTN } from '../designerStyles';
import StudioButton from './StudioButton';

export default function SynthAudioReference({ summary, onChange, disabled }) {
  const id = useId();
  const [library, setLibrary] = useState(null);
  const [pick, loading] = useAsyncAction(async () => {
    const tracks = await listTrackSummaries({ silent: true });
    setLibrary(tracks.filter(row => row.audioFilename));
  });
  const [url, setUrl] = useState('');
  const [track, setTrack] = useState(null);
  const [renderId, setRenderId] = useState(null);
  const [filename, setFilename] = useState(null);
  const [error, setError] = useState('');
  const [analyzing, setAnalyzing] = useState(false);
  const mounted = useMounted();

  const analyze = async (imported, takeId) => {
    setRenderId(takeId);
    setTrack(imported);
    setFilename(null);
    onChange('');
    setAnalyzing(true);
    setError('');
    try {
      const result = await analyzeSynthReference(imported.id, { silent: true, ...(takeId && { renderId: takeId }) });
      if (!mounted.current) return;
      onChange(result.summary);
      setFilename(result.audioFilename);
    } catch (err) {
      if (mounted.current) setError(err.message || 'Could not analyze the reference audio.');
    } finally {
      if (mounted.current) setAnalyzing(false);
    }
  };

  const job = useYoutubeTrackImport({ onComplete: (imported) => {
    const take = imported.renders?.find(row => row.source === 'youtube' && row.audioFilename === imported.audioFilename);
    void analyze(imported, take?.id);
  } });
  const busy = job.active || analyzing || loading;
  // Choose is always mounted, so it takes the keyboard when Remove goes away. Buttons here use aria-disabled, not
  // disabled: a disabled button drops focus to the page, and a focused one cannot be moved back to.
  const chooseRef = useSwapFocus(!!track);
  const choose = () => { if (!busy && !disabled) void pick(); };
  const start = () => {
    if (busy || disabled || !isYoutubeVideoUrl(url)) return;
    setTrack(null);
    setFilename(null);
    setError('');
    onChange('');
    void job.start(url);
  };
  const clear = () => {
    if (busy || disabled) return;
    setTrack(null);
    setUrl('');
    setFilename(null);
    setError('');
    onChange('');
  };

  return (
    <details className="rounded border border-port-border p-2">
      <summary className="cursor-pointer text-sm">Reference audio{summary ? ' · ready' : ''}</summary>
      <div className="mt-2 space-y-2">
        <StudioButton ref={chooseRef} off={busy || disabled} onClick={choose}>
          {loading ? 'Loading tracks…' : 'Choose library track'}
        </StudioButton>
        <AlbumTrackPicker open={library !== null} tracks={library ?? []} single title="Choose reference track"
          onClose={() => setLibrary(null)} onAdd={([selected]) => analyze(selected)} />
        <label htmlFor={id} className="block text-sm">YouTube video link</label>
        <div className="flex flex-wrap items-center gap-2">
          <input id={id} type="url" value={url} placeholder="https://www.youtube.com/watch?v=…"
            onChange={event => setUrl(event.target.value)}
            onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); start(); } }}
            disabled={busy || disabled} className={`${FIELD_CLASS} min-w-0 flex-1 basis-48`} />
          <button type="button" className={GHOST_BTN} onClick={start} disabled={busy || disabled || !isYoutubeVideoUrl(url)}>
            Import &amp; analyze
          </button>
          {job.active && <button type="button" className={GHOST_BTN} onClick={job.cancel}>Cancel import</button>}
          {track && <StudioButton off={busy || disabled} onClick={clear}>Remove reference</StudioButton>}
        </div>
        <p className="text-xs text-port-text-muted">Use audio you have permission to use. PortOS saves YouTube imports in your music library and analyzes up to ten minutes of audio locally. Only the measurements go to the selected model. The new score does not sample the audio.</p>
        <TrackImportStatus job={job} className="text-sm" />
        {analyzing && <p role="status">Measuring tempo, energy and pitch clues…</p>}
        {error && <div role="alert" className="text-sm">
          {error}{' '}
          <button type="button" className={GHOST_BTN} disabled={busy || disabled} onClick={() => analyze(track, renderId)}>Retry analysis</button>
        </div>}
        {summary && filename && <div className="space-y-2">
          <p className="break-words text-sm">{track?.title}</p>
          <audio aria-label="Reference audio playback" controls preload="none" className="w-full max-w-sm" src={trackAudioUrl(filename)} />
          <details>
            <summary className="cursor-pointer text-sm">What the model receives</summary>
            <p className="whitespace-pre-wrap text-xs">{summary}</p>
          </details>
        </div>}
      </div>
    </details>
  );
}
