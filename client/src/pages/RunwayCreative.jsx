import LimitedTextarea, { isTextOverLimit } from '../components/ui/LimitedTextarea.jsx';
import FormAlert from '../components/ui/FormAlert';
import { useEffect, useRef, useState } from 'react';
import useMounted from '../hooks/useMounted.js';
import { useInRouterContext, useSearchParams } from '../lib/router/index.js';
import GalleryImagePicker from '../components/imageGen/GalleryImagePicker.jsx';
import { loadTasks, makeRoom, saveTasks, TASKS_KEY } from '../lib/runwayCreativeTasks.js';
import { parseRunwayCreativeRemix, runwayCreativeRemixForm } from '../lib/runwayCreativeRemix.js';
import { fetchMediaRecord } from '../components/media/mediaDetail.js';
import RunwayCreativeTaskCard from './RunwayCreativeTaskCard.jsx';
import RunwayCreativeCreditUsage from './RunwayCreativeCreditUsage.jsx';
import {
  runwayCreativeStatus, runwayCreativeConnect, runwayCreativeCallback, runwayCreativeDisconnect,
  runwayCreativeModels, runwayCreativeGenerate, runwayCreativePreview,
} from '../services/apiRunwayCreative.js';

const PROMPT_LIMIT = 1000;
// Mirrors the server's gallery-filename and 16 MiB checks; the server re-reads each file's bytes.
const REFERENCE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.(?:png|jpe?g|webp)$/i;
const REFERENCE_MAX_BYTES = 16 * 1024 * 1024;

const OPTIONS = { silent: true };
const REMIX_MISSING = 'That result is no longer in Media History, so it cannot be remixed.';
const button = 'rounded border border-port-border px-3 py-2 text-sm disabled:opacity-50';
const field = 'w-full rounded border border-port-border bg-port-bg px-3 py-2';

function FramePicker({ label, frame, disabled, onChoose, onClear }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="min-w-24 text-sm">{label}</span>
      {frame?.thumbnailUrl && <img src={frame.thumbnailUrl} alt="" className="h-10 w-10 rounded object-cover" />}
      {frame ? <span className="min-w-0 flex-1 truncate text-sm">{frame.filename}</span> : <span className="flex-1 text-sm text-port-muted">None (optional)</span>}
      <button type="button" className={button} disabled={disabled} onClick={onChoose}>{frame ? `Change ${label.toLowerCase()}` : `Choose ${label.toLowerCase()}`}</button>
      {frame && <button type="button" className={button} onClick={onClear}>Remove {label.toLowerCase()}</button>}
    </div>
  );
}

function RunwayCreativeView({ embedded = false, routerSearchParams = null, setRouterSearchParams = null } = {}) {
  const [connected, setConnected] = useState(null);
  const [models, setModels] = useState(null);
  const [catalogStatus, setCatalogStatus] = useState(null);
  const [kind, setKind] = useState('video');
  const [model, setModel] = useState('');
  const [prompt, setPrompt] = useState('');
  const [referenceTaskId, setReferenceTaskId] = useState('');
  const [referenceFile, setReferenceFile] = useState(null);
  const [ratio, setRatio] = useState('');
  const [stills, setStills] = useState([]);
  const [pickerTarget, setPickerTarget] = useState(null);
  const [videoRatio, setVideoRatio] = useState('');
  const [resolution, setResolution] = useState('');
  const [duration, setDuration] = useState('');
  const [audio, setAudio] = useState(false);
  const [startFrame, setStartFrame] = useState(null);
  const [endFrame, setEndFrame] = useState(null);
  const [preview, setPreview] = useState(null);
  const [stillError, setStillError] = useState(null);
  const [tasks, setTasks] = useState(loadTasks);
  const [usage, setUsage] = useState(null);
  const usageRead = useRef(0);
  // Re-read after this page's own paid calls. Only the newest read lands, and a failed one hides the total rather than leave a stale one.
  const refreshUsage = () => {
    const read = ++usageRead.current;
    const land = (value) => { if (read === usageRead.current) setUsage(value); };
    return runwayCreativeStatus(OPTIONS).then((status) => land(status.credits ?? null), () => land(null));
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const pending = useRef(false);
  const initial = useRef(null);
  const mountedRef = useMounted();
  // A Remix hand-off: the stored record waits here until the catalog is loaded, then fills the form once.
  const [remixSource, setRemixSource] = useState(null);
  const [remixNote, setRemixNote] = useState(null);
  // True from reading a remix URL until its record fills the form, so the form never shows blank first.
  const [remixPending, setRemixPending] = useState(false);
  const checkedWindowRemixRef = useRef(false);
  const consumedRemixRef = useRef(null);
  const remixRequestIdRef = useRef(0);
  const loadModelsForRemix = useRef(false);

  const tasksRef = useRef(tasks);
  const commitTasks = (next) => {
    tasksRef.current = next;
    setTasks(next);
    saveTasks(next);
  };
  // Replace one card by id (or drop it with null) against the latest list, so concurrent cards never overwrite each other.
  const changeTask = (id, value) => {
    commitTasks(value
      ? tasksRef.current.map(item => item.id === id ? value : item)
      : tasksRef.current.filter(item => item.id !== id));
    if (value) void refreshUsage();
  };

  // Another tab owns the same list; adopt its writes.
  useEffect(() => {
    const adopt = (event) => {
      if (event.key !== TASKS_KEY && event.key !== null) return;
      const next = loadTasks();
      tasksRef.current = next;
      setTasks(next);
      void refreshUsage();
    };
    window.addEventListener('storage', adopt);
    return () => window.removeEventListener('storage', adopt);
  }, []);

  const routerRemixParam = routerSearchParams?.get('remix') ?? null;
  const routerHasOAuth = Boolean(
    routerSearchParams
    && (routerSearchParams.has('code') || routerSearchParams.has('state') || routerSearchParams.has('error')),
  );

  useEffect(() => {
    let current = true;
    if (!initial.current) {
      const currentUrl = new URL(window.location.href);
      const params = routerHasOAuth ? routerSearchParams : currentUrl.searchParams;
      const code = params.get('code');
      const state = params.get('state');
      const refused = params.has('error');
      // An OAuth return in progress owns the URL, so any remix beside it is stripped and ignored.
      if (code || state || refused) {
        if (routerHasOAuth && setRouterSearchParams) {
          setRouterSearchParams((prev) => {
            const next = new URLSearchParams(prev);
            next.delete('code');
            next.delete('state');
            next.delete('error');
            next.delete('remix');
            return next;
          }, { replace: true });
        } else {
          currentUrl.searchParams.delete('code');
          currentUrl.searchParams.delete('state');
          currentUrl.searchParams.delete('error');
          currentUrl.searchParams.delete('remix');
          window.history.replaceState(window.history.state, '', `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`);
        }
      }
      initial.current = Promise.resolve().then(() => {
        if (refused) throw new Error('Runway sign-in was not completed. Choose Connect to try again.');
        return code && state ? runwayCreativeCallback({ code, state, origin: currentUrl.origin }, OPTIONS) : runwayCreativeStatus(OPTIONS);
      });
    }
    initial.current.then(
      (status) => { if (current) { setConnected(status.connected); setUsage(status.credits ?? null); } },
      (err) => { if (current) { setConnected(false); setError(err.message); } },
    );
    return () => { current = false; };
  }, []);

  // Consume each Creative remix handoff from router state (with a one-time window.location fallback
  // for standalone renders without router entries), stripping `remix` while preserving other params
  // such as `backend=runway` so background refreshes never overwrite subsequent user edits.
  useEffect(() => {
    if (routerHasOAuth) return;
    let remixParam = routerRemixParam;
    const fromRouter = remixParam !== null;
    if (!fromRouter && !checkedWindowRemixRef.current) {
      checkedWindowRemixRef.current = true;
      const currentUrl = new URL(window.location.href);
      if (!currentUrl.searchParams.has('code') && !currentUrl.searchParams.has('state') && !currentUrl.searchParams.has('error')) {
        remixParam = currentUrl.searchParams.get('remix');
      }
    } else {
      checkedWindowRemixRef.current = true;
    }
    if (remixParam === null) {
      consumedRemixRef.current = null;
      return;
    }
    const remix = parseRunwayCreativeRemix(remixParam);
    if (!remix) {
      consumedRemixRef.current = null;
      return;
    }
    if (consumedRemixRef.current === remixParam) return;
    consumedRemixRef.current = remixParam;
    if (fromRouter && setRouterSearchParams) {
      setRouterSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        next.delete('remix');
        return next;
      }, { replace: true });
    } else {
      const currentUrl = new URL(window.location.href);
      if (currentUrl.searchParams.has('remix')) {
        currentUrl.searchParams.delete('remix');
        window.history.replaceState(window.history.state, '', `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`);
      }
    }
    const requestId = ++remixRequestIdRef.current;
    setRemixPending(true);
    setRemixSource(null);
    setError(null);
    loadModelsForRemix.current = true;
    fetchMediaRecord(remix.kind, remix.ref).then(
      (record) => {
        if (!mountedRef.current || remixRequestIdRef.current !== requestId) return;
        if (record) setRemixSource({ kind: remix.kind, record });
        else { setRemixPending(false); setError(REMIX_MISSING); }
      },
      (err) => {
        if (!mountedRef.current || remixRequestIdRef.current !== requestId) return;
        setRemixPending(false);
        setError(err.message || REMIX_MISSING);
      },
    );
  }, [routerRemixParam, routerHasOAuth, setRouterSearchParams]);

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

  const choices = kind === 'audio'
    ? (models?.audio ?? []).filter(item => !item.source)
    : models?.[kind] ?? [];
  const selected = choices.some(({ id }) => id === model) ? model : choices[0]?.id ?? '';
  const choice = choices.find(item => item.id === selected);
  const promptLimit = choice?.promptLimit ?? PROMPT_LIMIT;
  const reference = choice?.videoReference;
  const videoFile = reference?.localUpload ? referenceFile : null;
  const referenceId = reference && !reference.taskUnavailable && !videoFile ? referenceTaskId.trim() : '';
  const soundtrack = !!(referenceId || videoFile);
  const invalidFile = videoFile && (!/\.mp4$/i.test(videoFile.name) || videoFile.size === 0 || videoFile.size > 128 * 1024 * 1024);
  // Derived from the current model so a stale choice is never submitted after switching models.
  const ratios = kind === 'image' ? choice?.ratios ?? [] : [];
  const sentRatio = ratios.includes(ratio) ? ratio : '';
  const stillLimits = kind === 'image' ? choice?.references : null;
  const sentStills = stillLimits ? stills.slice(0, stillLimits.max) : [];
  const tooFewStills = sentStills.length > 0 && sentStills.length < stillLimits.min;
  // Video settings follow the selected model's advertised controls, so a stale choice is never submitted after switching models.
  const frameLimits = kind === 'video' ? choice?.frames : null;
  const sentStart = frameLimits ? startFrame : null;
  const sentEnd = frameLimits?.end && sentStart ? endFrame : null;
  const defaultRatio = choice?.defaults?.ratio;
  const defaultResolution = choice?.defaults?.resolution;
  const defaultDuration = choice?.defaults?.duration;
  const clipRatios = kind === 'video' ? sentStart ? frameLimits.ratios : choice?.ratios ?? [] : [];
  // Frames need a ratio the model lists for image-to-video, so prefer the catalog default when offered rather than a literal fallback.
  const sentVideoRatio = clipRatios.includes(videoRatio) ? videoRatio : sentStart ? clipRatios.find(value => value === defaultRatio) ?? clipRatios[0] ?? '' : '';
  const clipResolutions = kind === 'video' ? choice?.resolutions ?? [] : [];
  const sentResolution = clipResolutions.some(item => item.value === resolution) ? resolution : '';
  const clipDurations = (sentResolution ? clipResolutions.find(item => item.value === sentResolution)?.durations : choice?.durations) ?? [];
  const sentDuration = clipDurations.includes(Number(duration)) ? Number(duration) : undefined;
  const sentAudio = kind === 'video' && !!choice?.audio && audio;
  const input = {
    kind, model: selected, prompt: prompt.trim(), ...(referenceId ? { referenceTaskId: referenceId } : {}),
    ...(sentRatio ? { ratio: sentRatio } : {}), ...(sentStills.length ? { referenceImages: sentStills.map(still => still.filename) } : {}),
    ...(sentVideoRatio ? { ratio: sentVideoRatio } : {}), ...(sentResolution ? { resolution: sentResolution } : {}),
    ...(sentDuration ? { duration: sentDuration } : {}), ...(sentAudio ? { audio: true } : {}),
    ...(sentStart ? { startFrame: sentStart.filename } : {}), ...(sentEnd ? { endFrame: sentEnd.filename } : {}),
  };
  const previewInput = videoFile ? { ...input, uploadedReference: true } : input;
  const requestKey = JSON.stringify(previewInput);
  const addStill = (item) => {
    setStillError(null);
    if (!REFERENCE_NAME.test(item.filename ?? '') || (item.fileSizeBytes ?? 0) > REFERENCE_MAX_BYTES) {
      setStillError('Choose a PNG, JPEG or WebP gallery still up to 16 MiB.');
      return;
    }
    const picked = { filename: item.filename, thumbnailUrl: item.thumbnailUrl };
    if (pickerTarget === 'start') {
      setStartFrame(picked);
      if (endFrame?.filename === picked.filename) setEndFrame(null);
    } else if (pickerTarget === 'end') {
      if (sentStart?.filename === picked.filename) setStillError('Choose a different still for the end frame.');
      else setEndFrame(picked);
    } else if (stills.some(still => still.filename === item.filename)) {
      setStillError('That still is already a reference.');
    } else setStills([...sentStills, picked]);
  };
  const clearStartFrame = () => {
    setStartFrame(null);
    setEndFrame(null);
  };
  const moveStill = (index, offset) => {
    const next = [...sentStills];
    [next[index], next[index + offset]] = [next[index + offset], next[index]];
    setStills(next);
  };
  const canGenerate = !!connected && !!selected && !!prompt.trim() && !tooFewStills
    && !invalidFile && !isTextOverLimit(prompt, promptLimit) && (!referenceId || /^[A-Za-z0-9_-]{8,120}$/.test(referenceId));
  const connect = () => act(async () => {
    const { authorizationUrl } = await runwayCreativeConnect({ origin: window.location.origin }, OPTIONS);
    const url = new URL(authorizationUrl);
    if (url.origin !== 'https://mcp.runwayml.com' || url.pathname !== '/authorize') throw new Error('Runway returned an unexpected sign-in address.');
    window.location.assign(url.href);
  });
  const loadModels = async () => {
    setModels(null);
    setCatalogStatus(null);
    const result = await runwayCreativeModels(OPTIONS);
    setCatalogStatus(result.catalog?.status ?? 'unavailable');
    if (result.catalog?.status === 'ready') setModels(result.models);
  };
  const refreshModels = () => act(loadModels);
  // Remix from one of this page's saved results: the same lookup the URL hand-off uses.
  const remixResult = (item) => act(async () => {
    const requestId = ++remixRequestIdRef.current;
    const target = parseRunwayCreativeRemix(item.key);
    const record = target && await fetchMediaRecord(target.kind, target.ref);
    if (!record) throw new Error(REMIX_MISSING);
    if (!models) await loadModels();
    if (mountedRef.current && remixRequestIdRef.current === requestId) {
      setRemixSource({ kind: target.kind, record });
    }
  });
  // A remix arriving by URL loads the catalog itself, since the form (and the model check) needs it.
  useEffect(() => {
    if (!remixPending || connected !== true || models || !loadModelsForRemix.current) return;
    loadModelsForRemix.current = false;
    void refreshModels();
  }, [remixPending, connected, models]);
  // Fill the form from the record once the catalog is known. It never submits; the user reviews and generates.
  useEffect(() => {
    if (!remixSource || !models) return;
    const form = runwayCreativeRemixForm(remixSource.kind, remixSource.record, models);
    setKind(form.kind);
    setModel(form.model);
    setPrompt(form.prompt);
    setRatio(form.ratio);
    setVideoRatio(form.videoRatio);
    setResolution(form.resolution);
    setDuration(form.duration);
    setAudio(form.audio);
    setStartFrame(form.startFrame);
    setEndFrame(form.endFrame);
    setStills(form.stills);
    setReferenceTaskId('');
    setReferenceFile(null);
    setStillError(null);
    setError(null);
    setRemixNote(form.modelGone ? 'That model is no longer offered. Choose another model before generating.' : null);
    setRemixSource(null);
    setRemixPending(false);
  }, [remixSource, models]);
  const showPreview = () => act(async () => {
    setPreview({ key: requestKey, ...await runwayCreativePreview(previewInput, OPTIONS) });
  });
  const requireRoom = () => {
    const room = makeRoom(tasksRef.current);
    if (!room) throw new Error('All 20 Runway results are still unsaved. Save or clear one first.');
    return room;
  };
  // Lists a task this browser never recorded (a lost submit response, another browser). Nothing is submitted.
  const retrieve = ({ taskId, kind: taskKind, model: taskModel }) => act(async () => {
    commitTasks([{ id: taskId, kind: taskKind, model: taskModel, status: 'running' }, ...requireRoom()]);
  });
  const generate = (event) => {
    event.preventDefault();
    if (!canGenerate) return;
    void act(async () => {
      requireRoom();
      let body = input;
      if (videoFile) {
        body = new FormData();
        for (const [key, value] of Object.entries(input)) body.set(key, value);
        body.set('video', videoFile);
      }
      // A refused submission is recorded too, so the total is re-read either way.
      const result = await runwayCreativeGenerate(body, OPTIONS).finally(() => { void refreshUsage(); });
      // Re-read after the await so a card changed meanwhile is kept.
      const current = makeRoom(tasksRef.current) ?? tasksRef.current;
      commitTasks([{ ...input, ...(videoFile ? { uploadedReference: true } : {}), id: result.id, kind: result.kind, status: 'running' }, ...current.filter(item => item.id !== result.id)]);
    });
  };

  return (
    <section
      aria-label="Runway Creative workspace"
      className={embedded
        ? 'bg-port-card border border-port-border rounded-xl p-4 flex flex-col gap-4'
        : 'mx-auto flex max-w-3xl flex-col gap-4'}
    >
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
          {models && !remixPending && (
            <form onSubmit={generate} className="flex flex-col gap-3">
              <label className="space-y-1" htmlFor="runway-creative-kind">Output
                <select id="runway-creative-kind" className={field} value={kind} onChange={(event) => { setKind(event.target.value); setModel(''); setRemixNote(null); }}>
                  <option value="video">Video</option>
                  <option value="image">Image</option>
                  <option value="audio">Audio (voice or soundtrack)</option>
                </select>
              </label>
              <label className="space-y-1" htmlFor="runway-creative-model">Model
                <select id="runway-creative-model" className={field} value={selected} onChange={(event) => { setModel(event.target.value); setRemixNote(null); }}>
                  {!choices.length && <option value="">No compatible models returned</option>}
                  {choices.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
                </select>
              </label>
              {remixNote && <p role="status" className="text-sm text-port-warning">{remixNote}</p>}
              {kind === 'audio' && !choices.length && <p role="status">This Runway workspace did not advertise a compatible Seed Audio model.</p>}
              {kind === 'image' && choice && (
                <>
                  {ratios.length > 0 ? (
                    <label className="space-y-1" htmlFor="runway-creative-ratio">Aspect ratio
                      <select id="runway-creative-ratio" className={field} value={sentRatio} onChange={(event) => setRatio(event.target.value)}>
                        <option value="">Model default</option>
                        {ratios.map(value => <option key={value} value={value}>{value}</option>)}
                      </select>
                    </label>
                  ) : <p className="text-sm text-port-muted">{choice.label} does not advertise an aspect ratio setting. Runway uses its default framing.</p>}
                  {stillLimits ? (
                    <fieldset
                      className="space-y-2"
                      aria-describedby={[tooFewStills && 'runway-too-few-stills', stillError && 'runway-still-error'].filter(Boolean).join(' ') || undefined}
                    >
                      <legend>Gallery references (optional, in order)</legend>
                      {sentStills.length > 0 && (
                        <ol className="space-y-2">
                          {sentStills.map((still, index) => (
                            <li key={still.filename} className="flex flex-wrap items-center gap-2">
                              <span className="text-sm text-port-muted">{index + 1}.</span>
                              {still.thumbnailUrl && <img src={still.thumbnailUrl} alt="" className="h-10 w-10 rounded object-cover" />}
                              <span className="min-w-0 flex-1 truncate text-sm">{still.filename}</span>
                              <button type="button" className={button} disabled={index === 0} onClick={() => moveStill(index, -1)}>Move {still.filename} up</button>
                              <button type="button" className={button} disabled={index === sentStills.length - 1} onClick={() => moveStill(index, 1)}>Move {still.filename} down</button>
                              <button type="button" className={button} onClick={() => setStills(sentStills.filter((_, i) => i !== index))}>Remove {still.filename}</button>
                            </li>
                          ))}
                        </ol>
                      )}
                      <button type="button" className={button} disabled={sentStills.length >= stillLimits.max} onClick={() => setPickerTarget('still')}>Add gallery still</button>
                      <p className="text-sm text-port-muted">Use up to {stillLimits.max} PNG, JPEG or WebP stills, such as a previz capture or a cast sheet. PortOS uploads each one to your Runway workspace before generating.</p>
                      {tooFewStills && <FormAlert as="p" id="runway-too-few-stills" className="text-sm text-port-error">{choice.label} needs at least {stillLimits.min} references, or none.</FormAlert>}
                      <FormAlert as="p" id="runway-still-error" className="text-sm text-port-error">{stillError}</FormAlert>
                    </fieldset>
                  ) : <p className="text-sm text-port-muted">{choice.label} does not accept gallery references here. It generates from the prompt only.</p>}
                </>
              )}
              {kind === 'video' && choice && (
                <fieldset className="space-y-2" aria-describedby={stillError ? 'runway-video-still-error' : undefined}>
                  <legend>Shot settings</legend>
                  {frameLimits ? (
                    <>
                      <FramePicker label="Start frame" frame={sentStart} onChoose={() => setPickerTarget('start')} onClear={clearStartFrame} />
                      {frameLimits.end
                        ? <FramePicker label="End frame" frame={sentEnd} disabled={!sentStart} onChoose={() => setPickerTarget('end')} onClear={() => setEndFrame(null)} />
                        : <p className="text-sm text-port-muted">{choice.label} uses a start frame only.</p>}
                    </>
                  ) : <p className="text-sm text-port-muted">{choice.label} generates from the prompt only.</p>}
                  <FormAlert as="p" id="runway-video-still-error" className="text-sm text-port-error">{stillError}</FormAlert>
                  {clipRatios.length > 0 && (
                    <label className="space-y-1" htmlFor="runway-creative-video-ratio">Aspect ratio
                      <select id="runway-creative-video-ratio" className={field} value={sentVideoRatio} onChange={event => setVideoRatio(event.target.value)}>
                        {!sentStart && <option value="">{defaultRatio ? `Default (${defaultRatio})` : 'Model default'}</option>}
                        {clipRatios.map(value => <option key={value} value={value}>{value}</option>)}
                      </select>
                    </label>
                  )}
                  {clipResolutions.length > 0 && (
                    <label className="space-y-1" htmlFor="runway-creative-resolution">Resolution
                      <select id="runway-creative-resolution" className={field} value={sentResolution} onChange={event => setResolution(event.target.value)}>
                        <option value="">{defaultResolution ? `Default (${defaultResolution})` : 'Model default'}</option>
                        {clipResolutions.map(({ value }) => <option key={value} value={value}>{value}</option>)}
                      </select>
                    </label>
                  )}
                  {clipDurations.length > 0 && (
                    <label className="space-y-1" htmlFor="runway-creative-duration">Duration
                      <select id="runway-creative-duration" className={field} value={sentDuration ?? ''} onChange={event => setDuration(event.target.value)}>
                        <option value="">{defaultDuration ? `${defaultDuration} seconds (default)` : 'Model default'}</option>
                        {clipDurations.map(value => <option key={value} value={value}>{value} seconds</option>)}
                      </select>
                    </label>
                  )}
                  {choice.audio && (
                    <label className="flex items-center gap-2" htmlFor="runway-creative-audio">
                      <input id="runway-creative-audio" type="checkbox" checked={sentAudio} onChange={event => setAudio(event.target.checked)} />
                      Generate audio
                    </label>
                  )}
                </fieldset>
              )}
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
              <div className="space-y-2">
                <button type="button" className={button} disabled={busy || !canGenerate} onClick={showPreview}>Preview exact request</button>
                {preview?.key === requestKey && (
                  <div className="space-y-1 text-sm" aria-live="polite">
                    <p className="text-port-muted">Sent to {preview.model} exactly as written:</p>
                    <pre className="whitespace-pre-wrap break-words rounded border border-port-border p-2">{preview.prompt}</pre>
                    {preview.kind === 'image' ? (
                      <>
                        <p>{preview.settings?.ratio ? `Aspect ratio: ${preview.settings.ratio}` : 'Aspect ratio: model default'}</p>
                        {preview.referenceImages?.length > 0 && <p>Reference images: {preview.referenceImages.join(', ')}</p>}
                      </>
                    ) : preview.kind === 'audio' ? (
                      <p>
                        {preview.settings?.mode === 'soundtrack' ? 'Soundtrack' : 'Voice'}
                        {preview.settings?.referenceTaskId ? ` (reference task: ${preview.settings.referenceTaskId})` : ''}
                        {preview.settings?.note ? ` — ${preview.settings.note}` : ''}
                      </p>
                    ) : (
                      <>
                        <p>{preview.settings.duration} seconds, {preview.settings.ratio}{preview.settings.resolution ? `, ${preview.settings.resolution}` : ''}{preview.settings.audio ? ', with generated audio' : ''}</p>
                        {(preview.frames ?? []).map(({ role, filename }) => <p key={role}>{role === 'start' ? 'Start' : 'End'} frame: {filename}</p>)}
                      </>
                    )}
                    {typeof preview.credits === 'number'
                      ? <p>Runway estimates {preview.credits} workspace credits for this request.</p>
                      : <p className="text-port-muted">Credits are billed by your Runway workspace; Runway did not provide an estimate for this request.</p>}
                  </div>
                )}
              </div>
              <div><button type="submit" className={button} disabled={busy || !canGenerate}>Generate with Runway credits</button></div>
            </form>
          )}
          <GalleryImagePicker open={pickerTarget !== null} onClose={() => setPickerTarget(null)} onSelect={addStill} />
          {tasks.map(item => (
            <RunwayCreativeTaskCard key={item.id} task={item} busy={busy} act={act} onChange={(value) => changeTask(item.id, value)} onRemix={() => remixResult(item)} />
          ))}
        </>
      )}
      <RunwayCreativeCreditUsage usage={usage} listedIds={tasks.map(({ id }) => id)} busy={busy} onRetrieve={connected ? retrieve : null} />
    </section>
  );
}

function RunwayCreativeWithRouter(props) {
  const [searchParams, setSearchParams] = useSearchParams();
  return <RunwayCreativeView {...props} routerSearchParams={searchParams} setRouterSearchParams={setSearchParams} />;
}

export default function RunwayCreative(props = {}) {
  const inRouter = useInRouterContext();
  return inRouter ? <RunwayCreativeWithRouter {...props} /> : <RunwayCreativeView {...props} />;
}
