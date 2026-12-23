/**
 * DawSynthBars — the bars one PortOS Synth track plays in, as number fields in the lane inspector.
 * The timeline drags the same windows (`DawSynthTrackRow`); both write the track's `.during("…")` in the lane's source.
 */

import { useEffect, useState } from 'react';
import { dragTrackWindow, trackWindowRoom, writeTrackWindows } from '../studio/trackWindows';
import { CommitNumber } from './DawFields';

export default function DawSynthBars({ lane, track, bars, onChange }) {
  // The song compiles after each edit. Until then the source says the edited bars and `track.windows` the old ones.
  const [edited, setEdited] = useState(null);
  useEffect(() => setEdited(null), [track.windows]);
  const windows = edited ?? track.windows;
  const write = (next) => writeTrackWindows(lane.synthSource ?? '', track.name, windows, next, bars);
  const id = `daw-lane-${lane.id}-bars-${track.name}`;
  if (write(windows) === null) {
    return (
      <p className="text-xs text-port-text-muted">
        Plays in bars {windows.map(([from, to]) => (to - from > 1 ? `${from + 1}–${to}` : to)).join(', ')}. Change them in the code.
      </p>
    );
  }
  const commit = (next) => {
    if (next === windows) return;
    setEdited(next);
    onChange(write(next));
  };
  return (
    <div role="group" aria-label={`Bars ${track.name} plays in`} className="grid grid-cols-2 gap-2">
      {windows.map(([from, to], index) => {
        const [low, high] = trackWindowRoom(windows, index, bars);
        const part = windows.length > 1 ? `Part ${index + 1} ` : '';
        return [
          <CommitNumber key={`first-${index}`} id={`${id}-${index}-first`} label={`${part}First bar`} integer value={from + 1} min={low + 1} max={to}
            onCommit={(bar) => commit(dragTrackWindow(windows, index, 'start', bar - 1 - from, bars))} />,
          <CommitNumber key={`last-${index}`} id={`${id}-${index}-last`} label={`${part}Last bar`} integer value={to} min={from + 1} max={high}
            onCommit={(bar) => commit(dragTrackWindow(windows, index, 'end', bar - to, bars))} />,
        ];
      })}
    </div>
  );
}
