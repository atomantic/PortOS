// Dialogue search of the take in the source monitor: finds a spoken phrase in its captions, seeks to it and marks it.
import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import FilePickerButton from '../ui/FilePickerButton';
import { formatTimecode, plural } from '../../lib/formatters';
import { CAPTION_FILE_MAX_BYTES, parseCaptionFile, usableCaptionCues } from '../../lib/captionCues.js';
import { buildCaptionIndex, captionMarkRange, searchCaptions } from '../../lib/captionSearch.js';
import { pluralize } from '../../lib/textUtils.js';

const BUTTON = 'port-studio-btn pointer-coarse:min-h-11 disabled:opacity-40';

/** The cues of a source's own `.vtt` file: null while it loads, then `{ cues }` or `{ error }`. */
function useCaptionUrl(url, wanted) {
  const [loaded, setLoaded] = useState(null);
  useEffect(() => {
    if (!url || !wanted) return undefined;
    let current = true;
    // Only this install's own files: a record must not make the browser call another host.
    const read = /^\/(?![/\\])/.test(url)
      ? fetch(url).then((response) => (response.ok ? response.text() : Promise.reject(new Error(response.statusText))))
      : Promise.reject(new Error('Not a local file'));
    read.then(
      (text) => { if (current) setLoaded({ url, ...parseCaptionFile(text, 'source.vtt') }); },
      () => { if (current) setLoaded({ url, error: 'The captions of this source did not load.' }); },
    );
    return () => { current = false; };
  }, [url, wanted]);
  return loaded?.url === url ? loaded : null;
}

const Match = memo(function Match({ result, source, onSeek, onMark, onNotice, unknownLengthId }) {
  const range = captionMarkRange(result, source);
  const known = source.durationSec > 0;
  const span = `${formatTimecode(result.startSec)} to ${formatTimecode(result.endSec)}`;
  const mark = () => {
    onSeek(range.inSec);
    onMark({ inSec: range.inSec, outSec: range.outSec });
    onNotice(`Marked ${formatTimecode(range.inSec)} to ${formatTimecode(range.outSec)}. The cut did not change.`);
  };
  return (
    <li className="space-y-1 rounded border border-port-border bg-port-bg p-2">
      <p className="font-mono tabular-nums text-port-text">
        {span}{result.count > 1 && <span className="font-sans text-port-text-muted"> · {result.count} times</span>}
      </p>
      {result.cues.map((cue, index) => (
        // The cues of one result never reorder.
        <p key={index} dir="auto" className="whitespace-pre-wrap break-words text-port-text">{cue.text}</p>
      ))}
      {known && range.reason && <p className="text-port-warning">{range.reason}</p>}
      {range.clipped && (
        <p className="text-port-warning">
          This match runs past the end of the source. Out is clipped to {formatTimecode(range.outSec)}.
        </p>
      )}
      <div className="flex flex-wrap gap-1">
        <button
          type="button"
          onClick={() => onSeek(range.inSec ?? result.startSec)}
          disabled={known && result.startSec >= source.durationSec}
          aria-label={`Seek to ${formatTimecode(result.startSec)}`}
          className={BUTTON}
        >
          Seek
        </button>
        <button
          type="button"
          onClick={mark}
          disabled={!!range.reason}
          aria-label={`Mark range ${span}`}
          aria-describedby={known ? undefined : unknownLengthId}
          className={BUTTON}
        >
          Mark range
        </button>
      </div>
    </li>
  );
});

function DialogueSearch({ source, onSeek, onMark }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  // `{ name, cues }` of the attached file. It lives only as long as this source is open.
  const [attached, setAttached] = useState(null);
  const [fileError, setFileError] = useState(null);
  const [notice, setNotice] = useState('');
  const readRef = useRef(0);

  const own = useMemo(() => usableCaptionCues(source.cues), [source.cues]);
  const hasOwnCues = own.cues.length > 0;
  const url = hasOwnCues ? null : source.captionSrc;
  const fromUrl = useCaptionUrl(url, open);
  const loading = Boolean(url) && !fromUrl;
  const sourceCues = hasOwnCues ? own.cues : fromUrl?.cues;
  const cues = sourceCues ?? attached?.cues;
  const index = useMemo(() => (cues ? buildCaptionIndex(cues) : null), [cues]);
  const found = useMemo(() => (index ? searchCaptions(index, query) : null), [index, query]);

  /** Makes any file still being read too late to count, and returns the number of this pick. */
  const startPick = () => {
    readRef.current += 1;
    setFileError(null);
    setNotice('');
    return readRef.current;
  };
  const attach = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const pick = startPick();
    const parsed = file.size > CAPTION_FILE_MAX_BYTES
      ? { error: `This file is larger than ${CAPTION_FILE_MAX_BYTES / (1024 * 1024)} MB. Attach the captions of this take only.` }
      : await file.text().then(
        (text) => parseCaptionFile(text, file.name),
        () => ({ error: 'This file could not be read. Choose it again.' }),
      );
    if (pick !== readRef.current) return;
    if (parsed.error) setFileError(`${file.name}: ${parsed.error}`);
    else setAttached({ name: file.name, cues: parsed.cues });
  };
  const remove = () => {
    startPick();
    setAttached(null);
    // The pressed button goes away with the file.
    document.getElementById(`${id}-file`).focus();
  };

  let summary = '';
  if (found?.reason) summary = found.reason;
  else if (found && query.trim()) {
    if (found.total > found.results.length) summary = `Showing the first ${found.results.length} of ${found.total} matches.`;
    else summary = found.total === 0 ? 'No matches.' : pluralize(found.total, 'match', 'matches');
  }

  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)} className="text-xs text-port-text-muted">
      <summary className="min-h-9 pointer-coarse:min-h-11 cursor-pointer content-center font-medium text-port-text">
        Search dialogue
      </summary>
      <div className="space-y-2">
        {loading && <p role="status">Loading the captions of this source…</p>}
        {fromUrl?.error && <p role="alert" className="text-port-warning">{fromUrl.error}</p>}
        {own.skipped > 0 && (
          <p className="text-port-warning">{plural(own.skipped, 'caption')} of this source cannot be used: no valid time or text.</p>
        )}
        {sourceCues && <p>Searching the captions of this source.</p>}
        {!sourceCues && !loading && (
          <>
            <p>
              {attached ? `Searching ${attached.name}.` : 'This source has no captions. Attach a .srt or .vtt file to search its dialogue.'}
              {' '}The file stays in this tab until you open another source. It is not uploaded or saved.
            </p>
            <div className="flex flex-wrap gap-1">
              <FilePickerButton id={`${id}-file`} accept=".srt,.vtt" onChange={attach} className={BUTTON}>
                {attached ? 'Replace caption file' : 'Attach caption file'}
              </FilePickerButton>
              {attached && <button type="button" onClick={remove} className={BUTTON}>Remove caption file</button>}
            </div>
          </>
        )}
        {fileError && <p role="alert" className="text-port-warning">{fileError}</p>}
        {cues && (
          <div className="space-y-1">
            <label htmlFor={`${id}-query`} className="block">Words spoken</label>
            <input
              id={`${id}-query`}
              type="search"
              value={query}
              onChange={(event) => { setQuery(event.target.value); setNotice(''); }}
              className="w-full min-h-9 pointer-coarse:min-h-11 rounded border border-port-border bg-port-bg px-2 text-port-text"
            />
          </div>
        )}
        <p role="status">{summary}</p>
        {found?.results.length > 0 && (
          <>
            {!(source.durationSec > 0) && (
              <p id={`${id}-length`} className="text-port-warning">{captionMarkRange(found.results[0], source).reason}</p>
            )}
            <ul aria-label="Dialogue matches" className="space-y-1">
              {found.results.map((result) => (
                <Match key={result.key} result={result} source={source} onSeek={onSeek} onMark={onMark} onNotice={setNotice} unknownLengthId={`${id}-length`} />
              ))}
            </ul>
          </>
        )}
        <p role="status" className="text-port-success">{notice}</p>
      </div>
    </details>
  );
}

/**
 * `source` is `{ id, durationSec, fps, cues, captionSrc }`: `durationSec` is the length the monitor trusts, or null.
 * `onSeek(sec)` moves the source picture and `onMark({ inSec, outSec })` sets its marks; neither edits the cut.
 * Another `id` starts over: the query, the matches, an attached file and a read still under way all belong to one source.
 */
const VideoTimelineSourceDialogue = memo(function VideoTimelineSourceDialogue(props) {
  return <DialogueSearch key={props.source.id} {...props} />;
});

export default VideoTimelineSourceDialogue;
