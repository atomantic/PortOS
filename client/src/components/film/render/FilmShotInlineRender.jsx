// Inline single-shot still and clip rendering inside Film's Shot Studio drawer: previews renderer, prompt and cost before queueing.

import { useEffect, useId, useMemo, useState } from 'react';
import { filmClipLaneOptions, filmClipModelOptions } from '../../../lib/filmClipLanes.js';
import { filmDefaultTake } from '../../../lib/filmScript.js';
import { formatUsd } from '../../../lib/formatters.js';
import { modeLabel } from '../../../lib/imageGenBackends';
import { useAsyncAction } from '../../../hooks/useAsyncAction.js';
import { collectPaidMediaJob } from '../../../services/apiMediaJobs.js';
import { listVideoModels } from '../../../services/apiImageVideo';
import { previewFilmClips, previewFilmStills, queueFilmClips, queueFilmStills } from '../../../services/apiFilm';
import { useHouseRulesRevision } from '../../../hooks/useHouseRulesRevision';
import RecordRenderPinRow from '../../imageGen/RecordRenderPinRow';
import HouseRulesToggle, { withoutHouseRules } from '../../media/HouseRulesToggle.jsx';
import SentPromptPanel from '../../media/SentPromptPanel';
import toast from '../../ui/Toast';
import FfmpegSettingsLink from '../../ui/FfmpegSettingsLink.jsx';

const NO_PIN = { imageMode: null, imageModelId: null };
const NO_LOCAL_MODELS = Object.freeze({ status: 'idle', models: [] });
const FIELD = 'min-w-0 max-w-full rounded border border-port-border bg-port-bg px-2 py-1 text-xs text-port-text pointer-coarse:min-h-11';
const LANES = filmClipLaneOptions();

function InlineStillForm({ workId, shot, revision, onQueued, onClose }) {
  const idPrefix = useId();
  const [pin, setPin] = useState(NO_PIN);
  const [rulesOn, setRulesOn] = useState(true);
  const rulesRevision = useHouseRulesRevision();
  const [preview, setPreview] = useState({ status: 'idle', data: null, error: null });
  const [submitting, setSubmitting] = useState(false);

  const input = useMemo(() => (revision?.id && revision.contentHash ? {
    draftVersionId: revision.id,
    expectedContentHash: revision.contentHash,
    shotIds: [shot.sceneId],
    ...(pin.imageMode ? { mode: pin.imageMode, model: pin.imageModelId } : {}),
    ...(rulesOn ? {} : { houseRules: false }),
  } : null), [revision?.id, revision?.contentHash, shot.sceneId, pin.imageMode, pin.imageModelId, rulesOn]);

  useEffect(() => {
    if (!input) return undefined;
    let current = true;
    setPreview((prev) => ({ ...prev, status: 'loading', error: null }));
    previewFilmStills(workId, input, { silent: true })
      .then((data) => { if (current) setPreview({ status: 'ready', data, error: null }); })
      .catch((error) => { if (current) setPreview({ status: 'error', data: null, error: error.message || 'Could not prepare still render' }); });
    return () => { current = false; };
  }, [workId, input, rulesRevision]);

  const data = preview.status === 'ready' ? preview.data : null;
  const item = data?.shots?.[0] ?? null;
  const skipped = data?.skipped?.[0] ?? null;
  const renderer = data ? `${modeLabel(data.mode)}${data.model ? ` · ${data.model}` : ''}` : '';

  const submit = async () => {
    if (submitting || !item || !input) return;
    setSubmitting(true);
    try {
      const result = await queueFilmStills(workId, input, { silent: true });
      onQueued?.(result.jobs);
      toast.success(`Queued still for shot ${shot.sceneId}`);
      onClose();
    } catch (error) {
      if (error.context?.jobs?.length) onQueued?.(error.context.jobs);
      setPreview((prev) => ({ ...prev, error: error.message || 'Could not queue still render' }));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-2 rounded border border-port-border bg-port-bg/50 p-2">
      <RecordRenderPinRow idPrefix={idPrefix} label="Renderer" autoLabel="Image Gen default"
        imageMode={pin.imageMode} imageModelId={pin.imageModelId} onChange={setPin} />
      {preview.status === 'loading' && <p role="status" className="text-xs text-port-text-muted">Preparing still prompt…</p>}
      {item && (
        <p role="status" className="text-xs text-port-text">
          Render 1 still on {renderer}. {data.estimateUsd === null ? 'No price estimate for this renderer.' : `About ${formatUsd(data.estimateUsd)}.`}
          {item.hasTake && <span className="ml-1.5 rounded bg-port-accent/15 px-1 text-[10px] text-port-accent">Another take</span>}
        </p>
      )}
      {skipped && <p role="status" className="text-xs text-port-warning">Skipped: {skipped.reason}.</p>}
      {preview.error && <p role="alert" className="text-xs text-port-error">{preview.error}</p>}
      {item && (
        <details className="text-xs">
          <summary className="cursor-pointer text-[11px] text-port-text-muted">Sent prompt</summary>
          <div className="mt-1">
            <SentPromptPanel prompt={item.prompt} sentPrompt={item.sentPrompt} sentNegativePrompt={item.sentNegativePrompt}
              additions={withoutHouseRules(item.promptAdditions)} asWrittenText="Sent to the renderer exactly as written." />
          </div>
        </details>
      )}
      <HouseRulesToggle on={rulesOn} onChange={setRulesOn} additions={data ? item?.promptAdditions ?? [] : null} refused={Boolean(preview.error)} />
      <div className="flex flex-wrap gap-1.5">
        <button type="button" className="port-studio-btn port-studio-btn-primary" disabled={!item || submitting} onClick={submit}>
          {submitting ? 'Queueing…' : 'Queue still'}
        </button>
        <button type="button" className="port-studio-btn" onClick={onClose}>Cancel</button>
      </div>
    </div>
  );
}

function InlineClipForm({ workId, shot, revision, onQueued, onClose }) {
  const idPrefix = useId();
  const still = filmDefaultTake(shot, { kind: 'still' });
  const [lane, setLane] = useState('');
  const [model, setModel] = useState('');
  const [accepted, setAccepted] = useState(false);
  const [rulesOn, setRulesOn] = useState(true);
  const rulesRevision = useHouseRulesRevision();
  const [local, setLocal] = useState(NO_LOCAL_MODELS);
  const [preview, setPreview] = useState({ status: 'idle', data: null, error: null });
  const [submitting, setSubmitting] = useState(false);

  const modelOptions = useMemo(() => filmClipModelOptions(lane, local.models), [lane, local.models]);
  const needsModel = modelOptions !== null;

  useEffect(() => {
    if (lane !== 'local' || local.status !== 'idle') return undefined;
    let current = true;
    setLocal({ status: 'loading', models: [] });
    listVideoModels({ silent: true })
      .then((models) => { if (current) setLocal({ status: 'ready', models }); })
      .catch(() => { if (current) setLocal({ status: 'error', models: [] }); });
    return () => { current = false; };
  }, [lane, local.status]);

  const input = useMemo(() => (still && revision?.id && revision.contentHash && lane && (!needsModel || model) ? {
    draftVersionId: revision.id,
    expectedContentHash: revision.contentHash,
    shotIds: [shot.sceneId],
    lane,
    onlyApproved: false,
    ...(needsModel ? { model } : {}),
    ...(rulesOn ? {} : { houseRules: false }),
    // Speed and start offset set the length and price, so a saved finishing change re-previews and an unseen one is refused.
    expectedFinishingRevision: revision.finishing?.revision ?? null,
  } : null), [still, revision?.id, revision?.contentHash, revision?.finishing?.revision, shot.sceneId, lane, model, needsModel, rulesOn]);

  useEffect(() => {
    setAccepted(false);
    if (!input) {
      setPreview({ status: 'idle', data: null, error: null });
      return undefined;
    }
    let current = true;
    setPreview((prev) => ({ ...prev, status: 'loading', error: null }));
    previewFilmClips(workId, input, { silent: true })
      .then((data) => { if (current) setPreview({ status: 'ready', data, error: null }); })
      .catch((error) => { if (current) setPreview({ status: 'error', data: null, error: error.message || 'Could not prepare clip render' }); });
    return () => { current = false; };
  }, [workId, input, rulesRevision]);

  const data = preview.status === 'ready' ? preview.data : null;
  const item = data?.shots?.[0] ?? null;
  const skipped = data?.skipped?.[0] ?? null;
  const unpriced = data ? data.estimateUsd === null : false;
  const canQueue = Boolean(item) && !submitting && (!unpriced || accepted);
  const laneLabel = LANES.find((option) => option.id === data?.lane)?.label || data?.lane || '';
  const modelLabel = modelOptions?.find((option) => option.id === data?.model)?.label || data?.model || '';

  const submit = async () => {
    if (!canQueue || !input) return;
    setSubmitting(true);
    try {
      const result = await queueFilmClips(workId, { ...input, ...(unpriced ? { acceptUnpriced: true } : {}) }, { silent: true });
      onQueued?.(result.jobs);
      toast.success(`Queued clip for shot ${shot.sceneId}`);
      onClose();
    } catch (error) {
      if (error.context?.jobs?.length) onQueued?.(error.context.jobs);
      setPreview((prev) => ({ ...prev, error: error.message || 'Could not queue clip render' }));
    } finally {
      setSubmitting(false);
    }
  };

  if (!still) {
    return (
      <div className="space-y-2 rounded border border-port-border bg-port-bg/50 p-2">
        <p className="text-xs text-port-text-muted">Render or attach a still take for this shot first before queueing a clip.</p>
        <button type="button" className="port-studio-btn" onClick={onClose}>Close</button>
      </div>
    );
  }

  return (
    <div className="space-y-2 rounded border border-port-border bg-port-bg/50 p-2">
      <p className="text-[11px] text-port-text-muted">Starts from still: <strong className="text-port-text">{still.name}</strong></p>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <label htmlFor={`${idPrefix}-lane`} className="text-port-text-muted">Renderer</label>
        <select id={`${idPrefix}-lane`} className={FIELD} value={lane} onChange={(event) => { setLane(event.target.value); setModel(''); }}>
          <option value="" disabled>Choose a renderer</option>
          {LANES.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
        </select>
        {needsModel && (
          <>
            <label htmlFor={`${idPrefix}-model`} className="text-port-text-muted">Model</label>
            <select id={`${idPrefix}-model`} className={FIELD} value={model} onChange={(event) => setModel(event.target.value)}
              disabled={lane === 'local' && local.status !== 'ready'}>
              <option value="" disabled>{lane === 'local' && local.status === 'loading' ? 'Reading local models…' : 'Choose a model'}</option>
              {modelOptions.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
            </select>
          </>
        )}
      </div>
      {lane === 'local' && local.status === 'error' && <p role="alert" className="text-xs text-port-error">Could not read this install&apos;s local video models.</p>}
      {!input && <p className="text-xs text-port-text-muted">{lane ? 'Choose a model to preview this clip.' : 'Choose a renderer to preview duration and price.'}</p>}
      {preview.status === 'loading' && <p role="status" className="text-xs text-port-text-muted">Preparing clip…</p>}
      {item && (
        <p role="status" className="text-xs text-port-text">
          Queue {item.clipSec} s clip{item.lengthReason ? `, because ${item.lengthReason},` : ''} on {laneLabel}{modelLabel ? ` · ${modelLabel}` : ''}. {unpriced ? 'Price unknown for this renderer.' : `About ${formatUsd(data.estimateUsd)}.`}
          {item.hasClip && <span className="ml-1.5 rounded bg-port-accent/15 px-1 text-[10px] text-port-accent">Another take</span>}
        </p>
      )}
      {item && unpriced && (
        <label className="flex min-h-7 items-start gap-1.5 text-xs pointer-coarse:min-h-11">
          <input type="checkbox" checked={accepted} onChange={(event) => setAccepted(event.target.checked)} />
          <span>I accept queueing this clip without a price estimate.</span>
        </label>
      )}
      {skipped && <p role="status" className="text-xs text-port-warning">Skipped: {skipped.reason}.</p>}
      {preview.error && <p role="alert" className="text-xs text-port-error">{preview.error}</p>}
      {item && (
        <details className="text-xs">
          <summary className="cursor-pointer text-[11px] text-port-text-muted">Sent prompt</summary>
          <div className="mt-1">
            <SentPromptPanel prompt={item.prompt} sentPrompt={item.sentPrompt} sentNegativePrompt={item.sentNegativePrompt}
              additions={withoutHouseRules(item.promptAdditions)} asWrittenText="Sent to the renderer exactly as written." />
          </div>
        </details>
      )}
      <HouseRulesToggle on={rulesOn} onChange={setRulesOn} additions={data ? item?.promptAdditions ?? [] : null} refused={Boolean(preview.error)} />
      <div className="flex flex-wrap gap-1.5">
        <button type="button" className="port-studio-btn port-studio-btn-primary" disabled={!canQueue} onClick={submit}>
          {submitting ? 'Queueing…' : 'Queue clip'}
        </button>
        <button type="button" className="port-studio-btn" onClick={onClose}>Cancel</button>
      </div>
    </div>
  );
}

export default function FilmShotInlineRender({ workId, shot, revision, stable = false, blocked = null, stillJobs = null, clipJobs = null }) {
  const [panel, setPanel] = useState(null);
  const stillRendering = Boolean(stillJobs?.rendering?.has(shot.sceneId));
  const clipRendering = Boolean(clipJobs?.rendering?.has(shot.sceneId));
  const stillFailed = !stillRendering ? stillJobs?.failed?.get(shot.sceneId) : null;
  const clipFailed = !clipRendering ? clipJobs?.failed?.get(shot.sceneId) : null;
  const [checkAgain, checking] = useAsyncAction(async () => {
    const { jobId } = await collectPaidMediaJob(clipFailed.jobId, { silent: true });
    clipJobs.add([{ jobId, shotId: shot.sceneId }]);
  }, { errorMessage: 'Could not check the clip again' });
  const reason = blocked || (!stable ? 'Give this shot its own [[SHOT]] note before rendering takes directly.' : !revision?.contentHash ? 'Save the draft before rendering.' : null);

  return (
    <section aria-label="Render a take for this shot" className="space-y-2 rounded border border-port-border/80 bg-port-bg/30 p-2">
      <div className="flex flex-wrap items-center gap-1.5">
        {clipFailed?.collectable && (
          <button type="button" className="port-studio-btn" disabled={checking} onClick={checkAgain}
            title="The provider accepted this clip, but it never arrived. Fetch it without paying again.">
            {checking ? 'Checking…' : 'Check again (no new charge)'}
          </button>
        )}
        <button
          type="button"
          className={`port-studio-btn ${panel === 'still' ? 'port-studio-btn-primary' : ''}`}
          aria-expanded={panel === 'still'}
          disabled={Boolean(reason) || stillRendering}
          onClick={() => setPanel((current) => (current === 'still' ? null : 'still'))}
        >
          {stillRendering ? 'Still rendering…' : 'Render new still'}
        </button>
        <button
          type="button"
          className={`port-studio-btn ${panel === 'clip' ? 'port-studio-btn-primary' : ''}`}
          aria-expanded={panel === 'clip'}
          disabled={Boolean(reason) || clipRendering}
          onClick={() => setPanel((current) => (current === 'clip' ? null : 'clip'))}
        >
          {clipRendering ? 'Clip rendering…' : 'Render new clip'}
        </button>
      </div>
      {reason && <p className="text-[11px] text-port-text-muted">{reason}</p>}
      {stillFailed && <p role="alert" className="text-[11px] text-port-error">Last still failed: {stillFailed.error || 'render failed'}<FfmpegSettingsLink error={stillFailed.error} /></p>}
      {clipFailed && <p role="alert" className="text-[11px] text-port-error">Last clip failed: {clipFailed.error || 'render failed'}<FfmpegSettingsLink error={clipFailed.error} /></p>}
      {panel === 'still' && !reason && (
        <InlineStillForm workId={workId} shot={shot} revision={revision} onQueued={stillJobs?.add} onClose={() => setPanel(null)} />
      )}
      {panel === 'clip' && !reason && (
        <InlineClipForm workId={workId} shot={shot} revision={revision} onQueued={clipJobs?.add} onClose={() => setPanel(null)} />
      )}
    </section>
  );
}
