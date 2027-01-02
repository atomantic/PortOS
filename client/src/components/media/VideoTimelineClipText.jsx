// The text over the selected Video Timeline clip: its words, when it shows and its simple style. Designed titles are made in Film.

import { useState } from 'react';
import { commitOnEnterToGroup, focusGroup } from '../../lib/a11yKeyboard';
import { normalizeShotText, SHOT_TEXT_DEFAULTS, SHOT_TEXT_LIMITS, shotTextWindow } from '../../../../server/lib/film/shotText.js';
import SimpleTextStyle from '../film/text/SimpleTextStyle.jsx';
import { Trash2 } from '../icons';
import DraftNumber from '../ui/DraftNumber.jsx';
import FormField from '../ui/FormField.jsx';

const INPUT = 'w-full rounded border border-port-border bg-port-bg px-2 py-1 text-sm pointer-coarse:min-h-11';
const SWITCH = 'flex items-center gap-2 text-xs pointer-coarse:min-h-11';
const { textMax, windowMin } = SHOT_TEXT_LIMITS;

/**
 * `effect` is the saved text or null. `onPreview(text)` shows a change as it is typed or picked, and `onPreview(null)` ends
 * that. `onSave(text)` gets the whole text when a field is left, null to remove it. `inFilm` is true when the cut has a film.
 */
export default function VideoTimelineClipText({ effect, lengthSec, inFilm, onPreview, onSave }) {
  // The fields changed since the last save.
  const [typed, setTyped] = useState(null);
  const base = effect ?? { ...SHOT_TEXT_DEFAULTS, position: 'center' };
  const change = (patch) => {
    const next = { ...typed, ...patch };
    setTyped(next);
    onPreview(normalizeShotText({ ...base, ...next }));
  };
  const commit = (patch) => {
    const next = { ...typed, ...patch };
    setTyped(null);
    onPreview(null);
    // Without a first line there is no text to save. The field goes back to the saved words.
    const text = Object.keys(next).length > 0 && normalizeShotText({ ...base, ...next });
    if (text) onSave(text);
  };
  const leave = () => commit({});
  const time = (label, props) => (
    <DraftNumber onBlur={leave} {...props}>
      {(field) => <FormField label={label}><input type="number" step={0.1} disabled={!effect} placeholder="The cut" className={INPUT} onKeyDown={commitOnEnterToGroup} {...field} /></FormField>}
    </DraftNumber>
  );
  const designed = effect?.design && !effect.design.off;
  return (
    <div role="group" aria-label="Clip text" className="space-y-2">
      <FormField label="Text">
        <input className={INPUT} value={typed?.text ?? effect?.text ?? ''} maxLength={textMax} placeholder="Type to add text"
          onChange={(event) => change({ text: event.target.value })} onBlur={leave} onKeyDown={commitOnEnterToGroup} />
      </FormField>
      {(effect || typed?.text?.trim()) && (
        <>
          <FormField label="Second line (optional)">
            <input className={INPUT} value={typed?.subtitle ?? effect?.subtitle ?? ''} disabled={!effect} maxLength={textMax}
              onChange={(event) => change({ subtitle: event.target.value })} onBlur={leave} onKeyDown={commitOnEnterToGroup} />
          </FormField>
          <div className="grid grid-cols-2 gap-2">
            {time('Starts at (s)', { value: effect?.startSec ?? 0, min: 0, max: Math.max(0, lengthSec - windowMin), onCommit: (startSec) => change({ startSec }) })}
            {time('Ends at (s)', {
              blankable: true, value: effect?.endSec ?? null, min: (effect?.startSec ?? 0) + windowMin, max: lengthSec,
              onCommit: (endSec) => change({ endSec: endSec >= lengthSec ? undefined : endSec }),
            })}
          </div>
        </>
      )}
      {effect && !effect.hidden && !shotTextWindow(effect, 0, lengthSec) && (
        <p role="status" className="text-xs text-port-warning">
          The text starts at {effect.startSec} s, after this {Math.round(lengthSec * 100) / 100} s clip ends, so it does not show. Set an earlier start.
        </p>
      )}
      {effect?.design && (
        <label className={SWITCH}>
          <input type="checkbox" checked={designed} onChange={(event) => commit({ design: { ...effect.design, off: !event.target.checked } })} className="shrink-0 accent-port-accent" />
          <span>Draw with the title design{inFilm && <span className="text-port-text-muted"> change the design in Film</span>}</span>
        </label>
      )}
      {effect && !designed && <SimpleTextStyle value={{ ...base, ...typed }} onChange={change} onCommit={commit} />}
      {effect && (
        <>
          <label className={SWITCH}>
            <input type="checkbox" checked={!effect.hidden} onChange={(event) => commit({ hidden: !event.target.checked })} className="shrink-0 accent-port-accent" />
            Show text
          </label>
          <button type="button" className="port-studio-btn" onClick={(event) => { focusGroup(event.currentTarget.closest('[role="group"]')); onSave(null); }}>
            <Trash2 size={13} aria-hidden="true" />Remove text
          </button>
        </>
      )}
    </div>
  );
}
