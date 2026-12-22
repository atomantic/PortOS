// Speak one line with a local voice and hand the finished file back as a take.
import { useState } from 'react';
import { readFilmLine } from '../../../services/apiFilm.js';
import { Link } from '../../../lib/router/index.js';
import { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';
import VoicePicker from '../../voice/VoicePicker';
import SpokenLine, { useSpokenLine } from './SpokenLine.jsx';

const TEXT_MAX = 2000;

export default function FilmVoiceRead({ workId, shot, voices, busy, run }) {
  const spoken = useSpokenLine(shot, (speaker) => setVoice((current) => voices[speaker] ?? current));
  const { text } = spoken;
  const [voice, setVoice] = useState(voices[spoken.lines[0]?.speaker] ?? '');
  return (
    <div className="space-y-2">
      <p className="text-port-text-muted">Runs on this machine at no cost. Only the line below is spoken. Its length is known once it is rendered.</p>
      <SpokenLine spoken={spoken} limit={TEXT_MAX} disabled={busy} />
      <VoicePicker value={voice} label="Voice" placeholder="Choose a local voice" disabled={busy} onChange={(next) => setVoice(next || '')} />
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="port-studio-btn" disabled={busy || !voice || !text.trim() || isTextOverLimit(text, TEXT_MAX)}
          onClick={() => run(async (done) => done(await readFilmLine(workId, { text, voice }, { silent: true })))}>{busy ? 'Speaking…' : 'Speak line'}</button>
        <Link className="underline" to="/settings/voice">Voice settings</Link>
      </div>
    </div>
  );
}
