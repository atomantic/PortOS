/**
 * DawSynthStudio — the collapsible Synth studio drawer of a DAW Synth lane:
 * the Code tab's live remix, section, piano-roll and motion editors, opened on
 * the lane's live score.
 *
 * Every editor writes a whole new source through `onChange`, the contract
 * `CodePanel`'s `replaceCode` gives them, and the lane inspector commits it to
 * `lane.synthSource` as one undoable edit. The editors appear only for the
 * score compiled from the lane's current source, so an edit is never made
 * against a stale score.
 */

import { useMemo, useState } from 'react';
import toast from '../../ui/Toast';
import { formatCount } from '../../../lib/formatters';
import LiveRemix from '../studio/LiveRemix';
import SectionEditor from '../studio/SectionEditor';
import StudioRoll from '../studio/StudioRoll';

export default function DawSynthStudio({ lane, live, engine, playing, maxLength, focusTrack = null, onSeek, onChange }) {
  const [open, setOpen] = useState(Boolean(focusTrack));
  const [focus, setFocus] = useState(focusTrack ? { name: focusTrack, part: 0 } : null); // { name, part }
  const activeFocus = focus?.name ? focus : (focusTrack ? { name: focusTrack, part: 0 } : null);
  const source = lane.synthSource ?? '';
  const validated = live?.status === 'live' && live.source === source ? live.validated : null;
  const score = validated?.engineScore;
  // The lane's synth plays from bar 1, so the DAW playhead is its position. Remix moves go to the lane's own worklet.
  const controls = useMemo(() => engine && ({
    position: () => engine.position(),
    seek: onSeek,
    setRemix: (name, layer, values) => engine.liveSynth(lane.id)?.setRemix(name, layer, values),
    setGroupRemix: (group, values) => engine.liveSynth(lane.id)?.setGroupRemix(group, values),
  }), [engine, lane.id, onSeek]);
  const apply = (next) => {
    if (next.length > maxLength) toast.error(`Studio edits exceed the ${formatCount(maxLength)}-character lane source limit.`);
    else if (next !== source) onChange(next);
  };

  return (
    <section aria-label="Synth studio" className="rounded border border-port-border">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="flex min-h-10 w-full items-center justify-between px-2 text-left text-xs font-semibold uppercase tracking-wider text-gray-400 hover:text-white">
        Synth studio{activeFocus?.name ? ` · ${activeFocus.name}` : ''} <span aria-hidden="true">{open ? '−' : '+'}</span>
      </button>
      {open && (
        <div className="space-y-2 border-t border-port-border p-2">
          {score ? (
            <>
              {validated.warning && <p role="status" className="break-words text-xs text-port-warning">{validated.warning}</p>}
              <LiveRemix key={`remix:${source}`} loop={null} score={score} source={source} onChange={apply} controls={controls} playing={playing} />
              <SectionEditor key={`sections:${source}`} original={validated.original ?? score} score={score} loop={null} source={source} onChange={apply} />
              <StudioRoll key={activeFocus?.name} focusLane={activeFocus?.name} focusPart={activeFocus?.part}
                performed={score} controls={controls} playing={playing}
                score={validated.original ?? score} source={source}
                onChange={(next, name, part) => { setFocus({ name, part }); apply(next); }} />
            </>
          ) : (
            <p className="text-xs text-gray-500">
              {live?.status === 'compiling' ? 'Compiling the lane…' : 'The editors open once the lane’s current source compiles in the browser.'}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
