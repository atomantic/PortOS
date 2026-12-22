// Make a cue with the operator's Suno account, then bring the chosen song back through the audio library.
import { useState } from 'react';
import useYoutubeTrackImport from '../../../hooks/useYoutubeTrackImport.js';
import { isSunoSongUrl } from '../../../../../server/lib/sunoSong.js';
import LimitedTextarea from '../../ui/LimitedTextarea.jsx';
import SunoMcpPanel from '../../music/SunoMcpPanel.jsx';

const field = 'min-h-7 min-w-0 w-full rounded border border-port-border bg-port-bg px-1.5 text-xs pointer-coarse:min-h-11';

export default function FilmSunoSource({ title, target, onTake }) {
  const [prompt, setPrompt] = useState('');
  const [lyrics, setLyrics] = useState('');
  const [link, setLink] = useState('');
  const { active, percent, start, cancel } = useYoutubeTrackImport({ onComplete: (track, url) => onTake({
    filename: track.audioFilename, label: track.title, origin: 'generated', ...(track.durationSec ? { durationSec: track.durationSec } : {}),
    generation: { provider: 'Suno', model: 'Suno song', input: (track.prompt || url).slice(0, 8000) },
  }) });
  const bring = (url) => { setLink(url); void start(url, url); };
  return (
    <div className="space-y-2">
      <p className="text-port-text-muted">Uses your own Suno account. Suno gives no price before you create a song, so the cost is unknown, and it chooses the length. Connecting opens Suno, then returns to Music; save this film first.</p>
      <label className="grid gap-1">Suno prompt<LimitedTextarea className={`${field} min-h-16`} limit={3000} value={prompt} onChange={(event) => setPrompt(event.target.value)} /></label>
      <label className="grid gap-1">Lyrics (optional)<LimitedTextarea className={`${field} min-h-10`} limit={5000} value={lyrics} onChange={(event) => setLyrics(event.target.value)} /></label>
      <SunoMcpPanel title={`${title} · ${target.label}`.slice(0, 80)} prompt={prompt} lyrics={lyrics} onUseSong={active ? undefined : bring} />
      <div className="flex flex-wrap items-end gap-2">
        <label className="grid min-w-40 flex-1 gap-1">Finished Suno song link<input className={field} value={link} disabled={!!active} placeholder="https://suno.com/song/…" onChange={(event) => setLink(event.target.value)} /></label>
        <button type="button" className="port-studio-btn" disabled={!!active || !isSunoSongUrl(link)} onClick={() => bring(link.trim())}>Import song</button>
        {active && <button type="button" className="port-studio-btn" onClick={cancel}>Cancel import</button>}
      </div>
      {active && <p role="status">Importing from Suno{percent ? ` · ${Math.round(percent)}%` : '…'}</p>}
    </div>
  );
}
