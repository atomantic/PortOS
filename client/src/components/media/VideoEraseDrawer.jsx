/**
 * Video Object Eraser / Inpaint drawer — paint a mask (or place keypoints / enter
 * a prompt) on a clip frame and submit to fal.ai VOID Video Inpainting or Bria
 * Video Eraser without modifying the original clip.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { DEFAULT_ERASE_METHOD } from '../../../../server/lib/video/videoGenRequestFields.js';
import { formatUsd } from '../../lib/formatters';
import { Link } from '../../lib/router/index.js';
import { eraseVideo, getVideoErasePlan } from '../../services/apiImageVideo';
import { Loader2 } from '../icons';
import useMounted from '../../hooks/useMounted';
import Drawer from '../Drawer';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import DraftNumber from '../ui/DraftNumber';
import toast from '../ui/Toast';
import SentPromptPanel from './SentPromptPanel';
import VideoMaskPainter from './VideoMaskPainter';

const PLAN_DEBOUNCE_MS = 250;

export default function VideoEraseDrawer({
  item, onClose, onQueued, musicVideo = null,
}) {
  const mountedRef = useMounted();
  const open = Boolean(item);
  const itemId = item?.id ?? null;
  const videoSrc = item?.filename ? `/data/videos/${encodeURIComponent(item.filename)}` : null;

  const painterRef = useRef(null);
  const [method, setMethod] = useState(DEFAULT_ERASE_METHOD);
  const [hasMask, setHasMask] = useState(false);
  const [keypoints, setKeypoints] = useState([]);
  const [prompt, setPrompt] = useState('');
  const [maskPrompt, setMaskPrompt] = useState('');
  const [startSec, setStartSec] = useState('');
  const [endSec, setEndSec] = useState('');
  const [compositeMaskOnly, setCompositeMaskOnly] = useState(true);
  const [featherPx, setFeatherPx] = useState(6);
  const [enablePass2Refinement, setEnablePass2Refinement] = useState(true);
  const [selectOnComplete, setSelectOnComplete] = useState(false);

  const [plan, setPlan] = useState(null);
  const [planLoading, setPlanLoading] = useState(false);
  const [planError, setPlanError] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [confirmingClose, setConfirmingClose] = useState(false);

  useEffect(() => {
    if (!open) return;
    setMethod(DEFAULT_ERASE_METHOD);
    setHasMask(false);
    setKeypoints([]);
    setPrompt('');
    setMaskPrompt('');
    setStartSec('');
    setEndSec('');
    setCompositeMaskOnly(true);
    setFeatherPx(6);
    setEnablePass2Refinement(true);
    setSelectOnComplete(false);
    setPlan(null);
    setPlanError(null);
    setConfirmingClose(false);
  }, [open, itemId]);

  const hasKeypoints = keypoints.length > 0;

  useEffect(() => {
    if (!open || !itemId) return undefined;
    let active = true;
    const controller = new AbortController();
    // Hold submit while the (debounced) estimate is stale.
    setPlanLoading(true);
    setPlanError(null);
    // Each plan read spawns ffprobe on the server: wait out typing in the range
    // fields, and abort a superseded read so probes never pile up.
    const timer = setTimeout(() => {
      getVideoErasePlan(itemId, {
        method,
        startSec: startSec === '' ? undefined : startSec,
        endSec: endSec === '' ? undefined : endSec,
        hasMask,
        hasKeypoints,
        enablePass2Refinement,
        signal: controller.signal,
      }).then((res) => {
        if (!active) return;
        setPlan(res?.plan ?? null);
      }).catch((err) => {
        if (!active) return;
        setPlan(null);
        setPlanError(err?.message || 'Could not check video erase plan');
      }).finally(() => {
        if (active) setPlanLoading(false);
      });
    }, PLAN_DEBOUNCE_MS);
    return () => {
      active = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, itemId, method, startSec, endSec, hasMask, hasKeypoints, enablePass2Refinement]);

  const hasTarget = method === 'fal-bria'
    ? (hasMask || hasKeypoints || prompt.trim().length > 0)
    : (hasMask || maskPrompt.trim().length > 0);
  const blocked = Boolean(plan?.blocker) || Boolean(planError) || planLoading || !plan?.ready;

  const handleSubmit = useCallback(async () => {
    if (!itemId || submitting || blocked || !hasTarget) return;
    const maskDataUrl = hasMask ? painterRef.current?.exportMaskDataUrl() : null;
    const submittedKeypoints = method === 'fal-bria' && !maskDataUrl ? keypoints : [];
    setSubmitting(true);
    const toastId = toast.loading(`Queueing ${method === 'fal-bria' ? 'Bria Video Eraser' : 'VOID Video Inpainting'}…`);
    let failed = false;
    const result = await eraseVideo(itemId, {
      method,
      prompt: prompt.trim() || undefined,
      maskPrompt: !maskDataUrl && maskPrompt.trim() ? maskPrompt.trim() : undefined,
      maskDataUrl: maskDataUrl || undefined,
      keypoints: submittedKeypoints.length > 0 ? submittedKeypoints : undefined,
      startSec: startSec === '' ? undefined : Number(startSec),
      endSec: endSec === '' ? undefined : Number(endSec),
      compositeMaskOnly: Boolean(compositeMaskOnly && maskDataUrl),
      featherPx,
      enablePass2Refinement,
      ...(musicVideo?.projectId ? {
        musicVideoProjectId: musicVideo.projectId,
        sceneId: musicVideo.sceneId,
        selectOnComplete,
      } : {}),
      silent: true,
    }).catch((err) => {
      failed = true;
      toast.error(err?.message || 'Could not queue video erase', { id: toastId });
      return null;
    });
    if (mountedRef.current) setSubmitting(false);
    if (result?.job) {
      onQueued?.(result.job);
      toast.success('Erase job queued — watch progress in the queue', { id: toastId });
      onClose();
    } else if (!failed) {
      toast.dismiss(toastId);
    }
  }, [
    itemId, submitting, blocked, hasTarget, hasMask, method, keypoints, prompt, maskPrompt,
    startSec, endSec, compositeMaskOnly, featherPx, enablePass2Refinement, musicVideo, selectOnComplete,
    onQueued, onClose, mountedRef,
  ]);

  // Escape, the backdrop and Cancel all land here: painted work is not
  // discarded without asking.
  const requestClose = useCallback(() => {
    if (hasMask || hasKeypoints) setConfirmingClose(true);
    else onClose();
  }, [hasMask, hasKeypoints, onClose]);

  return (
    <Drawer open={open} onClose={requestClose} title="Erase object from video" size="lg">
      <div className="space-y-4">
        {confirmingClose && (
          <InlineConfirmRow
            question="Discard the painted mask and keypoints?"
            confirmText="Discard"
            cancelText="Keep editing"
            autoFocus
            onConfirm={onClose}
            onCancel={() => setConfirmingClose(false)}
          />
        )}
        <fieldset className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <legend className="text-xs font-medium text-gray-400 mb-1">Eraser model</legend>
          <label
            htmlFor="erase-method-fal-void"
            className="flex items-start gap-2 p-2.5 border border-port-border rounded cursor-pointer hover:border-port-accent/60"
          >
            <input
              type="radio"
              id="erase-method-fal-void"
              name="erase-method"
              value="fal-void"
              checked={method === 'fal-void'}
              onChange={() => setMethod('fal-void')}
              className="mt-0.5"
            />
            <span>
              <span className="block text-sm text-white">VOID Video Inpainting (fal.ai)</span>
              <span className="block text-[11px] text-gray-400">
                ~$0.05–$0.15/clip, up to 197 frames (~8s). Removes object & shadows via painted mask or text.
              </span>
            </span>
          </label>

          <label
            htmlFor="erase-method-fal-bria"
            className="flex items-start gap-2 p-2.5 border border-port-border rounded cursor-pointer hover:border-port-accent/60"
          >
            <input
              type="radio"
              id="erase-method-fal-bria"
              name="erase-method"
              value="fal-bria"
              checked={method === 'fal-bria'}
              onChange={() => setMethod('fal-bria')}
              className="mt-0.5"
            />
            <span>
              <span className="block text-sm text-white">Bria Video Eraser (fal.ai)</span>
              <span className="block text-[11px] text-gray-400">
                ~$0.14/s, up to 5s window. Mask, +/− keypoints, or object name.
              </span>
            </span>
          </label>
        </fieldset>

        {videoSrc && (
          <VideoMaskPainter
            ref={painterRef}
            videoSrc={videoSrc}
            fps={item?.fps || plan?.source?.fps || 24}
            allowKeypoints={method === 'fal-bria'}
            onMaskChange={setHasMask}
            onKeypointsChange={setKeypoints}
            onSetStartSec={(s) => setStartSec(String(s))}
            onSetEndSec={(s) => setEndSec(String(s))}
          />
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label htmlFor="erase-start-sec" className="block text-xs text-gray-400 mb-1">
              Start time (s, optional)
            </label>
            <input
              id="erase-start-sec"
              type="number"
              min={0}
              step="0.05"
              placeholder="0.00 (full clip)"
              value={startSec}
              onChange={(e) => setStartSec(e.target.value)}
              className="w-full px-2.5 py-1.5 text-xs bg-port-bg border border-port-border rounded text-white"
            />
          </div>
          <div>
            <label htmlFor="erase-end-sec" className="block text-xs text-gray-400 mb-1">
              End time (s, optional)
            </label>
            <input
              id="erase-end-sec"
              type="number"
              min={0}
              step="0.05"
              placeholder={plan?.source?.durationSec ? `${plan.source.durationSec.toFixed(2)} (end)` : 'End of clip'}
              value={endSec}
              onChange={(e) => setEndSec(e.target.value)}
              className="w-full px-2.5 py-1.5 text-xs bg-port-bg border border-port-border rounded text-white"
            />
          </div>
        </div>

        <div className="space-y-2.5">
          {method === 'fal-void' && !hasMask && (
            <div>
              <label htmlFor="erase-mask-prompt" className="block text-xs text-gray-400 mb-1">
                Object to erase (SAM-3 auto-mask, used when no mask is painted)
              </label>
              <input
                id="erase-mask-prompt"
                type="text"
                placeholder="e.g. boom mic entering frame on the left"
                value={maskPrompt}
                onChange={(e) => setMaskPrompt(e.target.value)}
                className="w-full px-2.5 py-1.5 text-xs bg-port-bg border border-port-border rounded text-white"
              />
            </div>
          )}

          <div>
            <label htmlFor="erase-scene-prompt" className="block text-xs text-gray-400 mb-1">
              {method === 'fal-bria'
                ? 'Object to erase (used only if no mask or keypoints are set)'
                : 'Clean background description (optional — guides VOID inpainting)'}
            </label>
            <input
              id="erase-scene-prompt"
              type="text"
              placeholder={method === 'fal-bria'
                ? 'e.g. microphone'
                : 'e.g. brick wall and empty sidewalk continuing smoothly behind the subject'}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              className="w-full px-2.5 py-1.5 text-xs bg-port-bg border border-port-border rounded text-white"
            />
            {method === 'fal-void' && !prompt.trim() && plan?.emptyPrompt && (
              <div className="mt-1.5 text-[11px]">
                <p className="mb-1 text-port-text-muted">If empty, PortOS sends:</p>
                <SentPromptPanel sentPrompt={plan.emptyPrompt.sentPrompt} additions={plan.emptyPrompt.promptAdditions} initiallyExpanded />
              </div>
            )}
          </div>
        </div>

        <div className="space-y-2 border-t border-port-border pt-3 text-xs text-gray-300">
          <div className="flex flex-wrap items-center gap-3">
            <label htmlFor="erase-composite-mask" className="flex items-center gap-2 cursor-pointer">
              <input
                id="erase-composite-mask"
                type="checkbox"
                checked={compositeMaskOnly}
                disabled={!hasMask}
                onChange={(e) => setCompositeMaskOnly(e.target.checked)}
              />
              <span>Keep pixels outside painted mask untouched (feathered composite)</span>
            </label>
            {hasMask && compositeMaskOnly && (
              <div className="flex items-center gap-1.5 text-gray-400">
                <label htmlFor="erase-feather-px">Feather</label>
                <DraftNumber value={featherPx} min={0} max={32} integer onCommit={setFeatherPx}>
                  {(field) => (
                    <input
                      id="erase-feather-px"
                      type="number"
                      step={1}
                      {...field}
                      className="w-16 px-1.5 py-0.5 text-xs bg-port-bg border border-port-border rounded text-white"
                    />
                  )}
                </DraftNumber>
                <span>px</span>
              </div>
            )}
          </div>

          {method === 'fal-void' && (
            <label htmlFor="erase-pass2" className="flex items-center gap-2 cursor-pointer">
              <input
                id="erase-pass2"
                type="checkbox"
                checked={enablePass2Refinement}
                onChange={(e) => setEnablePass2Refinement(e.target.checked)}
              />
              <span>Enable Pass 2 temporal refinement (+$0.05, cleaner motion)</span>
            </label>
          )}

          {musicVideo?.projectId && (
            <label htmlFor="erase-select-complete" className="flex items-center gap-2 cursor-pointer">
              <input
                id="erase-select-complete"
                type="checkbox"
                checked={selectOnComplete}
                onChange={(e) => setSelectOnComplete(e.target.checked)}
              />
              <span>Automatically select erased take when finished (otherwise saves as a candidate take to compare)</span>
            </label>
          )}
        </div>

        <div className="p-2.5 rounded border border-port-border bg-port-bg/60 text-xs space-y-1">
          {planLoading && <p className="text-gray-400">Checking clip geometry and cost estimate…</p>}
          {planError && <p role="alert" className="text-port-error">{planError}</p>}
          {!planLoading && plan && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 text-gray-300">
                <span>
                  {plan.source.width}×{plan.source.height} · window {plan.segment.startSec.toFixed(2)}s–{plan.segment.endSec?.toFixed(2)}s ({plan.segment.frameCount} frames)
                </span>
                <span className="font-medium text-white">
                  Est. {plan.estimatedCostUsd != null ? formatUsd(plan.estimatedCostUsd) : '—'}
                </span>
              </div>
              <p className="text-[11px] text-gray-500">Endpoint: {plan.falModelId}</p>
              {plan.blocker && (
                <p role="alert" className="text-port-warning pt-1">
                  {plan.blocker.message}{' '}
                  {plan.blocker.code === 'FAL_NOT_CONFIGURED' && (
                    <Link to="/settings/credentials" className="underline text-port-accent">
                      Open Settings → Credentials
                    </Link>
                  )}
                </p>
              )}
            </>
          )}
          {!hasTarget && (
            <p className="text-[11px] text-gray-400">
              Paint over the object on the preview frame{method === 'fal-bria' ? ', place keypoints, or type an object name' : ' or enter an auto-mask description'} to enable submit.
            </p>
          )}
        </div>

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={requestClose}
            className="px-3 py-1.5 text-xs rounded border border-port-border text-gray-300 hover:text-white"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSubmit}
            disabled={submitting || blocked || !hasTarget}
            className="port-studio-btn port-studio-btn-primary flex gap-1.5"
          >
            {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {method === 'fal-bria' ? 'Start Bria erase' : 'Start VOID erase'}
          </button>
        </div>
      </div>
    </Drawer>
  );
}
