// The script's spoken lines by shot, each with the second it starts at and a way to speak a rendered one again.

import { useMemo } from 'react';
import useFieldDraft from '../../../hooks/useFieldDraft.js';
import { commitOnEnter } from '../../../lib/a11yKeyboard.js';
import { FILM_MAX_SHOT_SEC, FILM_VOICE_RECORDED, filmSpokenLines } from '../../../lib/filmScript.js';
import { filmShotLabel } from '../filmShotLabel.js';

const nameOf = (what, { speaker, text }) => `${what}: ${speaker}, ${text}`.slice(0, 80);

function LineStart({ line, onStart }) {
  // A line cannot start before the film does. Not the field's `min`: its arrows would count in steps from there.
  const earliest = -Math.min(line.shot.startSec, FILM_MAX_SHOT_SEC);
  const draft = useFieldDraft(line.offsetSec, (text) => onStart(text === '' ? null : Math.min(FILM_MAX_SHOT_SEC, Math.max(earliest, Number(text)))));
  return (
    <label className="flex items-center gap-1 text-port-text-muted">
      Starts
      <input type="number" step="0.1" max={FILM_MAX_SHOT_SEC} aria-label={nameOf('Starts', line)} placeholder="follows" disabled={!onStart}
        className="min-h-7 w-20 rounded border border-port-border bg-port-bg px-1.5 tabular-nums text-port-text pointer-coarse:min-h-11"
        value={draft.value} onChange={draft.onChange} onKeyDown={commitOnEnter}
        // A half-typed number such as "-" reads as an empty box, which would take the start away.
        onBlur={(event) => (event.target.validity?.badInput ? draft.reset() : draft.onBlur())} />
      s
    </label>
  );
}

/**
 * `onLineStart(shotId, index, sec)` saves a line's start, where `index` is its place in its shot and a null `sec` takes the start away.
 * `onSpeakAgain(index)` takes the line's place in the rendered track, which leaves out recorded speakers. It is null until there is one.
 */
export default function VoiceLineList({ shots, voices, onLineStart, onSpeakAgain, speakBlocked }) {
  const groups = useMemo(() => {
    let spoken = 0;
    return shots.map((shot) => ({
      shot, lines: filmSpokenLines([shot]).map((line) => ({ ...line, place: voices[line.speaker] === FILM_VOICE_RECORDED ? null : spoken++ })),
    })).filter(({ lines }) => lines.length);
  }, [shots, voices]);
  return (
    <div className="mt-1 space-y-1.5">
      <p className="text-port-text-muted">
        Starts counts in seconds from the start of the line&apos;s shot. A negative number starts the line before its shot. Leave it empty and the line follows the one before it.
      </p>
      <ul className="space-y-1.5">
        {groups.map(({ shot, lines }) => (
          <li key={shot.number}>
            <p className="text-[10px] text-port-text-muted">Shot {filmShotLabel(shot)}</p>
            <ul className="space-y-1">
              {lines.map((line, index) => (
                <li key={`${index}:${line.speaker}:${line.text}`} className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="min-w-0 break-words">{line.speaker}: {line.text}</span>
                  <span className="flex flex-wrap items-center gap-1.5">
                    <LineStart line={line} onStart={onLineStart && ((sec) => onLineStart(shot.sceneId, index, sec))} />
                    {onSpeakAgain && line.place !== null && (
                      <button type="button" className="port-studio-btn" aria-label={nameOf('Speak again', line)}
                        disabled={speakBlocked} onClick={() => onSpeakAgain(line.place)}>Speak again</button>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </div>
  );
}
