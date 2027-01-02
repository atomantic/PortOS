// The exact line a voice will speak: start from one of the shot's scripted lines, then edit it freely.
import { useId, useState } from 'react';
import { filmSpokenLines } from '../../../../../server/lib/film/filmScript.js';
import { tieTakeToScriptLine } from '../../../../../server/lib/film/filmVoiceLines.js';
import LimitedTextarea from '../../ui/LimitedTextarea.jsx';

/**
 * `lines` come from the shot's script, starting at `start`. `onSpeaker(name)` fires when another scripted line is chosen.
 * `tie(take)` records on the finished take the script line it speaks, if the text is still one.
 */
export function useSpokenLine(shot, onSpeaker, start = 0) {
  const lines = shot ? filmSpokenLines([shot]) : [];
  const [line, setLine] = useState(start);
  const [text, setText] = useState(lines[start]?.text ?? '');
  const choose = (index) => {
    setLine(index);
    setText(lines[index].text);
    onSpeaker?.(lines[index].speaker);
  };
  return { lines, line, text, setText, choose, tie: (take) => tieTakeToScriptLine(take, shot, text, line) };
}

export default function SpokenLine({ spoken, limit, disabled }) {
  const id = useId();
  const { lines, line, text, setText, choose } = spoken;
  return (
    <>
      {lines.length > 1 && (
        <label className="grid gap-1">Script line
          <select className="min-h-7 rounded border border-port-border bg-port-bg px-1.5 pointer-coarse:min-h-11" value={line} disabled={disabled} onChange={(event) => choose(Number(event.target.value))}>
            {lines.map((item, index) => <option key={`${item.speaker}-${index}`} value={index}>{item.speaker}: {item.text.slice(0, 60)}</option>)}
          </select>
        </label>
      )}
      <label htmlFor={id} className="grid gap-1">Line to speak</label>
      <LimitedTextarea id={id} className="min-h-16 w-full rounded border border-port-border bg-port-bg px-1.5" value={text} limit={limit} disabled={disabled} onChange={(event) => setText(event.target.value)} />
    </>
  );
}
