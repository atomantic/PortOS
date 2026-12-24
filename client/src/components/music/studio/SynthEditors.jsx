/**
 * SynthEditors — live remix, sections and piano roll on the last version of a song that compiled (`base`).
 *
 * They stay in place while a newer `source` compiles, so an edit closes nothing and leaves the keyboard on the control
 * that made it. An edit starts from `base` and would drop such a newer source, so nothing can be applied until it has
 * compiled. Their own edit that failed (`failed`) is the exception: it may be corrected and applied again.
 */

import { useState } from 'react';
import LiveRemix from './LiveRemix';
import SectionEditor from './SectionEditor';
import StudioRoll from './StudioRoll';

export default function SynthEditors({
  base, source, failed = false, loop = null, controls, playing, disabled, focusLane, focusPart, onFocusLane, onChange,
}) {
  const [written, setWritten] = useState(null);
  const blocked = source !== base.source && !(failed && source === written);
  const write = (next) => { setWritten(next); onChange(next); };
  const original = base.original ?? base.score;
  const shared = { source: base.source, disabled, blocked };
  return (
    <>
      <LiveRemix {...shared} loop={loop} score={base.score} controls={controls} playing={playing} onChange={write} />
      <SectionEditor {...shared} loop={loop} score={base.score} original={original} onChange={write} />
      <StudioRoll {...shared} score={original} performed={base.score} controls={controls} playing={playing} focusLane={focusLane} focusPart={focusPart}
        onChange={(next, name, part) => { onFocusLane?.(name, part); write(next); }} />
    </>
  );
}
