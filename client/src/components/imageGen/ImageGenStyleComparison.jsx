import { useRef, useState } from 'react';
import { useMediaJobSse } from '../../hooks/useMediaJobSse';
import useMounted from '../../hooks/useMounted';
import { Link } from '../../lib/router/index.js';
import { previewImagePrompt } from '../../services/apiImageVideo.js';
import ModelInputPreview from '../media/ModelInputPreview';
import StylePresetPicker from '../media/StylePresetPicker';

const MAX_STYLES = 3;
const actionClass = 'min-h-[44px] rounded-lg border border-port-border px-3 text-sm hover:bg-port-border/30 disabled:opacity-50';

export default function ImageGenStyleComparison({ id, block, buildPlan, submitImage, onClose }) {
  const [presets, setPresets] = useState([]);
  const [plan, setPlan] = useState(null);
  const mounted = useMounted();
  const submitted = useRef(false);
  // Each tile owns a separate stream, independent of Generate and its Cancel target.
  const { start: startFirst } = useMediaJobSse('image');
  const { start: startSecond } = useMediaJobSse('image');
  const { start: startThird } = useMediaJobSse('image');
  const runners = [startFirst, startSecond, startThird];

  const updateVariant = (planId, variantId, changes) => {
    if (!mounted.current) return;
    setPlan((current) => current?.id === planId ? {
      ...current,
      variants: current.variants.map((variant) => variant.id === variantId ? { ...variant, ...changes } : variant),
    } : current);
  };

  const addPreset = (preset) => {
    if (!preset) return;
    setPresets((selected) => selected.length >= MAX_STYLES || selected.some(({ id }) => id === preset.id)
      ? selected : [...selected, preset]);
  };

  const review = () => {
    if (block.disabled || presets.length < 2) return;
    const snapshot = { ...buildPlan(presets), id: Symbol() };
    setPlan(snapshot);
    for (const { id: variantId, payload } of snapshot.variants) {
      previewImagePrompt(payload, { silent: true }).then((preview) => {
        if (typeof preview?.sentPrompt !== 'string') throw new Error('The server did not return an exact prompt.');
        updateVariant(snapshot.id, variantId, { preview });
      }).catch((error) => {
        updateVariant(snapshot.id, variantId, { previewError: error.message || 'Could not preview this style.' });
      });
    }
  };

  const canQueue = plan?.variants.every(({ preview }) => Boolean(preview));
  const confirm = () => {
    if (!canQueue || submitted.current) return;
    submitted.current = true;
    setPlan({ ...plan, submitted: true });
    plan.variants.forEach(({ id: variantId, payload }, index) => {
      runners[index](() => submitImage(payload), {
        onAcknowledged: () => updateVariant(plan.id, variantId, { status: 'Queued' }),
        onStarted: () => updateVariant(plan.id, variantId, { status: 'Rendering' }),
      }).then((result) => {
        if (!result?.path) throw new Error('The image job finished without a result.');
        updateVariant(plan.id, variantId, { result });
      }).catch((error) => {
        updateVariant(plan.id, variantId, { error: error.message || 'Could not render this style.' });
      });
    });
  };

  return (
    <section id={id} aria-labelledby={`${id}-heading`} className="min-w-0 space-y-3 rounded-xl border border-port-border bg-port-card p-3 sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={`${id}-heading`} className="font-medium text-port-text">Style comparison</h2>
        <button type="button" onClick={onClose} className={actionClass}>Close comparison</button>
      </div>
      {plan ? (
        <>
          <p className="break-words text-sm text-port-text-muted">
            {plan.modelName} · {plan.variants[0].payload.width} × {plan.variants[0].payload.height} · Seed {plan.seed} · {plan.variants.length} image jobs
          </p>
          <div className="grid min-w-0 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {plan.variants.map((variant) => (
              <article key={variant.id} aria-label={variant.label} className="min-w-0 space-y-2 rounded-lg border border-port-border p-3">
                <h3 className="break-words text-sm font-semibold text-port-text">{variant.label}</h3>
                {variant.result && (
                  <img src={variant.result.path} alt={`${variant.label} result`} decoding="async" className="aspect-square w-full rounded-lg bg-port-bg object-contain" />
                )}
                {variant.error && <p role="alert" className="break-words text-sm text-port-error">{variant.error}</p>}
                {plan.submitted && !variant.result && !variant.error && (
                  <p role="status" className="text-xs text-port-text-muted">{variant.status || 'Submitting…'}</p>
                )}
                {!variant.preview && !variant.previewError && (
                  <p role="status" className="text-xs text-port-text-muted">Preparing exact prompt…</p>
                )}
                <ModelInputPreview
                  prompt={plan.prompt}
                  preview={{ preview: variant.preview, error: variant.previewError }}
                  alwaysShowFull
                  initiallyExpanded
                />
              </article>
            ))}
          </div>
          {plan.submitted ? (
            <Link to="/media/history" className="inline-flex min-h-[44px] items-center text-sm text-port-accent hover:underline">Open Media History</Link>
          ) : (
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => setPlan(null)} className={actionClass}>Back to presets</button>
              <button type="button" onClick={confirm} disabled={!canQueue} className={actionClass}>Queue {plan.variants.length} image jobs</button>
            </div>
          )}
        </>
      ) : (
        <>
          <p className="text-sm text-port-text-muted">Choose two or three presets. Each uses the same prompt, seed and render settings.</p>
          <StylePresetPicker
            label="Add comparison preset"
            placeholder="Select a preset"
            onChange={addPreset}
            disabled={presets.length >= MAX_STYLES}
            excludedIds={presets.map(({ id }) => id)}
          />
          <ul className="flex flex-wrap gap-2">
            {presets.map((preset) => (
              <li key={preset.id}>
                <button type="button" onClick={() => setPresets((selected) => selected.filter(({ id }) => id !== preset.id))}
                  aria-label={`Remove ${preset.label}`} className={actionClass}>{preset.label} ×</button>
              </li>
            ))}
          </ul>
          {block.reason && <p role="status" className="text-sm text-port-warning">{block.reason}</p>}
          <button type="button" onClick={review} disabled={block.disabled || presets.length < 2} className={actionClass}>Review {presets.length} image jobs</button>
        </>
      )}
    </section>
  );
}
