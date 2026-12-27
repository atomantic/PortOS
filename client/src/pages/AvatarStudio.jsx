import { useEffect, useRef, useState } from 'react';
import { Link } from '../lib/router/index.js';
import UnsavedChangesConfirm from '../components/ui/UnsavedChangesConfirm.jsx';
import ListLoadError from '../components/ui/ListLoadError.jsx';
import LimitedTextarea, { isTextOverLimit } from '../components/ui/LimitedTextarea.jsx';
import GalleryImagePicker from '../components/imageGen/GalleryImagePicker.jsx';
import VivixCatalogStatus from '../components/videoGen/VivixCatalogStatus.jsx';
import useUnsavedChangesGuard from '../hooks/useUnsavedChangesGuard.js';
import { useVivixCatalog } from '../hooks/useVivixCatalog.js';
import { useVivixLiveSession } from '../hooks/useVivixLiveSession.js';
import { chatEvents, liveCredits, scriptAudioMime, scriptEvent } from '../lib/vivixLiveControl.js';
import { formatCount } from '../lib/formatters';
import { listVivixLiveVoices, saveVivixLiveRecording, uploadVivixLiveAudio } from '../services/apiVivixLive.js';

const QUIET = { silent: true };
const field = 'w-full rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm';
const LENGTHS = [60, 120, 300, 600, 1200];
// Mirrors the server's persona limit (lib/video/vivixLiveValidation.js).
const PERSONA_LIMIT = 4000;
const LIVE_STATES = new Set(['connecting', 'live']);
const minutes = (seconds) => (seconds < 60 ? `${seconds} s` : `${seconds / 60} min`);

/**
 * Avatar Studio: start a Vivix Streaming Avatar session from a gallery portrait, direct it with
 * spoken lines, uploaded audio, motion prompts or chat, and record takes into Media History.
 */
export default function AvatarStudio() {
  const viewRef = useRef(null);
  const live = useVivixLiveSession(viewRef);
  const { catalog } = useVivixCatalog();
  const [portrait, setPortrait] = useState(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [persona, setPersona] = useState('');
  const [voices, setVoices] = useState(null);
  const [voicesError, setVoicesError] = useState(null);
  const [voicesRetrying, setVoicesRetrying] = useState(false);
  const [voicesRetryCount, setVoicesRetryCount] = useState(0);
  const [voiceId, setVoiceId] = useState('');
  const voicesRequestIdRef = useRef(0);
  const [aspectRatio, setAspectRatio] = useState('16:9');
  const [resolution, setResolution] = useState('720p');
  const [maxDurationSeconds, setMaxDuration] = useState(300);
  const [line, setLine] = useState('');
  const [motionPrompt, setMotionPrompt] = useState('');
  const [audioFile, setAudioFile] = useState(null);
  const [chat, setChat] = useState('');
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(null);
  const [notice, setNotice] = useState(null);

  const catalogLoaded = catalog != null;
  const missingKey = catalog?.keyConfigured === false;
  const credentialId = catalog?.credentialId ?? null;
  const lastCredentialIdRef = useRef(credentialId);

  useEffect(() => {
    if (!catalogLoaded || missingKey) {
      voicesRequestIdRef.current += 1;
      lastCredentialIdRef.current = credentialId;
      setVoices(null);
      setVoiceId('');
      setVoicesError(null);
      setVoicesRetrying(false);
      return undefined;
    }
    if (lastCredentialIdRef.current !== credentialId) {
      lastCredentialIdRef.current = credentialId;
      setVoices(null);
      setVoiceId('');
      setVoicesError(null);
    }
    let current = true;
    const requestId = ++voicesRequestIdRef.current;
    listVivixLiveVoices(QUIET)
      .then(({ voices: list }) => {
        if (!current || requestId !== voicesRequestIdRef.current) return;
        setVoices(list);
        setVoicesError(null);
        setVoicesRetrying(false);
        setVoiceId((id) => (list.some((voice) => voice.id === id) ? id : list[0]?.id || ''));
      })
      .catch((err) => {
        if (!current || requestId !== voicesRequestIdRef.current) return;
        setVoicesError(err instanceof Error ? err : new Error(err?.message || 'Could not load voices.'));
        setVoicesRetrying(false);
      });
    return () => { current = false; };
  }, [catalogLoaded, missingKey, credentialId, voicesRetryCount]);

  const retryVoices = () => {
    if (voicesRetrying) return;
    setVoicesError(null);
    setVoicesRetrying(true);
    setVoicesRetryCount((count) => count + 1);
  };

  // A take exists only in this tab until it is saved.
  const guard = useUnsavedChangesGuard(live.recording || !!live.take);
  const busy = uploading || saving;
  const balance = catalog?.balances?.find((row) => row.scope === 'A')?.available;
  const enabled = !catalog || catalog.bundled || !Array.isArray(catalog.available) || catalog.available.includes('vivix-a1-stream');
  const isLive = LIVE_STATES.has(live.status);
  const starting = live.status === 'preparing' || live.status === 'starting';
  const canStart = !live.take && !!portrait && persona.trim() && !isTextOverLimit(persona, PERSONA_LIMIT) && voiceId && !starting && !isLive;

  const start = () => {
    setSaved(null);
    setNotice(null);
    live.start({ imageFile: portrait.filename, persona: persona.trim(), voiceId, aspectRatio, resolution, maxDurationSeconds });
  };

  const sendScript = async (event) => {
    event.preventDefault();
    setNotice(null);
    let audio = null;
    if (audioFile) {
      const mimeType = scriptAudioMime(audioFile);
      if (!mimeType) { setNotice('Scripted audio must be WAV or MP3.'); return; }
      setUploading(true);
      const uploaded = await uploadVivixLiveAudio(audioFile, QUIET).catch((err) => { setNotice(err.message); return null; });
      setUploading(false);
      if (!uploaded) return;
      audio = { audioUrl: uploaded.url, mimeType };
    }
    const scripted = scriptEvent({ text: line, motionPrompt, ...audio });
    if (!scripted || !live.send(scripted)) { setNotice(scripted ? 'The avatar is not connected.' : 'Write a line, attach audio or describe a motion.'); return; }
    const said = audioFile ? `[audio: ${audioFile.name}]` : line.trim();
    const entry = [said, motionPrompt.trim() && `(motion: ${motionPrompt.trim()})`].filter(Boolean).join(' ');
    live.addTranscript({ role: 'director', text: entry });
    setLine('');
    setAudioFile(null);
  };

  const sendChat = (event) => {
    event.preventDefault();
    const events = chatEvents(chat, `msg_${Date.now()}`);
    if (!events.length) return;
    if (!live.send(...events)) { setNotice('The avatar is not connected.'); return; }
    live.addTranscript({ role: 'you', text: chat.trim() });
    setChat('');
  };

  // Saves with the details captured when the take started, not whatever the form shows now.
  const saveTake = async ({ blob, meta }) => {
    setSaving(true);
    setNotice(null);
    const record = await saveVivixLiveRecording(blob, {
      sessionId: meta.sessionId, persona: meta.persona, script: meta.lines.join('\n'),
      aspectRatio: meta.aspectRatio, sourceImageFile: meta.sourceImageFile,
    }, QUIET).catch((err) => { setNotice(`Could not save the take: ${err.message}`); return null; });
    setSaving(false);
    // A failed save keeps the take so it can be retried.
    if (!record) return;
    setSaved(record);
    live.discardTake();
  };

  const toggleRecording = async () => {
    if (!live.recording) {
      setSaved(null);
      live.startRecording({ persona: persona.trim(), aspectRatio, sourceImageFile: portrait?.filename });
      return;
    }
    const finished = await live.stopRecording();
    if (!finished) { setNotice('The take was empty.'); return; }
    await saveTake(finished);
  };

  // With no take left the guard lets the held navigation go, and leaving ends the session.
  const discardAndLeave = async () => {
    await live.stopRecording();
    live.discardTake();
  };

  return (
    <div className="mx-auto max-w-3xl space-y-4 p-3 sm:p-4">
      <h2 className="text-lg font-semibold text-port-text">Avatar Studio</h2>
      <UnsavedChangesConfirm
        guard={guard}
        when={!saving}
        question={live.recording ? 'Leave and discard the take you are recording?' : 'Leave and discard your unsaved take?'}
        label="Discard the unsaved avatar take"
        confirmText="Discard take"
        cancelText="Stay"
        onDiscard={discardAndLeave}
      />
      <p className="text-sm text-port-text-muted">
        A Vivix Streaming Avatar session costs {formatCount(2.5, { maximumFractionDigits: 1 })} A credits a second while it is open
        {balance != null ? `; this key has ${formatCount(balance, { maximumFractionDigits: 1 })} A credits` : ''}.
      </p>
      {!enabled && (
        <p role="status" className="text-sm text-port-warning">
          This Vivix key is not enabled for Streaming Avatar yet. Refresh after Vivix grants beta access.
        </p>
      )}
      <VivixCatalogStatus />

      {!isLive && (
        <section className="space-y-3 rounded-lg border border-port-border bg-port-card p-4">
          <div className="flex flex-wrap items-center gap-2">
            {portrait?.thumbnailUrl && <img src={portrait.thumbnailUrl} alt="" className="h-14 w-14 rounded object-cover" />}
            <span className="min-w-0 flex-1 truncate text-sm">{portrait ? portrait.filename : 'Pick a front-facing portrait'}</span>
            <button type="button" className="port-btn port-btn-secondary" onClick={() => setPickerOpen(true)}>{portrait ? 'Change portrait' : 'Choose portrait'}</button>
          </div>
          <label htmlFor="vivix-live-persona" className="block space-y-1 text-sm">Persona
            <LimitedTextarea id="vivix-live-persona" rows={3} limit={PERSONA_LIMIT} className={field} value={persona} onChange={(e) => setPersona(e.target.value)}
              placeholder="Who the avatar is and how they talk when chatting" />
          </label>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <label htmlFor="vivix-live-voice" className="col-span-2 space-y-1 text-sm">Voice
              <select id="vivix-live-voice" className={field} value={voiceId} onChange={(e) => setVoiceId(e.target.value)} disabled={!voices?.length}>
                {!voices && <option value="">{missingKey ? 'Add a Vivix API key first' : voicesError ? 'Voices unavailable' : 'Loading voices…'}</option>}
                {voices?.map((voice) => <option key={voice.id} value={voice.id}>{voice.language ? `${voice.name} · ${voice.language}` : voice.name}</option>)}
              </select>
            </label>
            <label htmlFor="vivix-live-aspect" className="space-y-1 text-sm">Frame
              <select id="vivix-live-aspect" className={field} value={aspectRatio} onChange={(e) => setAspectRatio(e.target.value)}>
                <option value="16:9">16:9</option>
                <option value="9:16">9:16</option>
              </select>
            </label>
            <label htmlFor="vivix-live-resolution" className="space-y-1 text-sm">Resolution
              <select id="vivix-live-resolution" className={field} value={resolution} onChange={(e) => setResolution(e.target.value)}>
                <option value="720p">720p</option>
                <option value="480p">480p</option>
              </select>
            </label>
            <label htmlFor="vivix-live-length" className="col-span-2 space-y-1 text-sm">Ends after
              <select id="vivix-live-length" className={field} value={maxDurationSeconds} onChange={(e) => setMaxDuration(Number(e.target.value))}>
                {LENGTHS.map((seconds) => <option key={seconds} value={seconds}>{`${minutes(seconds)} · up to ${formatCount(liveCredits(seconds))} A credits`}</option>)}
              </select>
            </label>
          </div>
          {voicesError && (
            <ListLoadError
              what="voices"
              error={voicesError}
              onRetry={retryVoices}
              retrying={voicesRetrying}
            />
          )}
          <button type="button" className="port-btn port-btn-primary" disabled={!canStart} onClick={start}>
            {live.status === 'preparing' ? 'Setting up the player…' : live.status === 'starting' ? 'Starting session…' : 'Start live session'}
          </button>
        </section>
      )}

      <section className={`space-y-3 ${isLive || starting ? '' : 'hidden'}`}>
        <div
          ref={viewRef}
          role="presentation"
          onClick={live.resumeAudio}
          className={`mx-auto w-full overflow-hidden rounded-lg bg-black ${aspectRatio === '9:16' ? 'aspect-[9/16] max-w-sm' : 'aspect-video'}`}
        />
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-port-text-muted">{live.status === 'live' ? (live.speaking ? 'Performing' : 'Live') : 'Connecting…'}</span>
          <button type="button" className={`port-btn ${live.recording ? 'port-btn-danger' : 'port-btn-primary'}`} disabled={live.status !== 'live' || busy || (!live.recording && !!live.take)} onClick={toggleRecording}>
            {live.recording ? 'Stop and save take' : 'Record take'}
          </button>
          <button type="button" className="port-btn port-btn-secondary" onClick={live.stop}>End session</button>
        </div>
      </section>

      {live.error && <p role="alert" className="text-sm text-port-error">{live.error}</p>}
      {notice && <p role="status" className="text-sm text-port-warning">{notice}</p>}
      {live.take && !live.recording && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>Save or discard this take before recording another.</span>
          <button type="button" className="port-btn port-btn-primary" disabled={busy} onClick={() => saveTake(live.take)}>{busy ? 'Saving…' : 'Save take'}</button>
          <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={live.discardTake}>Discard</button>
        </div>
      )}
      {saved && <p role="status" className="text-sm">Take saved to <Link className="underline" to="/media/history">Media History</Link>.</p>}

      {isLive && (
        <>
          <form onSubmit={sendScript} className="space-y-2 rounded-lg border border-port-border bg-port-card p-4">
            <label htmlFor="vivix-live-line" className="block space-y-1 text-sm">Line to say exactly
              <textarea id="vivix-live-line" rows={2} className={field} value={line} disabled={!!audioFile} onChange={(e) => setLine(e.target.value)} />
            </label>
            <label htmlFor="vivix-live-audio" className="block space-y-1 text-sm">Or perform audio (WAV or MP3)
              <input id="vivix-live-audio" type="file" accept="audio/wav,audio/mpeg,.wav,.mp3" className={field} onChange={(e) => setAudioFile(e.target.files?.[0] ?? null)} />
            </label>
            <label htmlFor="vivix-live-motion" className="block space-y-1 text-sm">Motion (optional, English)
              <input id="vivix-live-motion" className={field} value={motionPrompt} onChange={(e) => setMotionPrompt(e.target.value)}
                placeholder="Medium shot. Starts still, turns to camera and smiles." />
            </label>
            <button type="submit" className="port-btn port-btn-primary" disabled={busy}>Perform</button>
          </form>
          <form onSubmit={sendChat} className="flex gap-2">
            <label htmlFor="vivix-live-chat" className="sr-only">Chat with the avatar</label>
            <input id="vivix-live-chat" className={field} value={chat} onChange={(e) => setChat(e.target.value)} placeholder="Chat with the avatar" />
            <button type="submit" className="port-btn port-btn-secondary">Send</button>
          </form>
        </>
      )}

      {live.transcript.length > 0 && (
        <ol className="space-y-1 text-sm" aria-label="Session transcript">
          {live.transcript.map((entry, index) => (
            <li key={index}><span className="text-port-text-muted">{entry.role === 'avatar' ? 'Avatar' : entry.role === 'you' ? 'You' : 'Director'}:</span> {entry.text}</li>
          ))}
        </ol>
      )}

      <GalleryImagePicker open={pickerOpen} onClose={() => setPickerOpen(false)} onSelect={(item) => { setPortrait({ filename: item.filename, thumbnailUrl: item.thumbnailUrl }); setPickerOpen(false); }} />
    </div>
  );
}
