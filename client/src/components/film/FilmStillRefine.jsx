// Change one still of a Film shot in words. The server composes the request: the preview shows it, and
// queueing the same input renders a new take. Nothing is queued until Render is pressed.

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useHouseRulesRevision } from '../../hooks/useHouseRulesRevision';
import { formatUsd } from '../../lib/formatters.js';
import { modeLabel } from '../../lib/imageGenBackends';
import { previewFilmStills, queueFilmStills } from '../../services/apiFilm';
import RecordRenderPinRow from '../imageGen/RecordRenderPinRow';
import HouseRulesToggle, { withoutHouseRules } from '../media/HouseRulesToggle.jsx';
import SentPromptPanel from '../media/SentPromptPanel';
import RefineForm from '../shotStudio/RefineForm.jsx';
import toast from '../ui/Toast';

const NO_PIN = { imageMode: null, imageModelId: null };
// The preview follows typing, so it waits for a pause.
const PREVIEW_DELAY_MS = 300;

/** `take` is the saved still to edit; `render` is the editor's `{ revision, blocked, stillJobs }`. */
export default function FilmStillRefine({ workId, shot, take, render, onClose }) {
  const idPrefix = useId();
  const { revision, blocked, stillJobs } = render;
  // The take's note says what to change next time, so it is the edit's first draft.
  const [instruction, setInstruction] = useState(take.note || '');
  const [includeReferences, setIncludeReferences] = useState(true);
  const [pin, setPin] = useState(NO_PIN);
  const [rulesOn, setRulesOn] = useState(true);
  const rulesRevision = useHouseRulesRevision();
  const [preview, setPreview] = useState({ status: 'idle', input: null, data: null, error: null });
  const [attempt, setAttempt] = useState(0);
  const lastTrigger = useRef({ workId: null, input: null, rulesRevision: null });
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef(null);
  useEffect(() => { inputRef.current?.focus(); }, []);
  const rendering = Boolean(stillJobs?.rendering?.has(shot.sceneId));
  const change = instruction.trim();

  const input = useMemo(() => (!blocked && !rendering && change && revision?.id && revision.contentHash ? {
    draftVersionId: revision.id,
    expectedContentHash: revision.contentHash,
    expectedFinishingRevision: revision.finishing?.revision ?? null,
    shotIds: [shot.sceneId],
    refine: { source: take.filename, instruction: change, ...(includeReferences ? {} : { includeReferences: false }) },
    ...(pin.imageMode ? { mode: pin.imageMode, model: pin.imageModelId } : {}),
    ...(rulesOn ? {} : { houseRules: false }),
  } : null), [blocked, rendering, change, revision?.id, revision?.contentHash, revision?.finishing?.revision, shot.sceneId, take.filename, includeReferences, pin.imageMode, pin.imageModelId, rulesOn]);

  useEffect(() => {
    if (!input) {
      lastTrigger.current = { workId, input: null, rulesRevision };
      return undefined;
    }
    const immediate = attempt > 0
      && lastTrigger.current.workId === workId
      && lastTrigger.current.input === input
      && lastTrigger.current.rulesRevision === rulesRevision;
    lastTrigger.current = { workId, input, rulesRevision };
    let current = true;
    const run = () => {
      setPreview((prev) => ({ ...prev, status: 'loading', error: null }));
      previewFilmStills(workId, input, { silent: true })
        .then((data) => { if (current) setPreview({ status: 'ready', input, data, error: null }); })
        .catch((error) => { if (current) setPreview({ status: 'error', input, data: null, error: error.message || 'Could not prepare the edit' }); });
    };
    if (immediate) {
      run();
      return () => { current = false; };
    }
    const timer = setTimeout(run, PREVIEW_DELAY_MS);
    return () => { current = false; clearTimeout(timer); };
  }, [workId, input, rulesRevision, attempt]);

  // Only the request on screen can be queued, never one whose settings changed since.
  const current = preview.input === input && input !== null;
  const data = current && preview.status === 'ready' ? preview.data : null;
  const item = data?.shots?.[0] ?? null;
  const skipped = data?.skipped?.[0] ?? null;

  const submit = async () => {
    if (submitting || !item) return;
    setSubmitting(true);
    try {
      const result = await queueFilmStills(workId, input, { silent: true });
      stillJobs?.add(result.jobs);
      toast.success(`Queued the edited still for shot ${shot.sceneId}`);
      onClose();
    } catch (error) {
      if (error.context?.jobs?.length) stillJobs?.add(error.context.jobs);
      setPreview({ status: 'error', input, data: null, error: error.message || 'Could not queue the edit' });
      setSubmitting(false);
    }
  };

  return (
    <section aria-label={`Refine ${take.name}`} className="min-w-0 basis-full space-y-2">
      <RefineForm which="still" id={(suffix) => `${idPrefix}-${suffix}`} instruction={instruction} onInstructionChange={setInstruction} inputRef={inputRef}
        includeReferences={includeReferences} onIncludeReferencesChange={setIncludeReferences}
        referencesNote={includeReferences ? 'Sends this still plus the shot’s references.' : 'Sends only this still with your instruction.'}
        note="Creates a new take. The take in the cut stays." disabled={!item || submitting} onSubmit={submit}
        submitClassName="port-studio-btn port-studio-btn-primary shrink-0 self-start"
        extra={(
          <>
            <RecordRenderPinRow idPrefix={idPrefix} label="Renderer" autoLabel="Image Gen default"
              imageMode={pin.imageMode} imageModelId={pin.imageModelId} onChange={setPin} />
            {blocked && <p className="text-[11px] text-port-text-muted">{blocked}</p>}
            {rendering && <p role="status" className="text-xs text-port-text-muted">A still is already rendering for this shot.</p>}
            {input && !item && !(current && preview.status === 'error') && !skipped && <p role="status" className="text-xs text-port-text-muted">Preparing the request…</p>}
            {item && (
              <p role="status" className="text-xs text-port-text">
                Render 1 still on {modeLabel(data.mode)}{data.model ? ` · ${data.model}` : ''}. {data.estimateUsd === null ? 'No price estimate for this renderer.' : `About ${formatUsd(data.estimateUsd)}.`}
              </p>
            )}
            {skipped && <p role="status" className="text-xs text-port-warning">Skipped: {skipped.reason}.</p>}
            {current && preview.error && (
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <p role="alert" className="text-xs text-port-error">{preview.error}</p>
                <button type="button" className="port-studio-btn" onClick={() => setAttempt((n) => n + 1)}>Retry preview</button>
              </div>
            )}
            {item && (
              <details className="text-xs" open>
                <summary className="cursor-pointer text-[11px] text-port-text-muted pointer-coarse:min-h-11">Sent prompt</summary>
                <div className="mt-1 space-y-1">
                  <SentPromptPanel prompt={item.prompt} sentPrompt={item.sentPrompt} sentNegativePrompt={item.sentNegativePrompt}
                    additions={withoutHouseRules(item.promptAdditions)} asWrittenText="Sent to the renderer exactly as written." />
                </div>
              </details>
            )}
            <HouseRulesToggle on={rulesOn} onChange={setRulesOn} additions={item ? item.promptAdditions ?? [] : null} refused={current && Boolean(preview.error)} />
          </>
        )} />
      <button type="button" className="port-studio-btn" onClick={onClose}>Cancel</button>
    </section>
  );
}
