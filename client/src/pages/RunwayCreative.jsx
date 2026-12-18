import LimitedTextarea, { isTextOverLimit } from '../components/ui/LimitedTextarea.jsx';
import { useEffect, useRef, useState } from 'react';
import { Link } from '../lib/router/index.js';
import { safeReadJsonSession, safeWriteJsonSession } from '../lib/safeStorage.js';
import {
  runwayCreativeStatus, runwayCreativeConnect, runwayCreativeCallback, runwayCreativeDisconnect,
  runwayCreativeModels, runwayCreativeGenerate, runwayCreativeTask, runwayCreativeImport,
} from '../services/apiRunwayCreative.js';

const PROMPT_LIMIT = 1000;

const OPTIONS = { silent: true };
const TASK_KEY = 'portos-runway-creative-task';
const button = 'rounded border border-port-border px-3 py-2 text-sm disabled:opacity-50';
const field = 'w-full rounded border border-port-border bg-port-bg px-3 py-2';

export default function RunwayCreative() {
  const [connected, setConnected] = useState(null);
  const [models, setModels] = useState(null);
  const [catalogStatus, setCatalogStatus] = useState(null);
  const [kind, setKind] = useState('video');
  const [model, setModel] = useState('');
  const [prompt, setPrompt] = useState('');
  const [referenceTaskId, setReferenceTaskId] = useState('');
  const [referenceFile, setReferenceFile] = useState(null);
  const [task, setTask] = useState(() => safeReadJsonSession(TASK_KEY));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const pending = useRef(false);
  const initial = useRef(null);

  const applyTask = (value) => {
    setTask(value);
    safeWriteJsonSession(TASK_KEY, value);
  };

  useEffect(() => {
    let current = true;
    if (!initial.current) {
      const currentUrl = new URL(window.location.href);
      const code = currentUrl.searchParams.get('code');
      const state = currentUrl.searchParams.get('state');
      const refused = currentUrl.searchParams.has('error');
      if (code || state || refused) window.history.replaceState(window.history.state, '', currentUrl.pathname);
      initial.current = Promise.resolve().then(() => {
        if (refused) throw new Error('Runway sign-in was not completed. Choose Connect to try again.');
        return code && state ? runwayCreativeCallback({ code, state, origin: currentUrl.origin }, OPTIONS) : runwayCreativeStatus(OPTIONS);
      });
    }
    initial.current.then(
      (status) => { if (current) setConnected(status.connected); },
      (err) => { if (current) { setConnected(false); setError(err.message); } },
    );
    return () => { current = false; };
  }, []);

  async function act(action) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try { await action(); }
    catch (err) {
      if (err.code === 'RUNWAY_CREATIVE_RECONNECT') { setConnected(false); setModels(null); }
      setError(err.message);
    }
    finally { pending.current = false; setBusy(false); }
  }

  const choices = models?.[kind] ?? [];
  const selected = choices.some(({ id }) => id === model) ? model : choices[0]?.id ?? '';
  const choice = choices.find(item => item.id === selected);
  const promptLimit = choice?.promptLimit ?? PROMPT_LIMIT;
  const reference = choice?.videoReference;
  const videoFile = reference?.localUpload ? referenceFile : null;
  const referenceId = reference && !reference.taskUnavailable && !videoFile ? referenceTaskId.trim() : '';
  const soundtrack = !!(referenceId || videoFile);
  const invalidFile = videoFile && (!/\.mp4$/i.test(videoFile.name) || videoFile.size === 0 || videoFile.size > 128 * 1024 * 1024);
  const canGenerate = !!connected && !!selected && !!prompt.trim() && task?.status !== 'running'
    && !invalidFile && !isTextOverLimit(prompt, promptLimit) && (!referenceId || /^[A-Za-z0-9_-]{8,120}$/.test(referenceId));
  const connect = () => act(async () => {
    const { authorizationUrl } = await runwayCreativeConnect({ origin: window.location.origin }, OPTIONS);
    const url = new URL(authorizationUrl);
    if (url.origin !== 'https://mcp.runwayml.com' || url.pathname !== '/authorize') throw new Error('Runway returned an unexpected sign-in address.');
    window.location.assign(url.href);
  });
  const refreshModels = () => act(async () => {
    setModels(null);
    setCatalogStatus(null);
    const result = await runwayCreativeModels(OPTIONS);
    setCatalogStatus(result.catalog?.status ?? 'unavailable');
    if (result.catalog?.status === 'ready') setModels(result.models);
  });
  const generate = (event) => {
    event.preventDefault();
    if (!canGenerate) return;
    void act(async () => {
      const input = { kind, model: selected, prompt: prompt.trim(), ...(referenceId ? { referenceTaskId: referenceId } : {}) };
      let body = input;
      if (videoFile) {
        body = new FormData();
        for (const [key, value] of Object.entries(input)) body.set(key, value);
        body.set('video', videoFile);
      }
      const result = await runwayCreativeGenerate(body, OPTIONS);
      applyTask({ ...input, ...(videoFile ? { uploadedReference: true } : {}), id: result.id, kind: result.kind, status: 'running' });
    });
  };

  return (
    <section className="mx-auto flex max-w-3xl flex-col gap-4">
      <div>
        <h2 className="text-xl font-semibold">Runway Creative</h2>
        <p className="text-sm text-port-muted">Generate images, video, or audio with your Runway workspace credits. This never uses the separate Runway Dev balance. Every generation here uses Credits Mode.</p>
      </div>
      {error && <p role="alert" className="text-sm text-port-error">{error}</p>}
      {connected === null && <p role="status">Checking Runway connection…</p>}
      {connected === false && <div><button type="button" disabled={busy} className={button} onClick={connect}>Connect Runway Creative</button></div>}
      {connected === true && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" disabled={busy} className={button} onClick={refreshModels}>{catalogStatus ? 'Refresh models' : 'Check connection and load models'}</button>
            <button type="button" disabled={busy} className={button} onClick={() => act(async () => { await runwayCreativeDisconnect(OPTIONS); setConnected(false); setModels(null); setCatalogStatus(null); })}>Disconnect</button>
          </div>
          {catalogStatus === 'stale' && <p role="status">Runway returned an out-of-date model catalog. Refresh models to check current access.</p>}
          {catalogStatus === 'unavailable' && <p role="status">Runway could not verify which models this workspace can use. Refresh models to try again.</p>}
          {models && (
            <form onSubmit={generate} className="flex flex-col gap-3">
              <label className="space-y-1" htmlFor="runway-creative-kind">Output
                <select id="runway-creative-kind" className={field} value={kind} onChange={(event) => { setKind(event.target.value); setModel(''); }}>
                  <option value="video">Video (5 seconds, 16:9)</option>
                  <option value="image">Image</option>
                  <option value="audio">Audio (voice or soundtrack)</option>
                </select>
              </label>
              <label className="space-y-1" htmlFor="runway-creative-model">Model
                <select id="runway-creative-model" className={field} value={selected} onChange={(event) => setModel(event.target.value)}>
                  {!choices.length && <option value="">No compatible models returned</option>}
                  {choices.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
                </select>
              </label>
              {kind === 'audio' && !choices.length && <p role="status">This Runway workspace did not advertise a compatible Seed Audio model.</p>}
              {reference && (
                <fieldset className="space-y-2">
                  <legend>Video reference (optional)</legend>
                  {reference.localUpload && <label className="block space-y-1" htmlFor="runway-creative-video">Upload an MP4 to Runway
                    <input type="file" id="runway-creative-video" accept="video/mp4,.mp4" className={field} onChange={event => setReferenceFile(event.target.files?.[0] ?? null)} />
                  </label>}
                  {!reference.taskUnavailable && <label className="block space-y-1" htmlFor="runway-creative-reference">Runway video task ID {reference.localUpload ? '(instead of an upload)' : ''}
                    <input id="runway-creative-reference" disabled={!!videoFile} className={field} value={referenceTaskId} onChange={event => setReferenceTaskId(event.target.value)} />
                  </label>}
                  <p className="text-sm text-port-muted">Use a video between {reference.min} and {reference.max} seconds. Split longer cuts into scenes. {reference.localUpload && 'MP4 uploads are limited to 128 MiB. '}Leave blank for a voice take.</p>
                  {invalidFile && <p role="alert" className="text-sm text-port-error">Choose a nonempty MP4 no larger than 128 MiB.</p>}
                </fieldset>
              )}
              <label className="space-y-1" htmlFor="runway-creative-prompt">{kind === 'audio' ? soundtrack ? 'Soundtrack direction' : 'Script or sound description' : 'Prompt'}
                <LimitedTextarea id="runway-creative-prompt" rows={4} limit={promptLimit} className={field} value={prompt} onChange={(event) => setPrompt(event.target.value)} />
              </label>
              <div><button type="submit" className={button} disabled={busy || !canGenerate}>Generate with Runway credits</button></div>
            </form>
          )}
          {task && (
            <div className="flex flex-wrap items-center gap-2" aria-live="polite">
              <p>{task.status === 'running' ? 'Submitted to Runway.' : task.status === 'ready' ? 'Ready to import.' : task.status === 'imported' ? task.kind === 'audio' ? 'Saved to Music Tracks.' : 'Saved to Media History.' : 'Runway reported a failed generation.'}</p>
              {task.status === 'running' && <button type="button" className={button} disabled={busy} onClick={() => act(async () => {
                const { status, outputs } = await runwayCreativeTask({ id: task.id, kind: task.kind }, OPTIONS);
                applyTask(status === 'failed' ? { id: task.id, kind: task.kind, status } : { ...task, status, ...(outputs ? { outputs } : {}) });
              })}>Check status</button>}
              {task.status === 'ready' && task.kind === 'audio' && task.outputs?.map(({ index, label }) => {
                const saved = task.savedAudio?.[index];
                return saved ? (
                  <audio key={index} aria-label={label} controls src={`/data/music/${encodeURIComponent(saved.filename)}`} />
                ) : (
                  <button key={index} type="button" className={button} disabled={busy} onClick={() => act(async () => {
                    const { id, kind: audioKind, prompt: sentPrompt, model: sentModel, referenceTaskId: sentReference, uploadedReference } = task;
                    const savedTrack = await runwayCreativeImport({
                      id, kind: audioKind, prompt: sentPrompt, model: sentModel, referenceTaskId: sentReference, uploadedReference, outputIndex: index,
                    }, OPTIONS);
                    applyTask({ ...task, savedAudio: { ...task.savedAudio, [index]: savedTrack } });
                  })}>Save {label} to Music Tracks</button>
                );
              })}
              {task.status === 'ready' && task.kind === 'audio' && Object.keys(task.savedAudio ?? {}).length > 0 &&
                <Link className="underline" to="/music/daw/library">Open DAW track library</Link>}
              {task.status === 'ready' && task.kind !== 'audio' && <button type="button" className={button} disabled={busy} onClick={() => act(async () => {
                const { key } = await runwayCreativeImport({ id: task.id, kind: task.kind, prompt: task.prompt }, OPTIONS);
                applyTask({ id: task.id, kind: task.kind, key, status: 'imported' });
              })}>Save to Media History</button>}
              {task.status === 'imported' && <Link className="underline" to={`/media/history?preview=${encodeURIComponent(task.key)}`}>Open result</Link>}
              {task.status === 'running' && <a className="underline" href="https://app.runwayml.com/" target="_blank" rel="noreferrer">Open Runway</a>}
              {task.status !== 'running' && <button type="button" className={button} disabled={busy} onClick={() => applyTask(null)}>Clear result</button>}
            </div>
          )}
        </>
      )}
    </section>
  );
}
