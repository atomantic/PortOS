/**
 * DawSynthStudio — the collapsible Synth studio drawer of a DAW Synth lane:
 * the Code tab's live remix, section, piano-roll and motion editors, opened on
 * the lane's live score.
 *
 * Every editor writes a whole new source through `onChange`, the contract
 * `CodePanel`'s `replaceCode` gives them, and the lane inspector commits it to
 * `lane.synthSource` as one undoable edit. The engine keeps the last version
 * that compiled in `live`, and the editors show that one until the next is ready.
 */

import { useMemo, useState } from 'react';
import toast from '../../ui/Toast';
import { formatCount } from '../../../lib/formatters';
import SynthEditors from '../studio/SynthEditors';
import { loopBars } from '../studio/scoreLanes';
import DawMidiTransfer from './DawMidiTransfer';
import DawSynthStatus from './DawSynthStatus';

export default function DawSynthStudio({ lane, live, engine, playing, loopRange, maxLength, focusTrack = null, onSeek, onChange }) {
  const [open, setOpen] = useState(Boolean(focusTrack));
  const [focus, setFocus] = useState(focusTrack ? { name: focusTrack, part: 0 } : null); // { name, part }
  const source = lane.synthSource ?? '';
  const { engineScore: score, original } = live?.validated ?? {};
  // Export only when the compiled score matches the lane's current source and succeeded.
  const exportScore = live?.status === 'live' && live.source === source ? score : null;
  // The lane's synth plays from bar 1, so the DAW playhead is its position. Remix moves go to the lane's own worklet.
  const controls = useMemo(() => engine && ({
    position: () => engine.position(),
    seek: onSeek,
    setRemix: (name, layer, values) => engine.liveSynth(lane.id)?.setRemix(name, layer, values),
    setGroupRemix: (group, values) => engine.liveSynth(lane.id)?.setGroupRemix(group, values),
  }), [engine, lane.id, onSeek]);
  const apply = (next) => {
    if (next.length > maxLength) {
      toast.error(`Studio edits exceed the ${formatCount(maxLength)}-character lane source limit.`);
      return 'rejected';
    }
    if (next === source) return 'unchanged';
    onChange(next);
    return 'applied';
  };

  return (
    <section aria-label="Synth studio" className="rounded border border-port-border">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="flex min-h-10 w-full items-center justify-between px-2 text-left text-xs font-semibold uppercase tracking-wider text-port-text-muted hover:text-port-text">
        Synth studio{focus ? ` · ${focus.name}` : ''} <span aria-hidden="true">{open ? '−' : '+'}</span>
      </button>
      {open && (
        <div className="space-y-2 border-t border-port-border p-2">
          <div className="text-xs"><DawSynthStatus lane={lane} live={live} /></div>
          <DawMidiTransfer score={exportScore} title={lane.name} onImport={apply} />
          {score
            ? <SynthEditors base={{ source: live.source, score, original }} source={source} failed={live.status === 'error'} controls={controls} playing={playing}
                loop={loopBars(score, loopRange)} focusLane={focus?.name} focusPart={focus?.part} onFocusLane={(name, part) => setFocus({ name, part })} onChange={apply} />
            : <p className="text-xs text-port-text-muted">The editors open once the lane’s current source compiles in the browser.</p>}
        </div>
      )}
    </section>
  );
}
