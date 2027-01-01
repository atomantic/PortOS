// Speak one line with a local voice and hand the finished file back as a take.
import { useState } from 'react';
import { readFilmLine } from '../../../services/apiFilm.js';
import { Link } from '../../../lib/router/index.js';
import { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';
import VoiceDirection, { performanceRequest } from '../../voice/studio/VoiceDirection.jsx';
import VoicePicker from '../../voice/VoicePicker';
import SpokenLine, { useSpokenLine } from './SpokenLine.jsx';

const TEXT_MAX = 2000;

export default function FilmVoiceRead({ direct, workId, shot, voices, busy, run }) {
  const spoken = useSpokenLine(shot, (speaker) => setVoice((current) => voices[speaker] ?? current));
  const { text } = spoken;
  const [voice, setVoice] = useState(voices[spoken.lines[0]?.speaker] ?? '');
  const [draft, setDraft] = useState({ engine: direct ? 'zonos-small' : '', instructions: '', direction: '', seed: 42 });
  const patch = fields => setDraft(current => ({ ...current, ...fields }));
  const request = draft.engine ? performanceRequest({ ...draft, text }) : voice && { text, voice };
  const limit = draft.engine ? 1000 : TEXT_MAX;
  return (
    <div className="space-y-2">
      <p className="text-port-text-muted">Runs on this machine at no cost. Only the line below is spoken. Its length is known once it is rendered.</p>
      <SpokenLine spoken={spoken} limit={limit} disabled={busy} />
      <label className="grid gap-1">Performance
        <select className="port-studio-btn min-w-0" disabled={busy} value={draft.engine}
          onChange={e => patch({ engine: e.target.value, rightsConfirmed: false })}>
          <option value="">Catalog voice</option>
          <option value="zonos-small">Direct voice · Zonos 3 Small</option>
          <option value="auk">Direct voice · AuK-Flash</option>
          <option value="qwen-design">Direct voice · Qwen3 Voice Design</option>
        </select>
      </label>
      {draft.engine ? <fieldset className="min-w-0" disabled={busy}>
        <VoiceDirection draft={draft} patch={patch} />
        <Link className="underline" to="/voices">Set up models and references in Voice Studio</Link>
      </fieldset> : <VoicePicker value={voice} label="Voice" placeholder="Choose a local voice" disabled={busy} onChange={(next) => setVoice(next || '')} />}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="port-studio-btn" disabled={busy || !request || !text.trim() || isTextOverLimit(text, limit)}
          onClick={() => run(async (done) => done(await readFilmLine(workId, request, { silent: true })))}>{busy ? 'Speaking…' : 'Speak line'}</button>
        <Link className="underline" to="/settings/voice">Voice settings</Link>
      </div>
    </div>
  );
}
