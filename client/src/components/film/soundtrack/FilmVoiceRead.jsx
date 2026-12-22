// Speak one line with a local voice and hand the finished file back as a take.
import { useId, useState } from 'react';
import { readFilmLine } from '../../../services/apiFilm.js';
import { filmSpokenLines } from '../../../../../server/lib/film/filmScript.js';
import { Link } from '../../../lib/router/index.js';
import LimitedTextarea, { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';
import VoicePicker from '../../voice/VoicePicker';

const TEXT_MAX = 2000;

export default function FilmVoiceRead({ workId, shot, voices, busy, run }) {
  const id = useId();
  const lines = shot ? filmSpokenLines([shot]) : [];
  const [line, setLine] = useState(0);
  const [text, setText] = useState(lines[0]?.text ?? '');
  const [voice, setVoice] = useState(voices[lines[0]?.speaker] ?? '');
  const choose = (index) => {
    setLine(index);
    setText(lines[index].text);
    setVoice((current) => voices[lines[index].speaker] ?? current);
  };
  return (
    <div className="space-y-2">
      <p className="text-port-text-muted">Runs on this machine at no cost. Only the line below is spoken. Its length is known once it is rendered.</p>
      {lines.length > 1 && (
        <label className="grid gap-1">Script line
          <select className="min-h-7 rounded border border-port-border bg-port-bg px-1.5 pointer-coarse:min-h-11" value={line} disabled={busy} onChange={(event) => choose(Number(event.target.value))}>
            {lines.map((item, index) => <option key={`${item.speaker}-${index}`} value={index}>{item.speaker}: {item.text.slice(0, 60)}</option>)}
          </select>
        </label>
      )}
      <label htmlFor={id} className="grid gap-1">Line to speak</label>
      <LimitedTextarea id={id} className="min-h-16 w-full rounded border border-port-border bg-port-bg px-1.5" value={text} limit={TEXT_MAX} disabled={busy} onChange={(event) => setText(event.target.value)} />
      <VoicePicker value={voice} label="Voice" placeholder="Choose a local voice" disabled={busy} onChange={(next) => setVoice(next || '')} />
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="port-studio-btn" disabled={busy || !voice || !text.trim() || isTextOverLimit(text, TEXT_MAX)}
          onClick={() => run(async (done) => done(await readFilmLine(workId, { text, voice }, { silent: true })))}>{busy ? 'Speaking…' : 'Speak line'}</button>
        <Link className="underline" to="/settings/voice">Voice settings</Link>
      </div>
    </div>
  );
}
