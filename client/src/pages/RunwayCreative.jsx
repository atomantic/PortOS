import { useState } from 'react';
import { Loader2 } from '../components/icons';
import ConfirmButtonPair from '../components/ui/ConfirmButtonPair.jsx';
import LimitedTextarea from '../components/ui/LimitedTextarea.jsx';
import { useInRouterContext, useSearchParams } from '../lib/router/index.js';
import GalleryImagePicker from '../components/imageGen/GalleryImagePicker.jsx';
import RunwayCreativeImageFields from '../components/videoGen/runwayCreative/RunwayCreativeImageFields.jsx';
import RunwayCreativeVideoFields from '../components/videoGen/runwayCreative/RunwayCreativeVideoFields.jsx';
import RunwayCreativeAudioFields from '../components/videoGen/runwayCreative/RunwayCreativeAudioFields.jsx';
import RunwayCreativePreviewPanel from '../components/videoGen/runwayCreative/RunwayCreativePreviewPanel.jsx';
import useRunwayCreativeSession from '../components/videoGen/runwayCreative/useRunwayCreativeSession.js';
import useRunwayCreativeTasks from '../components/videoGen/runwayCreative/useRunwayCreativeTasks.js';
import useRunwayCreativeRemix from '../components/videoGen/runwayCreative/useRunwayCreativeRemix.js';
import useRunwayCreativeForm from '../components/videoGen/runwayCreative/useRunwayCreativeForm.js';
import { hasRunwayOAuthParams } from '../components/videoGen/runwayCreative/runwayCreativeSearchParams.js';
import { RUNWAY_CREATIVE_FIELD as field } from '../components/videoGen/runwayCreative/runwayCreativeConstants.js';
import RunwayCreativeTaskCard from './RunwayCreativeTaskCard.jsx';
import RunwayCreativeCreditUsage from './RunwayCreativeCreditUsage.jsx';

function RunwayCreativeView({ embedded = false, routerSearchParams = null, setRouterSearchParams = null } = {}) {
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
  const routing = { routerSearchParams, setRouterSearchParams, routerHasOAuth: hasRunwayOAuthParams(routerSearchParams) };
  const session = useRunwayCreativeSession(routing);
  const {
    connected, models, catalogStatus, usage, busy, isBusy, isPending, error, setError, act,
    connect, disconnect, loadModels, refreshModels, refreshUsage,
  } = session;
  const { tasks, changeTask, retrieve, generate } = useRunwayCreativeTasks({ act, isPending, refreshUsage });
  const form = useRunwayCreativeForm({ connected, models, act });
  const { kind, selected, choices, choice, prompt, promptLimit, soundtrack, canGenerate } = form;
  const { remixPending, remixNote, clearRemixNote, remixResult } = useRunwayCreativeRemix({
    ...routing, connected, models, act, loadModels, refreshModels, setError, hydrateForm: form.hydrateForm,
  });
  const connecting = isBusy('connect');
  const refreshingModels = isBusy('refreshModels');
  const disconnecting = isBusy('disconnect');
  const hasPendingWork = busy && !disconnecting;
  const previewing = isBusy('preview');
  const generating = isBusy('generate');
  const previewDisabled = previewing || disconnecting || !canGenerate;
  const generateDisabled = generating || disconnecting || !canGenerate;
  const submit = (event) => {
    event.preventDefault();
    if (!generateDisabled) void generate(form.input, form.videoFile);
  };
  const confirmDisconnect = async () => {
    if (hasPendingWork) return;
    try { await disconnect(); }
    finally { setConfirmingDisconnect(false); }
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
        <p className="text-sm text-port-text-muted">Generate images, video, or audio with your Runway workspace credits. This never uses the separate Runway Dev balance. Every generation here uses Credits Mode.</p>
      </div>
      {error && <p role="alert" className="text-sm text-port-error">{error}</p>}
      {connected === null && <p role="status">Checking Runway connection…</p>}
      {connected === false && (
        <div>
          <button type="button" disabled={connecting} aria-busy={connecting} className="port-btn port-btn-secondary gap-1.5" onClick={connect}>
            {connecting && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
            {connecting ? 'Connecting…' : 'Connect Runway Creative'}
          </button>
        </div>
      )}
      {connected === true && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" disabled={refreshingModels || disconnecting} aria-busy={refreshingModels} className="port-btn port-btn-secondary gap-1.5" onClick={refreshModels}>
              {refreshingModels && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
              {refreshingModels ? (catalogStatus ? 'Refreshing models…' : 'Loading models…') : (catalogStatus ? 'Refresh models' : 'Check connection and load models')}
            </button>
            {confirmingDisconnect ? (
              <ConfirmButtonPair
                prompt="Disconnect Runway Creative?"
                confirmText="Yes, disconnect"
                busy={disconnecting}
                busyText="Disconnecting…"
                confirmDisabled={hasPendingWork}
                ariaLabel="Confirm disconnect Runway Creative"
                onConfirm={confirmDisconnect}
                onCancel={() => setConfirmingDisconnect(false)}
              />
            ) : (
              <button type="button" disabled={busy} className="port-btn port-btn-secondary" onClick={() => setConfirmingDisconnect(true)}>Disconnect</button>
            )}
          </div>
          {catalogStatus === 'stale' && <p role="status">Runway returned an out-of-date model catalog. Refresh models to check current access.</p>}
          {catalogStatus === 'unavailable' && <p role="status">Runway could not verify which models this workspace can use. Refresh models to try again.</p>}
          {models && !remixPending && (
            <form onSubmit={submit} className="flex flex-col gap-3">
              <label className="space-y-1" htmlFor="runway-creative-kind">Output
                <select id="runway-creative-kind" className={field} value={kind} onChange={(event) => { form.setKind(event.target.value); form.setModel(''); clearRemixNote(); }}>
                  <option value="video">Video</option>
                  <option value="image">Image</option>
                  <option value="audio">Audio (voice or soundtrack)</option>
                </select>
              </label>
              <label className="space-y-1" htmlFor="runway-creative-model">Model
                <select id="runway-creative-model" className={field} value={selected} onChange={(event) => { form.setModel(event.target.value); clearRemixNote(); }}>
                  {!choices.length && <option value="">No compatible models returned</option>}
                  {choices.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
                </select>
              </label>
              {remixNote && <p role="status" className="text-sm text-port-warning">{remixNote}</p>}
              {kind === 'audio' && !choices.length && <p role="status">This Runway workspace did not advertise a compatible Seed Audio model.</p>}
              {kind === 'image' && choice && <RunwayCreativeImageFields {...form.imageFields} />}
              {kind === 'video' && choice && <RunwayCreativeVideoFields {...form.videoFields} />}
              {form.audioFields && <RunwayCreativeAudioFields {...form.audioFields} />}
              <label className="space-y-1" htmlFor="runway-creative-prompt">{kind === 'audio' ? soundtrack ? 'Soundtrack direction' : 'Script or sound description' : 'Prompt'}
                <LimitedTextarea id="runway-creative-prompt" rows={4} limit={promptLimit} className={field} value={prompt} onChange={(event) => form.setPrompt(event.target.value)} />
              </label>
              <RunwayCreativePreviewPanel preview={form.preview} disabled={previewDisabled} busy={previewing} onPreview={form.showPreview} />
              <div>
                <button type="submit" className="port-btn port-btn-secondary gap-1.5" disabled={generateDisabled} aria-busy={generating}>
                  {generating && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
                  {generating ? 'Generating…' : 'Generate with Runway credits'}
                </button>
              </div>
            </form>
          )}
          <GalleryImagePicker {...form.picker} />
          {tasks.map(item => (
            <RunwayCreativeTaskCard key={item.id} task={item} isBusy={isBusy} act={act} onChange={(value) => changeTask(item.id, value)} onRemix={() => remixResult(item)} />
          ))}
        </>
      )}
      <RunwayCreativeCreditUsage usage={usage} listedIds={tasks.map(({ id }) => id)} isBusy={isBusy} onRetrieve={connected ? retrieve : null} />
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
