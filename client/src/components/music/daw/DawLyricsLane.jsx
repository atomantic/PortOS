/**
 * DawLyricsLane — the collapsible Lyrics & Chords row under the DAW lanes.
 *
 * Section bands and chord labels from the take's analysis, and its synced lyric lines, all placed on the
 * timeline through the clip that plays the take. The line being sung follows the playhead, a click on a
 * line seeks to it, the pencil edits its text (also in the track's lyrics) or moves its start to the
 * playhead (kept by a later Re-align), and LRC / SRT / WebVTT download from the header. Rendered inside
 * `DawTimeline`'s scrolling area.
 */

import { useEffect, useRef, useState } from 'react';
import { focusGroup } from '../../../lib/a11yKeyboard';
import { ChevronDown, ChevronRight, Pencil } from '../../icons';
import toast from '../../ui/Toast';
import { trackLyricExportUrl } from '../../../services/apiTracks.js';
import { activeCueIndex } from '../TrackSyncedLyricsPanel';
import { timelineSegments } from './dawIntel.js';
import { useDawIntel } from './DawIntelProvider';
import { HEADER_WIDTH_REM } from './DawTimeline';

const EXPORT_FORMATS = [['lrc', 'LRC'], ['srt', 'SRT'], ['vtt', 'VTT']];
const BAND = ['bg-port-accent/15', 'bg-port-accent/30'];
const BTN = 'inline-flex min-h-7 items-center gap-1 rounded border border-port-border px-1.5 text-[10px] text-gray-300 hover:border-port-accent pointer-coarse:min-h-11';
const LINE_MIN_PX = 28;

function CueEditor({ cue, index, left, onSave, onStartAtPlayhead, onClose }) {
  const [text, setText] = useState(cue.text);
  const [saving, setSaving] = useState(false);
  const formRef = useRef(null);
  const inputRef = useRef(null);
  useEffect(() => {
    inputRef.current.focus({ preventScroll: true });
    formRef.current.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, []);
  const close = () => {
    // Focus is in the form, or fell off a button that saving disabled. A control the user moved on to keeps it.
    const at = document.activeElement;
    const form = formRef.current;
    if (form && (at === document.body || form.contains(at))) focusGroup(form.parentElement.querySelector(`[data-line="${index}"]`));
    onClose();
  };
  const run = async (action) => {
    setSaving(true);
    try {
      await action();
      close();
    } catch (err) {
      toast.error(err?.message || 'Could not save the lyric line');
      setSaving(false);
    }
  };
  return (
    <form ref={formRef} aria-label={`Edit line ${index + 1}`} className="absolute top-0 z-30 flex min-w-72 flex-wrap items-center gap-1 rounded border border-port-accent bg-port-bg p-1 shadow-lg" style={{ left }}
      onSubmit={(event) => { event.preventDefault(); if (text.trim() && !saving) run(() => onSave(text.trim())); }}
      onKeyDown={(event) => { if (event.key === 'Escape') close(); }}>
      <label className="sr-only" htmlFor="daw-lyric-edit">Lyric line</label>
      <input ref={inputRef} id="daw-lyric-edit" className="min-w-40 flex-1 rounded border border-port-border bg-port-card px-2 py-1 text-xs text-white" value={text} maxLength={500}
        onChange={(event) => setText(event.target.value)} />
      <button type="submit" className={BTN} disabled={saving || !text.trim()}>Save</button>
      <button type="button" className={BTN} disabled={saving} title="Start this line where the playhead is" onClick={() => run(onStartAtPlayhead)}>Start at playhead</button>
      <button type="button" className={BTN} onClick={close}>Cancel</button>
    </form>
  );
}

export default function DawLyricsLane({ engine, playing, pxPerSec, seconds, revision, onSeek }) {
  const intel = useDawIntel();
  const [open, setOpen] = useState(true);
  const [active, setActive] = useState(-1);
  // `{ cue, index }` as the editor opened. An alignment can move or replace the line meanwhile, so it is followed by id.
  const [editing, setEditing] = useState(null);
  const activeRef = useRef(-1);
  const cues = intel?.data.lyricCues?.cues;
  const movedTo = editing ? (cues ?? []).findIndex((cue) => cue.id === editing.cue.id) : -1;
  const editIndex = movedTo < 0 ? editing?.index : movedTo;
  const editCue = movedTo < 0 ? editing?.cue : cues[movedTo];
  const mapper = intel?.mapper;

  // Follow the engine clock without re-rendering every frame: state changes only when the line does.
  useEffect(() => {
    if (!cues || !mapper) return undefined;
    const place = () => {
      const next = activeCueIndex(cues, mapper.toSource(engine?.position() ?? 0));
      if (next !== activeRef.current) {
        activeRef.current = next;
        setActive(next);
      }
    };
    place();
    if (!playing) return undefined;
    let frame = requestAnimationFrame(function tick() {
      place();
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [engine, playing, revision, cues, mapper]);

  if (!intel?.target) return null;
  const { analysis, target, state } = intel;
  const px = (sec) => sec * pxPerSec;
  const sections = timelineSegments(analysis?.sections, mapper);
  const chords = timelineSegments(analysis?.chords, mapper);
  const timed = (cues ?? []).flatMap((cue, index) => (typeof cue.startSec === 'number' ? [{ cue, index, startSec: mapper.toTimeline(cue.startSec) }] : []));
  const hasTiming = timed.length > 0;
  // Lines with no start, listed under the timed line each one follows.
  const needStart = new Map();
  let followed = 0;
  for (const [index, cue] of (hasTiming ? cues : []).entries()) {
    if (typeof cue.startSec === 'number') followed = mapper.toTimeline(cue.startSec);
    else needStart.set(followed, [...(needStart.get(followed) ?? []), { cue, index }]);
  }
  const laneHeight = needStart.size ? 112 : 80;
  const lineEnd = (entry, next) => {
    const end = typeof entry.cue.endSec === 'number' ? mapper.toTimeline(entry.cue.endSec) : (next?.startSec ?? entry.startSec + 2);
    return Math.max(end, entry.startSec + LINE_MIN_PX / pxPerSec);
  };
  const startAtPlayhead = (id) => intel.saveLine({
    id, startSec: Math.max(0, Math.round(mapper.toSource(engine?.position() ?? 0) * 100) / 100),
  });

  return (
    <div className="flex border-t border-port-border" data-daw-lyrics-lane>
      <div className="sticky left-0 z-10 flex shrink-0 flex-col gap-1 border-r border-port-border bg-port-card port-opaque-surface p-2" style={{ width: `${HEADER_WIDTH_REM}rem` }}>
        <button type="button" className="flex items-center gap-1 text-left text-xs font-medium text-gray-200" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />} Lyrics &amp; Chords
        </button>
        {open && (
          <div className="flex flex-wrap items-center gap-1">
            {hasTiming ? EXPORT_FORMATS.map(([format, label]) => (
              <a key={format} className={BTN} href={trackLyricExportUrl(target.trackId, format, target.renderId ?? undefined)} download aria-label={`Export ${label}`}>{label}</a>
            )) : <span className="text-[10px] text-gray-500">{state.status === 'loading' ? 'Loading…' : 'Not aligned yet'}</span>}
          </div>
        )}
      </div>
      <div className="relative min-w-0 shrink-0" style={{ width: px(seconds), height: open ? laneHeight : 20 }} role="group" aria-label="Lyrics and chords">
        {open && (
          <>
            {sections.map((section, index) => (
              <span key={`${section.label}-${section.startSec}`} data-section className={`absolute top-0 h-5 truncate border-l border-port-border px-1 text-[10px] leading-5 text-port-text ${BAND[index % 2]}`}
                style={{ left: px(section.startSec), width: px(section.endSec - section.startSec) }} title={section.label}>{section.label}</span>
            ))}
            {chords.map((chord) => (
              <span key={`${chord.label}-${chord.startSec}`} data-chord className="absolute top-5 h-5 truncate border-l border-port-border/60 px-1 font-mono text-[10px] leading-5 text-port-accent"
                style={{ left: px(chord.startSec), width: px(chord.endSec - chord.startSec) }}>{chord.label}</span>
            ))}
            {timed.map((entry, position) => {
              const { cue, index, startSec } = entry;
              const width = px(lineEnd(entry, timed[position + 1]) - startSec);
              return (
                <div key={cue.id ?? index} role="group" aria-label={`Line ${index + 1}`} data-line={index} className={`absolute top-10 flex h-8 items-stretch overflow-hidden rounded-sm border ${index === active ? 'border-port-accent bg-port-accent/30 text-port-text' : 'border-port-border bg-port-bg text-gray-300'}`}
                  style={{ left: px(startSec), width }}>
                  <button type="button" className="min-w-0 flex-1 truncate px-1 text-left text-xs hover:bg-port-card" aria-current={index === active ? 'true' : undefined}
                    title={cue.text} onClick={() => onSeek(Math.max(0, startSec))}>{cue.text}</button>
                  <button type="button" className="shrink-0 px-1.5 text-gray-400 hover:text-white pointer-coarse:min-h-11 pointer-coarse:min-w-11 port-hit-target-24" aria-label={`Edit line ${index + 1}`} onClick={() => setEditing({ cue, index })}>
                    <Pencil className="h-3 w-3" />
                  </button>
                </div>
              );
            })}
            {[...needStart].map(([left, lines]) => (
              <div key={left} className="absolute top-20 flex gap-1" style={{ left: px(Math.max(0, left)) }}>
                {lines.map(({ cue, index }) => (
                  <div key={cue.id ?? index} role="group" aria-label={`Line ${index + 1}`} data-line={index} className="flex">
                    <button type="button" className={`${BTN} max-w-60 whitespace-nowrap border-port-warning bg-port-bg`} title={cue.text} onClick={() => setEditing({ cue, index })}>
                      <span className="text-port-warning">Needs a start:</span><span className="truncate">{cue.text}</span>
                    </button>
                  </div>
                ))}
              </div>
            ))}
            {editing && (
              <CueEditor key={editCue.id} cue={editCue} index={editIndex} left={px(Math.max(0, mapper.toTimeline(editCue.startSec ?? 0)))}
                // Text left as it was when the editor opened is not an edit, so it cannot undo a correction made elsewhere.
                onSave={async (text) => { if (text !== editing.cue.text) await intel.saveLine({ id: editCue.id, text }); }}
                onStartAtPlayhead={() => startAtPlayhead(editCue.id)} onClose={() => setEditing(null)} />
            )}
            {!sections.length && !chords.length && !hasTiming && (
              <p className="absolute left-2 top-2 text-[11px] text-gray-500">Analyze the take and align its lyrics from Audio intelligence to fill this lane.</p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
