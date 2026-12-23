import MediaImage from '../../MediaImage.jsx';
import { castSetsInspectionInputs, currentCastSetsInspection, castSetsImageAccepted } from '../../../../../server/lib/musicVideo/musicVideoCastSetsInspection.js';
import { Link, useLocation } from '../../../lib/router/index.js';
import { RotateCcw, Wand2 } from '../../icons';
import useMediaJobProgress from '../../../hooks/useMediaJobProgress';
import { detailTabPath, libraryById } from '../../../lib/creativeLibraries';
import { formatCount } from '../../../lib/formatters';
import { dependentCount, pinnedLabel } from './castAndSetsRegenerate.js';
import { normalizeImage } from '../../media/normalize.js';
import { copyToClipboard } from '../../../lib/clipboard.js';
import CastAndSetsItemActions from './CastAndSetsItemActions.jsx';

const imageSource = ({ kind, filename }) => `/data/${kind === 'template' ? 'templates' : kind === 'image-ref' ? 'image-refs' : 'images'}/${encodeURIComponent(filename)}`;
// Uploaded references and shipped templates use their own key prefixes so
// same-named gallery images cannot take their preview route (usePreviewRoute).
export const castAndSetsPreviewKey = ({ kind, filename }) => `${kind === 'template' ? 'template' : kind === 'image-ref' ? 'image-ref' : 'image'}:${filename}`;

function previewItem(ref, prompt) {
  const item = normalizeImage({ filename: ref.filename, path: imageSource(ref), prompt });
  return ref.kind !== 'image' ? { ...item, key: castAndSetsPreviewKey(ref) } : item;
}

// Submitted inputs once the job is recorded, else what the plan will send.
function cardReferences(item, stage) {
  const image = stage.images?.[item.key] || {};
  if (typeof image.submittedPrompt === 'string') return image.submittedReferences || [];
  return [
    ...(item.refTemplates || []).map((filename) => ({ kind: 'template', filename })),
    ...(item.refKeys || []).flatMap((key) => stage.images?.[key]?.imageId
      ? [{ kind: 'image', filename: stage.images[key].imageId }] : []),
    ...(item.refImages || []).map((filename) => ({ kind: 'image', filename })),
  ];
}

/**
 * Lightbox items for every image the check-in shows: each generated reference
 * and the inputs it was (or will be) conditioned on. Taps open these in the
 * page's MediaPreview instead of navigating to the raw file, which strands a
 * Home Screen app with no back control.
 */
export function castAndSetsPreviewItems(stage) {
  if (!stage) return [];
  const items = [];
  for (const item of Object.values(stage.plan || {})) {
    const image = stage.images?.[item.key] || {};
    const label = item.label || item.key;
    if (image.imageId) items.push(previewItem({ kind: 'image', filename: image.imageId }, image.submittedPrompt || item.prompt || label));
    for (const ref of cardReferences(item, stage)) if (ref?.filename) items.push(previewItem(ref, `${label} input`));
  }
  return items;
}

// The Casting record a character card was built from, matched the way the
// server's plan matches subjects: by form subject, protagonist or cast name.
function castingIdFor(item, stage, subjects) {
  const characters = subjects.filter((s) => s?.kind === 'character' && s.ingredientId);
  const subject = item.kind === 'form' ? characters.find((s) => s.id === item.subjectId)
    : item.kind === 'cast' ? characters.find((s) => s.name === item.label)
    : item.kind === 'character' ? characters.find((s) => s.role === 'protagonist')
      || characters.find((s) => s.name === stage.direction?.protagonist?.name)
    : null;
  return subject?.ingredientId || null;
}

function ReviseLookLink({ ingredientId }) {
  const { pathname, search } = useLocation();
  const to = `${detailTabPath(libraryById('casting'), ingredientId, 'design')}?${new URLSearchParams({ returnTo: `${pathname}${search}` })}`;
  return <Link to={to} className="inline-flex min-h-11 items-center gap-1 text-xs text-port-accent">
    <Wand2 size={12} aria-hidden="true" /> Revise look</Link>;
}

function visionHeadline(inspection) {
  if (inspection?.verdict === 'pass') return 'Vision: matches saved prompt';
  if (inspection?.verdict === 'mismatch' && inspection.lookalikes?.length) return 'Vision: looks like another cast member';
  if (inspection?.verdict === 'mismatch') return inspection.checks?.some((c) => c.id === 'render-quality' && c.status === 'fail') ? 'Vision: rendering defect' : 'Vision: prompt mismatch';
  if (inspection?.verdict === 'pending') return 'Vision: inspecting image…';
  return 'Vision: not checked';
}

function ReferenceCard({ item, stage, onOpenPreview, actions, subjects, olderLook, onAcknowledgeImage, onReinspectImage, busy }) {
  const image = stage.images?.[item.key] || {};
  const feedbackStale = stage.feedbackRenderPlan?.keys?.includes(item.key);
  // Old images remain visible during regeneration, but only a persisted done
  // record can bypass the new job's subscription.
  const live = useMediaJobProgress(image.status === 'queued' ? image.jobId : null);
  const finishing = image.status === 'queued' && live.status === 'completed';
  const completedFilename = finishing ? live.filename : null;
  const filename = completedFilename || image.imageId;
  const previous = !!filename && image.status !== 'done' && !completedFilename;
  const currentImage = live.status === 'running' && typeof live.currentImage === 'string' && live.currentImage.startsWith('data:image/') ? live.currentImage : null;
  const retained = image.status === 'done' && image.submittedRevision < stage.revision;
  const waiting = (item.deps || []).filter((key) => stage.images?.[key]?.status !== 'done')
    .map((key) => stage.plan?.[key]?.label || key);
  const error = image.error || (image.status === 'queued' ? live.error : null);
  let status = 'Waiting';
  if (feedbackStale) status = 'Out of date — not rendered';
  else if (image.status === 'done') status = 'Complete';
  else if (image.status === 'failed' || live.status === 'failed') status = 'Failed';
  else if (live.status === 'canceled') status = 'Canceled';
  else if (finishing) status = 'Saving result';
  else if (live.status === 'running') status = 'Rendering';
  else if (stage.interrupted) status = 'Interrupted';
  else if (image.status === 'queued') status = image.jobId ? 'Queued' : 'Preparing';
  else if (stage.status === 'failed') status = 'Waiting for resume';
  else if (error) status = 'Waiting to retry';
  else if (waiting.length) status = `Waiting for ${waiting.join(', ')}`;

  const inspection = currentCastSetsInspection(stage, item.key);
  const accepted = castSetsImageAccepted(stage, item.key);
  // Vision that never answered (provider down, incomplete reply) can be asked again;
  // a sheet in review can also accept the image as it is, once vision has answered.
  const canRetryVision = !!onReinspectImage && ['review', 'approved'].includes(stage.status) && !['pass', 'mismatch'].includes(inspection?.verdict);
  const canAccept = !accepted && stage.status === 'review' && !!onAcknowledgeImage && inspection?.verdict !== 'pending';
  const submitted = typeof image.submittedPrompt === 'string';
  const references = cardReferences(item, stage);
  const castingId = castingIdFor(item, stage, subjects);
  const src = filename ? imageSource({ kind: 'image', filename }) : null;
  return (
    <article className="min-w-0 rounded border border-port-border bg-port-bg p-2 space-y-2" aria-label={item.label || item.key}>
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-1">
        <h4 className="text-xs font-medium break-words [overflow-wrap:anywhere]">{item.label || item.key}</h4>
        <span className="text-[11px] text-port-text-muted break-words" role="status">{status}</span>
      </div>
      {pinnedLabel(image) && <p className="w-fit rounded border border-port-border px-1.5 py-0.5 text-[11px] text-port-text-muted">{pinnedLabel(image)}</p>}
      {currentImage && <figure className="space-y-1">
        <img src={currentImage} alt={`${item.label || item.key} — in-progress render`} className="w-full max-h-64 rounded object-contain" />
        <figcaption className="text-[11px] text-port-text-muted">In-progress preview</figcaption>
      </figure>}
      {src && (
        <figure className="space-y-1">
          <button type="button" onClick={() => onOpenPreview?.(castAndSetsPreviewKey({ kind: 'image', filename }))}
            aria-label={`Preview ${item.label || item.key}`} className="port-hit-target-24 block w-full pointer-coarse:min-h-11 pointer-coarse:min-w-11 rounded focus-visible:outline focus-visible:outline-port-accent">
            <MediaImage thumbnail src={src} alt={`${item.label || item.key} — ${previous ? 'previous revision' : 'generated reference'}`}
              className={`w-full ${currentImage ? 'max-h-24' : 'max-h-64'} rounded object-contain`} loading="lazy" />
          </button>
          {(previous || retained) && <figcaption className="text-[11px] text-port-text-muted">{feedbackStale ? 'Previous revision — rendering has not started' : previous ? 'Previous revision — replacement pending' : `Retained from revision ${formatCount(image.submittedRevision)}`}</figcaption>}
        </figure>
      )}
      {image.status === 'done' && (
        <div className="rounded border border-port-border p-2 text-xs space-y-1" role="status">
          <p className={inspection?.verdict === 'pass' ? 'text-port-success' : 'text-port-warning'}>{visionHeadline(inspection)}</p>
          {inspection?.discrepancy && <p className="break-words">{inspection.discrepancy}</p>}
          {accepted && inspection?.verdict !== 'pass' && <p>{inspection?.verdict === 'mismatch' ? 'You accepted it anyway.' : 'You accepted it unchecked.'}</p>}
          {(canRetryVision || canAccept) && (
            <div className="flex flex-wrap gap-2">
              {canRetryVision && (
                <button type="button" disabled={busy} title="Ask the vision reviewer to check this image again"
                  className="flex min-h-[44px] items-center gap-1 rounded border border-port-border px-2 text-port-accent disabled:opacity-50 pointer-fine:sm:min-h-0 sm:py-1"
                  onClick={() => onReinspectImage(item.key)}>
                  <RotateCcw size={12} aria-hidden="true" /> Retry vision
                </button>
              )}
              {canAccept && (
                <button type="button" disabled={busy} title="Approve with this image as it is"
                  className="min-h-[44px] rounded border border-port-border px-2 text-port-accent disabled:opacity-50 pointer-fine:sm:min-h-0 sm:py-1"
                  onClick={() => onAcknowledgeImage({ inputs: castSetsInspectionInputs(stage, item.key), inspectionId: inspection?.id || null })}>
                  {inspection?.verdict === 'mismatch' ? 'Accept anyway' : 'Accept unchecked'}
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {olderLook && <p className="text-[11px] text-port-warning">Older look: Casting changed since this was rendered. Regenerate to use the new look.</p>}
      {error && <p role="alert" className="text-xs text-port-error break-words [overflow-wrap:anywhere]">{error}</p>}
      {live.status === 'running' && <progress aria-label={`${item.label || item.key} rendering progress`} className="w-full" max={1} value={Math.max(0, Math.min(1, live.progress || 0))} />}
      {live.status === 'running' && live.statusMsg && <p className="text-[11px] text-port-text-muted break-words">{live.statusMsg}</p>}
      <details className="min-w-0 text-xs">
        <summary className="cursor-pointer min-h-[44px] pointer-fine:sm:min-h-0 py-1 text-port-accent">{submitted ? 'Submitted prompt' : 'Planned prompt'}</summary>
        {!submitted && <p className="text-[11px] text-port-text-muted">The submitted prompt has not been recorded. Style instructions may be added when queued.</p>}
        <p className="mt-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{submitted ? image.submittedPrompt : item.prompt || 'No planned prompt recorded.'}</p>
        {image.submittedPromptTruncated && <p className="mt-1 text-port-warning">The recorded prompt is truncated.</p>}
        {image.submittedReferencesTruncated && <p className="mt-1 text-port-warning">Only the first {formatCount(16)} image inputs are recorded.</p>}
        {references.length > 0 && (
          <div className="mt-2 space-y-1">
            <p className="text-port-text-muted">{submitted ? 'Submitted image inputs' : 'Planned image inputs'}</p>
            <div className="flex flex-wrap gap-2">
              {references.map((ref, index) => (
                <button type="button" key={`${ref.kind}:${ref.filename}:${index}`} onClick={() => onOpenPreview?.(castAndSetsPreviewKey(ref))}
                  aria-label={`${item.label || item.key} input: ${ref.filename}`} title={ref.filename}
                  className="port-hit-target-24 min-w-0 w-16 pointer-coarse:min-h-11 pointer-coarse:min-w-11 rounded focus-visible:outline focus-visible:outline-port-accent">
                  <MediaImage thumbnail src={imageSource(ref)} alt={`${item.label || item.key} input: ${ref.filename}`} className="h-16 w-16 rounded object-contain" loading="lazy" />
                </button>
              ))}
            </div>
          </div>
        )}
      </details>
      {castingId && <ReviseLookLink ingredientId={castingId} />}
      {actions && <CastAndSetsItemActions key={actions.projectId} item={item} image={image} direction={stage.direction} revision={stage.revision} dependents={dependentCount(stage, item.key)} {...actions} />}
    </article>
  );
}

/**
 * Each finished card says what vision found; an unchecked one offers Retry vision
 * (`onReinspectImage(key)`) and, while the sheet is in review, Accept
 * (`onAcknowledgeImage`). `actions` ({ busy, onRegenerate, onEdit }) adds each card's Regenerate / Edit /
 * Remove; the check-in passes it only while the stage is idle.
 */
export default function CastAndSetsReferenceProgress({ stage, onOpenPreview, actions = null, subjects = [], olderLookKeys = [], onAcknowledgeImage, onReinspectImage = null, busy }) {
  const items = Object.values(stage.plan || {});
  if (!items.length) return null;
  const lookalike = stage.lookalikeCheck;
  return (
    <>
      <div className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))] gap-2" aria-label="Cast and set references">
        {items.map((item) => <ReferenceCard key={item.key} item={item} stage={stage} onOpenPreview={onOpenPreview} actions={actions}
          subjects={subjects} olderLook={olderLookKeys.includes(item.key)} onAcknowledgeImage={onAcknowledgeImage} onReinspectImage={onReinspectImage} busy={busy} />)}
      </div>
      {lookalike && (
        <details className="min-w-0 text-xs">
          <summary className="cursor-pointer min-h-[44px] pointer-fine:sm:min-h-0 py-1 text-port-accent">Look-alike check</summary>
          {lookalike.error
            ? <p className="mt-1 text-port-warning break-words">Not checked: {lookalike.error}</p>
            : <p className="mt-1 text-port-text-muted">Compared {formatCount(lookalike.comparedKeys?.length || 0)} cast faces in one vision call{lookalike.notCompared > 0 ? `; ${formatCount(lookalike.notCompared)} were not compared (limit ${formatCount(lookalike.maxFaces)})` : ''}.</p>}
          {lookalike.prompt && (
            <div className="mt-1 space-y-1">
              <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{lookalike.prompt}</p>
              <button type="button" className="min-h-[44px] rounded border border-port-border px-2 text-port-accent pointer-fine:sm:min-h-0 sm:py-1" onClick={() => copyToClipboard(lookalike.prompt)}>Copy sent prompt</button>
            </div>
          )}
        </details>
      )}
    </>
  );
}
