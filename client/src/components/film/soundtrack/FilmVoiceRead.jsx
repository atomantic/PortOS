// Speak one line with a local voice and hand the finished file back as a take.
import { useState } from 'react';
import { FILM_VOICE_RECORDED } from '../../../lib/filmScript.js';
import { readFilmLine } from '../../../services/apiFilm.js';
import { useVoiceStudioStatus } from '../../../hooks/useVoiceStudioStatus.js';
import { Link } from '../../../lib/router/index.js';
import { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';
import VoiceDirection, { validatePerformanceRequest } from '../../voice/studio/VoiceDirection.jsx';
import VoicePicker from '../../voice/VoicePicker';
import SpokenLine, { useSpokenLine } from './SpokenLine.jsx';

const TEXT_MAX = 2000;
const ZONOS_SMALL_NOTE = 'Zonos 3 Small · 40 GB disk · Allow 64 GB memory. Busy machines can take several minutes per line.';

function directedReadiness(engine, studioStatus) {
  if (engine === 'zonos-small') {
    if (studioStatus.error) return { ready: false, message: 'Could not check Zonos 3 Small readiness.', isError: true };
    const zonos = studioStatus.data?.zonos;
    if (studioStatus.loading || !zonos) return { ready: false, message: 'Checking Zonos 3 Small readiness…', isError: false };
    if (!zonos.supported) return { ready: false, message: 'Local Zonos 3 Small requires Apple Silicon.', isError: false };
    if (zonos.busy) {
      return {
        ready: false,
        message: zonos.detail ? `Zonos setup is busy (${zonos.detail}). Wait for setup to finish.` : 'Zonos setup is busy. Wait for setup to finish.',
        isError: false,
      };
    }
    if (!zonos.small) return { ready: false, message: 'Zonos 3 Small is not installed yet.', isError: false };
    return { ready: true, message: 'Zonos 3 Small is ready.', isError: false };
  }
  if (engine === 'auk') {
    if (studioStatus.error) return { ready: false, message: 'Could not check AuK-Flash readiness.', isError: true };
    const auk = studioStatus.data;
    if (studioStatus.loading || !auk) return { ready: false, message: 'Checking AuK-Flash readiness…', isError: false };
    if (auk.supported === false) return { ready: false, message: 'Local AuK-Flash requires Apple Silicon.', isError: false };
    if (auk.busy || auk.state === 'running') {
      return {
        ready: false,
        message: auk.state === 'running' ? 'AuK-Flash setup is running. Wait for it to finish.' : 'AuK-Flash is busy. Wait for the current render.',
        isError: false,
      };
    }
    if (!auk.ready) return { ready: false, message: 'AuK-Flash is not installed yet.', isError: false };
    return { ready: true, message: 'AuK-Flash is ready.', isError: false };
  }
  return { ready: true, message: '', isError: false };
}

export default function FilmVoiceRead({ direct, workId, shot, startLine, voices: choices, busy, run, cancel }) {
  // "Recorded, don't speak" is a choice for the render, not a voice to preselect here.
  const voices = Object.fromEntries(Object.entries(choices).filter(([, voice]) => voice !== FILM_VOICE_RECORDED));
  const spoken = useSpokenLine(shot, (speaker) => setVoice((current) => voices[speaker] ?? current), startLine);
  const { text } = spoken;
  const [voice, setVoice] = useState(voices[spoken.lines[spoken.line]?.speaker] ?? '');
  const [draft, setDraft] = useState({ engine: direct ? 'zonos-small' : '', instructions: '', direction: '', seed: 42 });
  const patch = fields => setDraft(current => ({ ...current, ...fields }));
  const needsStudioStatus = draft.engine === 'zonos-small' || draft.engine === 'auk';
  const studioStatus = useVoiceStudioStatus({ enabled: needsStudioStatus });
  const readiness = needsStudioStatus ? directedReadiness(draft.engine, studioStatus) : { ready: true, message: '', isError: false };
  const directedValidation = draft.engine ? validatePerformanceRequest({ ...draft, text }) : null;
  const request = draft.engine ? directedValidation.request : voice && { text, voice };
  const limit = draft.engine ? 1000 : TEXT_MAX;
  const canSpeak = Boolean(!busy && readiness.ready && request && text.trim() && !isTextOverLimit(text, limit));
  const submitHint = !canSpeak && !busy ? (
    !readiness.ready ? readiness.message
      : !text.trim() ? 'Enter a line to speak.'
        : isTextOverLimit(text, limit) ? 'Shorten the line to fit the character limit.'
          : draft.engine ? directedValidation.blockers[0]
            : !voice ? 'Choose a local voice.'
              : ''
  ) : '';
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
      {needsStudioStatus && (
        <div className="space-y-1 rounded border border-port-border bg-port-bg p-2">
          {draft.engine === 'zonos-small' && <p className="text-port-text-muted">{ZONOS_SMALL_NOTE}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <p role={readiness.isError ? 'alert' : 'status'} className={readiness.ready ? 'text-port-text-muted' : readiness.isError ? 'text-port-error' : 'text-port-warning'}>
              {readiness.message}
            </p>
            {readiness.isError && <button type="button" className="underline" onClick={studioStatus.refetch}>Retry</button>}
            <Link className="underline" to="/voices">{readiness.ready ? 'Manage in Voice Studio' : 'Set up in Voice Studio'}</Link>
          </div>
        </div>
      )}
      {draft.engine ? <fieldset className="min-w-0 space-y-2" disabled={busy}>
        <VoiceDirection draft={draft} patch={patch} />
        {!needsStudioStatus && <Link className="underline" to="/voices">Set up models and references in Voice Studio</Link>}
      </fieldset> : <VoicePicker value={voice} label="Voice" placeholder="Choose a local voice" disabled={busy} onChange={(next) => setVoice(next || '')} />}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="port-studio-btn" disabled={!canSpeak}
          onClick={() => {
            const isDirected = Boolean(draft.engine);
            return run(
              async (done, { signal } = {}) => done(spoken.tie(await readFilmLine(workId, request, isDirected ? { silent: true, signal } : { silent: true }))),
              { cancellable: isDirected },
            );
          }}>{busy ? 'Speaking…' : 'Speak line'}</button>
        {busy && cancel && Boolean(draft.engine) && <button type="button" className="port-studio-btn" onClick={cancel}>Cancel render</button>}
        {submitHint && <p role="status" className="text-port-text-muted">{submitHint}</p>}
        <Link className="underline" to="/settings/voice">Voice settings</Link>
      </div>
    </div>
  );
}
