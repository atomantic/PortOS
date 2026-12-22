// The exact line a voice will speak: start from one of the shot's scripted lines, then edit it freely.
import { useId, useState } from 'react';
import { filmSpokenLines } from '../../../../../server/lib/film/filmScript.js';
import LimitedTextarea from '../../ui/LimitedTextarea.jsx';

/** `lines` come from the shot's script. `onSpeaker(name)` fires when another scripted line is chosen. */
export function useSpokenLine(shot, onSpeaker) {
  const lines = shot ? filmSpokenLines([shot]) : [];
  const [line, setLine] = useState(0);
  const [text, setText] = useState(lines[0]?.text ?? '');
  const choose = (index) => {
    setLine(index);
    setText(lines[index].text);
    onSpeaker?.(lines[index].speaker);
  };
  return { lines, line, text, setText, choose };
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
