/**
 * Synced lyrics of a track's active take (#23603): align the lyric sheet to the audio
 * (MMS_FA on a cached vocal stem, Whisper otherwise), follow the line being sung while the
 * take plays, click a line to seek, and download LRC / SRT / WebVTT.
 *
 * Mount with `key={trackId/audioFilename}`: the cues belong to one take, so a new take starts clean.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import toast from '../ui/Toast';
import JobProgress from '../ui/JobProgress.jsx';
import useSseJobSlot from '../../hooks/useSseJobSlot.js';
import { formatTimecode } from '../../lib/formatters';
import {
  cancelTrackLyricAlign,
  getTrackLyricCues,
  saveTrackLyricLine,
  startTrackLyricAlign,
  trackAudioUrl,
  trackLyricAlignEventsUrl,
  trackLyricExportUrl,
} from '../../services/apiTracks.js';
import { GHOST_BTN } from './designerStyles';
import useCoalescedRead from '../../hooks/useCoalescedRead.js';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import useSwapFocus from '../../hooks/useSwapFocus.js';

const EXPORT_FORMATS = [['lrc', 'LRC'], ['srt', 'SRT'], ['vtt', 'VTT']];
const STAGE_LABELS = {
  preparing: 'Preparing', separating: 'Separating vocals', decoding: 'Decoding audio', 'loading-model': 'Loading model',
  'downloading-model': 'Downloading model', transcribing: 'Transcribing', saving: 'Saving',
};
const SOURCE_LABELS = { 'mms-fa': 'MMS_FA on vocal stem', whisper: 'Whisper on full mix', manual: 'Edited by hand' };

/** Index of the cue being sung at `time`: the last line that has started and not yet ended, or -1. */
export function activeCueIndex(cues, time) {
  let found = -1;
  cues.forEach((cue, index) => {
    if (typeof cue.startSec !== 'number' || cue.startSec > time) return;
    const end = typeof cue.endSec === 'number' ? cue.endSec : Infinity;
    if (time < end) found = index;
  });
  return found;
}

export default function TrackSyncedLyricsPanel({ trackId, audioFilename, hasLyrics }) {
  // undefined: loading, null: nothing aligned yet, object: the stored cues.
  const [lyricCues, setLyricCues] = useState(undefined);
  const [loadError, setLoadError] = useState(null);
  const [time, setTime] = useState(0);
  const audioRef = useRef(null);

  useEffect(() => {
    let live = true;
    getTrackLyricCues(trackId, undefined, { silent: true })
      .then((res) => { if (live) { setLyricCues(res.lyricCues); setLoadError(null); } })
      .catch((err) => { if (live) setLoadError(err?.message || 'Could not load synced lyrics'); });
    return () => { live = false; };
  }, [trackId]);

  // The DAW's lyrics lane edits the same lines. A failed re-read keeps the lines on screen.
  const reread = useCallback(() => getTrackLyricCues(trackId, undefined, { silent: true })
    .then((res) => { setLyricCues(res.lyricCues); setLoadError(null); })
    .catch(() => {}), [trackId]);
  const refresh = useCoalescedRead(reread);
  useSocketEvent('track:changed', ({ id }) => { if (id === trackId) refresh(); }, { reconcile: refresh });

  const job = useSseJobSlot({
    startRequest: () => startTrackLyricAlign(trackId, {}, { silent: true }),
    eventsUrl: trackLyricAlignEventsUrl,
    cancelRequest: cancelTrackLyricAlign,
    onComplete: (frame) => setLyricCues(frame.lyricCues),
    successToast: () => 'Lyrics aligned',
    errorFallback: 'Lyric alignment failed',
    canceledMessage: 'Lyric alignment cancelled',
    lostConnectionMessage: 'Lost connection to the lyric alignment',
    startErrorFallback: 'Failed to start lyric alignment',
  });
  const swapRef = useSwapFocus(job.active);

  const cues = lyricCues?.cues ?? [];
  const timed = cues.some((cue) => typeof cue.startSec === 'number');
  const active = activeCueIndex(cues, time);

  const seek = (cue) => {
    const audio = audioRef.current;
    if (!audio || typeof cue.startSec !== 'number') return;
    audio.currentTime = cue.startSec;
    // A refused autoplay still leaves the playhead on the line.
    audio.play?.()?.catch?.(() => {});
  };

  // Manual timing fix: the line starts where the playhead is now, and a later Re-align keeps it.
  const retime = async (cue) => {
    const startSec = Math.round((audioRef.current?.currentTime ?? 0) * 100) / 100;
    try {
      const res = await saveTrackLyricLine(trackId, undefined, { id: cue.id, startSec }, { silent: true });
      setLyricCues(res.lyricCues);
    } catch (err) {
      // The line can be gone after a newer alignment: show the current ones.
      refresh();
      toast.error(err?.message || 'Could not save the line timing');
    }
  };

  return (
    <section aria-label="Synced lyrics" className="space-y-2">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <span className="block text-xs uppercase tracking-wider text-gray-500">Synced lyrics</span>
        <div className="flex items-center gap-2 flex-wrap">
          {job.active ? (
            <JobProgress cancelRef={swapRef} className="text-xs text-gray-400" label={STAGE_LABELS[job.stage] || 'Aligning'} percent={job.percent || null}
              barLabel="Lyric alignment progress" onCancel={job.cancel} cancelClassName={GHOST_BTN} />
          ) : (
            <button ref={swapRef} type="button" onClick={() => job.start()} disabled={!hasLyrics} className={GHOST_BTN}
              title={hasLyrics ? 'Time each lyric line and word against this take' : 'Add lyrics to the track and save it first'}>
              {timed ? 'Re-align lyrics' : 'Align lyrics'}
            </button>
          )}
          {timed ? EXPORT_FORMATS.map(([format, label]) => (
            <a key={format} href={trackLyricExportUrl(trackId, format)} download className={GHOST_BTN}
              aria-label={`Export ${label}`}>{label}</a>
          )) : null}
        </div>
      </div>

      {/* The player the lines seek; it mirrors the take the cues were aligned against. */}
      <audio aria-label="Track audio for synced lyrics" ref={audioRef} controls preload="metadata" src={trackAudioUrl(audioFilename)} className="w-full h-9"
        onTimeUpdate={(event) => setTime(event.currentTarget.currentTime)} />

      {loadError ? (
        <p className="text-xs text-port-error" role="alert">{loadError}</p>
      ) : lyricCues === undefined ? (
        <p className="text-xs text-gray-500">Loading synced lyrics…</p>
      ) : !timed ? (
        <p className="text-xs text-gray-500">
          {hasLyrics ? 'Not aligned yet. Align lyrics to time every line against this take.' : 'Add lyrics to this track, save it, then align them to the audio.'}
        </p>
      ) : (
        <>
          <p className="text-[11px] text-gray-500">{SOURCE_LABELS[lyricCues.alignmentSource] || lyricCues.alignmentSource}</p>
          <ol className="max-h-64 overflow-y-auto rounded-lg border border-port-border bg-port-bg divide-y divide-port-border">
            {cues.map((cue, index) => {
              const seekable = typeof cue.startSec === 'number';
              return (
                <li key={cue.id || index} className="flex items-stretch">
                  <button
                    type="button"
                    disabled={!seekable}
                    onClick={() => seek(cue)}
                    aria-current={index === active ? 'true' : undefined}
                    className={`flex-1 min-w-0 text-left px-3 py-1.5 text-sm flex gap-3 min-h-[36px] ${index === active ? 'bg-port-accent/20 text-port-text' : 'text-gray-300 hover:bg-port-card'} disabled:opacity-60`}
                  >
                    <span className="font-mono text-xs text-gray-500 shrink-0 w-14">{seekable ? formatTimecode(cue.startSec) : '--:--'}</span>
                    <span className="min-w-0">{cue.text}</span>
                    {seekable ? null : <span className="ml-auto shrink-0 text-xs text-port-warning">Needs a start</span>}
                  </button>
                  <button type="button" onClick={() => retime(cue)} aria-label={`Set start of line ${index + 1} to playhead`}
                    title="Set this line's start to the playhead" className="shrink-0 px-2 text-[11px] text-gray-400 hover:text-white hover:bg-port-card min-w-[44px]">
                    Set start
                  </button>
                </li>
              );
            })}
          </ol>
        </>
      )}
    </section>
  );
}
