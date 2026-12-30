import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useEffect, useId, useRef, useState } from 'react';
import { Clapperboard, Loader2 } from '../icons';
import toast from '../ui/Toast';
import HouseRulesToggle, { withoutHouseRules } from '../media/HouseRulesToggle.jsx';
import SentPromptPanel from '../media/SentPromptPanel';
import { extendVideoHistoryItem, getVideoHistoryItem } from '../../services/apiImageVideo.js';
import { falExtendModel } from '../../lib/falVideoModels.js';
import { formatUsd } from '../../lib/formatters.js';

const EXTEND_PROMPT_LIMIT = 20000;

// One history lookup per clip: the offer depends on the model the clip was rendered with.
const modelByClip = new Map();
const clipModel = (assetId) => {
  if (!modelByClip.has(assetId)) {
    modelByClip.set(assetId, getVideoHistoryItem(assetId, { silent: true }).then((row) => row?.modelId ?? null).catch(() => {
      modelByClip.delete(assetId);
      return null;
    }));
  }
  return modelByClip.get(assetId);
};

export function useTakeExtendModel(assetId, enabled = true) {
  const [source, setSource] = useState(null);
  useEffect(() => {
    if (!enabled || !assetId) return undefined;
    let live = true;
    clipModel(assetId).then((modelId) => {
      const model = falExtendModel(modelId);
      if (live && model) setSource({ assetId, model });
    });
    return () => { live = false; };
  }, [assetId, enabled]);
  return enabled && source?.assetId === assetId ? source.model : null;
}

const SMALL_TRIGGER = 'inline-flex items-center gap-0.5 rounded bg-port-border px-1.5 py-0.5 text-[10px] pointer-coarse:min-h-11 min-h-[32px] sm:min-h-0 disabled:opacity-50';

/**
 * "Extend this clip" on a video take (#16150): offered only when the clip's recorded model declares an extend
 * endpoint. The director writes the prompt, previews the exact request and price, then sends it; the result
 * arrives as a new take on the same shot, and the take in use does not change.
 *
 * `assetId` is the clip's video history id. The request names its shot as `{ [owner]: target }`: `musicVideo`
 * or `filmShot`, plus `houseRules: false` when the rules are left out.
 */
export default function TakeExtend({
  assetId, owner, target, busy = false, open: openProp, onOpenChange, hideTrigger = false, onQueued,
  triggerClassName = SMALL_TRIGGER, triggerTitle = 'The result is a new take; nothing is selected for you.',
}) {
  const model = useTakeExtendModel(assetId, true);
  const [innerOpen, setInnerOpen] = useState(false);
  const open = openProp ?? innerOpen;
  const setOpen = (next) => {
    if (onOpenChange) onOpenChange(next);
    else setInnerOpen(next);
  };
  const [prompt, setPrompt] = useState('');
  const [direction, setDirection] = useState('after');
  const [rulesOn, setRulesOn] = useState(true);
  const [plan, setPlan] = useState(null);
  const [pending, setPending] = useState(null);
  const working = pending !== null;
  const promptId = useId();
  const previewRequest = useRef(0);

  if (!model) return null;
  const named = { ...target, ...(rulesOn ? {} : { houseRules: false }) };
  const input = { assetId, body: { prompt, [owner]: named, ...(model.bidirectionalExtension ? { direction } : {}) } };
  const inputKey = JSON.stringify(input);
  const promptOverLimit = isTextOverLimit(prompt, EXTEND_PROMPT_LIMIT);
  const currentPlan = plan?.inputKey === inputKey ? plan : null;
  const call = async (reviewed, dryRun, requestId = null, reviewedPlan = null) => {
    setPending(dryRun ? 'preview' : 'submit');
    const body = { ...reviewed.body, dryRun, ...(reviewedPlan ? { reviewedPlan } : {}) };
    const result = await extendVideoHistoryItem(reviewed.assetId, body, { silent: true }).catch((err) => {
      toast.error(err?.message || 'Could not extend this clip');
      return null;
    });
    if (requestId === null || previewRequest.current === requestId) setPending(null);
    return result;
  };
  const invalidatePreview = () => {
    ++previewRequest.current;
    setPending(null);
    setPlan(null);
  };
  const preview = async () => {
    const requestId = ++previewRequest.current;
    const result = await call(input, true, requestId);
    if (result && previewRequest.current === requestId) setPlan({ ...result, inputKey, input });
  };
  const send = async () => {
    if (!currentPlan || working) return;
    const result = await call(currentPlan.input, false, null, currentPlan.reviewedPlan);
    if (!result) return;
    onQueued?.(result);
    toast.success('Extending the clip. It arrives here as a new take.');
    setOpen(false);
    setPlan(null);
    setRulesOn(true);
    setPrompt('');
  };

  if (!open) {
    if (hideTrigger) return null;
    return (
      <button type="button" disabled={busy} onClick={() => setOpen(true)}
        className={triggerClassName}
        title={`Continue this clip with ${model.label}. ${triggerTitle}`}>
        <Clapperboard size={11} aria-hidden="true" /> Extend this clip
      </button>
    );
  }
  return (
    <div className="space-y-1 rounded border border-port-border bg-port-bg p-1 text-[10px]">
      {model.bidirectionalExtension && (
        <label className="block text-port-text-muted">
          Add footage
          <select disabled={pending === 'submit'} value={direction} onChange={(event) => {
            invalidatePreview(); setDirection(event.target.value);
          }} className="ml-1 rounded border border-port-border bg-port-card px-1 py-1 pointer-coarse:min-h-11">
            <option value="before">Before</option>
            <option value="after">After</option>
          </select>
        </label>
      )}
      <label htmlFor={promptId} className="block text-port-text-muted">{input.body.direction === 'before' ? 'What happens before this clip' : 'What happens next'} ({model.label})</label>
      <LimitedTextarea id={promptId} disabled={pending === 'submit'} value={prompt} rows={3} limit={EXTEND_PROMPT_LIMIT}
        onChange={(e) => { invalidatePreview(); setPrompt(e.target.value); }}
        className="w-full rounded border border-port-border bg-port-card px-1 py-0.5 text-[11px]" />
      {currentPlan && (
        <div className="space-y-1">
          <p>{currentPlan.seconds}s at {currentPlan.resolution}, about {currentPlan.estimatedCostUsd == null ? 'an unknown price' : formatUsd(currentPlan.estimatedCostUsd)}</p>
          {currentPlan.promptAdditions && <SentPromptPanel prompt={prompt} sentPrompt={currentPlan.body.prompt} additions={withoutHouseRules(currentPlan.promptAdditions)} />}
          <details>
            <summary className="cursor-pointer">Show full request</summary>
            <pre className="whitespace-pre-wrap break-words">{JSON.stringify(currentPlan.body, null, 2)}</pre>
          </details>
        </div>
      )}
      <HouseRulesToggle on={rulesOn} onChange={(next) => { invalidatePreview(); setRulesOn(next); }} disabled={pending === 'submit'}
        additions={currentPlan ? currentPlan.promptAdditions ?? [] : null} />
      <div className="flex flex-wrap gap-1">
        <button type="button" disabled={working || !prompt.trim() || promptOverLimit} onClick={preview}
          className="inline-flex items-center gap-0.5 rounded bg-port-border px-1.5 py-0.5 pointer-coarse:min-h-11 min-h-[32px] sm:min-h-0 disabled:opacity-50">
          {working && <Loader2 size={11} className="animate-spin" aria-hidden="true" />} Preview price
        </button>
        <button type="button" disabled={working || !currentPlan || promptOverLimit} onClick={send}
          className="port-studio-btn port-btn-tint rounded px-1.5 py-0.5 pointer-coarse:min-h-11 min-h-[32px] sm:min-h-0 disabled:opacity-50">
          Send for {currentPlan ? (currentPlan.estimatedCostUsd == null ? 'unknown price' : formatUsd(currentPlan.estimatedCostUsd)) : 'preview first'}
        </button>
        <button type="button" disabled={pending === 'submit'} onClick={() => { invalidatePreview(); setOpen(false); }}
          className="rounded bg-port-border px-1.5 py-0.5 pointer-coarse:min-h-11 min-h-[32px] sm:min-h-0">Cancel</button>
      </div>
    </div>
  );
}
