// Speak one line with the operator's own ElevenLabs account, with its credit estimate shown before anything is sent.
import { useCallback, useEffect, useState } from 'react';
import useMounted from '../../../hooks/useMounted.js';
import { formatCount } from '../../../lib/formatters.js';
import { Link } from '../../../lib/router/index.js';
import { readElevenLabsAccount, readFilmLineWithElevenLabs } from '../../../services/apiFilm.js';
import { ELEVENLABS_TEXT_MAX, elevenLabsCredits } from '../../../../../server/lib/film/soundtrack/elevenLabsValidation.js';
import ListLoadError from '../../ui/ListLoadError.jsx';
import { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';
import SpokenLine, { useSpokenLine } from './SpokenLine.jsx';

const field = 'min-h-7 min-w-0 rounded border border-port-border bg-port-bg px-1.5 text-xs pointer-coarse:min-h-11';

function quote(text, model, plan) {
  const credits = text.trim() ? elevenLabsCredits(text, model) : 0;
  const cost = credits === null ? 'Cost unknown: ElevenLabs publishes no rate for this model.' : `About ${formatCount(credits)} ElevenLabs credits for ${formatCount(text.length)} characters.`;
  return `${cost} ${plan ? `${formatCount(plan.remaining)} left on your ${plan.tier} plan.` : 'This key cannot read your remaining credits.'}`;
}

export default function FilmElevenLabsRead({ workId, shot, startLine, busy, run }) {
  const spoken = useSpokenLine(shot, undefined, startLine);
  const { text } = spoken;
  const mounted = useMounted();
  const [account, setAccount] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [voiceId, setVoiceId] = useState('');
  const [modelId, setModelId] = useState('');
  const load = useCallback(async () => {
    setLoading(true);
    const outcome = await readElevenLabsAccount(workId, { silent: true }).then((value) => ({ value }), (failed) => ({ failed }));
    if (!mounted.current) return;
    setLoading(false);
    setError(outcome.failed ?? null);
    if (outcome.value) setAccount(outcome.value);
  }, [workId, mounted]);
  useEffect(() => { void load(); }, [load]);

  if (error) return <ListLoadError what="your ElevenLabs account" error={error} onRetry={load} retrying={loading} />;
  if (!account) return <p role="status">Checking your ElevenLabs account…</p>;
  if (!account.connected) {
    return (
      <div className="space-y-1">
        <p role="status">ElevenLabs is not connected. Add your API key to speak lines with your own account.</p>
        <div className="flex flex-wrap items-center gap-2">
          <Link className="underline" to="/settings/credentials">Add an ElevenLabs key</Link>
          <button type="button" className="port-studio-btn" disabled={loading} onClick={load}>Check again</button>
        </div>
      </div>
    );
  }
  const model = account.models.find((item) => item.id === modelId) ?? account.models[0];
  const limit = Math.min(ELEVENLABS_TEXT_MAX, model?.maxText ?? ELEVENLABS_TEXT_MAX);
  return (
    <div className="space-y-2">
      <p className="text-port-text-muted">Uses your own ElevenLabs account, not Runway credits. Exactly the line below is sent. Its length is known once it is spoken.</p>
      <SpokenLine spoken={spoken} limit={limit} disabled={busy} />
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="grid gap-1">ElevenLabs voice
          <select className={field} value={voiceId} disabled={busy} onChange={(event) => setVoiceId(event.target.value)}>
            <option value="">{account.voices.length ? 'Choose a voice' : 'No voices in this account'}</option>
            {account.voices.map((voice) => <option key={voice.id} value={voice.id}>{voice.label}{voice.category ? ` (${voice.category})` : ''}</option>)}
          </select>
        </label>
        <label className="grid gap-1">ElevenLabs model
          <select className={field} value={model?.id ?? ''} disabled={busy} onChange={(event) => setModelId(event.target.value)}>
            {!model && <option value="">No speech model available</option>}
            {account.models.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </label>
      </div>
      {model && <p role="status">{quote(text, model, account.credits)}</p>}
      <button type="button" className="port-studio-btn" disabled={busy || !voiceId || !model || !text.trim() || isTextOverLimit(text, limit)}
        onClick={() => run(async (done) => done(spoken.tie(await readFilmLineWithElevenLabs(workId, { text, voiceId, modelId: model.id }, { silent: true }))))}>{busy ? 'Speaking…' : 'Speak with ElevenLabs credits'}</button>
    </div>
  );
}
