import { useEffect, useId, useRef, useState } from 'react';
import { Clapperboard, Loader2 } from '../icons';
import toast from '../ui/Toast';
import { extendVideoHistoryItem, getVideoHistoryItem } from '../../services/apiImageVideo.js';
import { falExtendModel } from '../../lib/falVideoModels.js';
import { formatUsd } from '../../lib/formatters.js';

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

/**
 * "Extend this clip" on a video take (#16150): offered only when the clip's recorded model declares an extend
 * endpoint. The director writes the prompt, previews the exact request and price, then sends it; the result
 * arrives as an unselected child take on this shot.
 */
export default function TakeExtend({ projectId, scene, take, busy = false }) {
  const [model, setModel] = useState(null);
  const [open, setOpen] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [plan, setPlan] = useState(null);
  const [working, setWorking] = useState(false);
  const promptId = useId();
  const previewRequest = useRef(0);

  useEffect(() => {
    let live = true;
    clipModel(take.assetId).then((modelId) => { if (live) setModel(falExtendModel(modelId)); });
    return () => { live = false; };
  }, [take.assetId]);

  if (!model) return null;
  const target = { projectId, sceneId: scene.sceneId, takeId: take.takeId };
  const inputKey = JSON.stringify([take.assetId, projectId, scene.sceneId, take.takeId, prompt]);
  const currentPlan = plan?.inputKey === inputKey ? plan : null;
  const call = async (dryRun, requestId = null, input = { assetId: take.assetId, prompt, target }) => {
    setWorking(true);
    const result = await extendVideoHistoryItem(input.assetId, { prompt: input.prompt, dryRun, musicVideo: input.target }, { silent: true }).catch((err) => {
      toast.error(err?.message || 'Could not extend this clip');
      return null;
    });
    if (requestId === null || previewRequest.current === requestId) setWorking(false);
    return result;
  };
  const preview = async (input) => {
    const requestId = ++previewRequest.current;
    const result = await call(true, requestId, input);
    const responseInputKey = JSON.stringify([input.assetId, input.target.projectId, input.target.sceneId, input.target.takeId, input.prompt]);
    if (result && previewRequest.current === requestId) setPlan({ ...result, inputKey: responseInputKey });
  };
  const send = async () => {
    if (!currentPlan || working) return;
    const result = await call(false);
    if (!result) return;
    toast.success('Extending the clip. It arrives here as a new take.');
    setOpen(false);
    setPlan(null);
    setPrompt('');
  };

  if (!open) {
    return (
      <button type="button" disabled={busy} onClick={() => setOpen(true)}
        className="inline-flex items-center gap-0.5 rounded bg-port-border px-1.5 py-0.5 text-[10px] pointer-coarse:min-h-11 min-h-[32px] sm:min-h-0 disabled:opacity-50"
        title={`Continue this clip with ${model.label}. The result is a new take; nothing is selected for you.`}>
        <Clapperboard size={11} aria-hidden="true" /> Extend this clip
      </button>
    );
  }
  return (
    <div className="space-y-1 rounded border border-port-border bg-port-bg p-1 text-[10px]">
      <label htmlFor={promptId} className="block text-port-text-muted">What happens next ({model.label})</label>
      <textarea id={promptId} value={prompt} rows={3} maxLength={20000}
        onChange={(e) => { ++previewRequest.current; setWorking(false); setPrompt(e.target.value); setPlan(null); }}
        className="w-full rounded border border-port-border bg-port-card px-1 py-0.5 text-[11px]" />
      {currentPlan && (
        <div className="space-y-1">
          <p>{currentPlan.seconds}s at {currentPlan.resolution}, about {currentPlan.estimatedCostUsd == null ? 'an unknown price' : formatUsd(currentPlan.estimatedCostUsd)}</p>
          <details>
            <summary className="cursor-pointer">Show full request</summary>
            <pre className="whitespace-pre-wrap break-words">{JSON.stringify(currentPlan.body, null, 2)}</pre>
          </details>
        </div>
      )}
      <div className="flex flex-wrap gap-1">
        <button type="button" disabled={working || !prompt.trim()} onClick={() => preview({ assetId: take.assetId, prompt, target })}
          className="inline-flex items-center gap-0.5 rounded bg-port-border px-1.5 py-0.5 pointer-coarse:min-h-11 min-h-[32px] sm:min-h-0 disabled:opacity-50">
          {working && <Loader2 size={11} className="animate-spin" aria-hidden="true" />} Preview price
        </button>
        <button type="button" disabled={working || !currentPlan} onClick={send}
          className="rounded bg-port-accent/20 px-1.5 py-0.5 text-port-accent pointer-coarse:min-h-11 min-h-[32px] sm:min-h-0 disabled:opacity-50">
          Send for {currentPlan ? (currentPlan.estimatedCostUsd == null ? 'unknown price' : formatUsd(currentPlan.estimatedCostUsd)) : 'preview first'}
        </button>
        <button type="button" onClick={() => { setOpen(false); setPlan(null); }}
          className="rounded bg-port-border px-1.5 py-0.5 pointer-coarse:min-h-11 min-h-[32px] sm:min-h-0">Cancel</button>
      </div>
    </div>
  );
}
