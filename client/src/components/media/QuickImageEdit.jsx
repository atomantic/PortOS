import { useState } from 'react';
import { Images, Pencil, Plus, X } from '../icons';
import toast from '../ui/Toast';

import { previewImagePrompt, generateImage } from '../../services/apiImageVideo.js';
import { useModelInputPreview } from '../../hooks/useModelInputPreview';
import { formatCount } from '../../lib/formatters';
import ModelInputPreview from './ModelInputPreview';
import { IMAGE_GEN_MODE } from '../../lib/imageGenBackends';
import { findImageEditChoice } from '../../lib/imageEditChoices.js';
import useImageEditChoices from '../../hooks/useImageEditChoices.js';
import GalleryImagePicker from '../imageGen/GalleryImagePicker';
import MediaImage from '../MediaImage';
import AutoSizeTextarea from '../ui/AutoSizeTextarea';

// Extra pictures to draw from (a place, a prop, a face) beside the edited image.
export const QUICK_EDIT_MAX_REFERENCES = 3;
// Instructions typed but not sent, by item key: Next, Previous and closing the viewer must not drop the text.
const unsentInstructions = new Map();
const thumbUrl = (filename) => `/data/images/${encodeURIComponent(filename)}`;

/**
 * One-step "change this about the image" action: sends the image as the
 * reference plus a short instruction through the default image render, no
 * prompt rewriting or form detour. The wrapper text is shown below the instruction.
 * Further gallery, catalog or mood board images can ride along as visual references;
 * `referenceChoices` are the viewer's other items, offered first.
 */
export default function QuickImageEdit({ item, onDone, generateParams, referenceChoices = [] }) {
  const [instruction, setInstruction] = useState(() => unsentInstructions.get(item.key) ?? '');
  const editInstruction = (text) => {
    setInstruction(text);
    if (item.key) unsentInstructions.set(item.key, text);
  };
  // Blank keeps the install's current image render; a choice routes this one edit to that backend/model.
  const [editModel, setEditModel] = useState('');
  const editChoices = useImageEditChoices();
  const chosenEdit = findImageEditChoice(editChoices, editModel);
  const [references, setReferences] = useState([]);
  const [choosing, setChoosing] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const atMax = references.length >= QUICK_EDIT_MAX_REFERENCES;
  const pageChoices = [...new Set(referenceChoices
    .filter((choice) => choice?.kind === 'image' && choice.filename && choice.filename !== item.filename)
    .map((choice) => choice.filename))];
  const addReference = (filename) => {
    if (!filename || filename === item.filename) return;
    setReferences((prev) => (prev.includes(filename) || prev.length >= QUICK_EDIT_MAX_REFERENCES ? prev : [...prev, filename]));
  };
  const removeReference = (filename) => setReferences((prev) => prev.filter((f) => f !== filename));
  const [busy, setBusy] = useState(false);
  const [previewRevision, setPreviewRevision] = useState(0);
  const request = {
    ...(item.width && item.height ? { width: item.width, height: item.height } : {}),
    ...(generateParams || {}),
    prompt: instruction,
    quickEdit: true,
    referenceImageFiles: [item.filename, ...references],
    ...(chosenEdit?.request || {}),
  };
  const modelInputPreview = useModelInputPreview(previewImagePrompt, { ...request, reviewReference: true }, { enabled: Boolean(instruction.trim()), revision: previewRevision });
  const { preview } = modelInputPreview;
  const canSubmit = instruction.trim() && !busy && Boolean(preview?.reviewedPromptDigest && preview?.reviewedReferenceDigest && preview?.reviewedReferenceImage);

  const submit = async (e) => {
    e.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    // silent: this component toasts the failure itself.
    const result = await generateImage({
      ...request,
      reviewedReferenceDigest: preview.reviewedReferenceDigest,
      reviewedPromptDigest: preview.reviewedPromptDigest,
    }, { silent: true }).catch((err) => {
      toast.error(err.message || 'Edit failed');
      setPreviewRevision(revision => revision + 1);
      return null;
    });
    setBusy(false);
    if (!result) return;
    unsentInstructions.delete(item.key);
    toast.success(result.mode === IMAGE_GEN_MODE.EXTERNAL ? 'Edit complete' : result.position ? `Edit queued #${result.position}` : 'Edit queued');
    onDone?.(result, { instruction, item });
  };

  return (
    <form onSubmit={submit} className="w-full mt-1 p-2.5 rounded border border-port-border bg-port-bg/60 space-y-2">
      <label htmlFor="quick-edit-instruction" className="block text-[11px] uppercase tracking-wide text-port-text-muted">What should change?</label>
      <AutoSizeTextarea
        id="quick-edit-instruction"
        data-panel-focus
        rows={2}
        value={instruction}
        onChange={(e) => editInstruction(e.target.value)}
        onKeyDown={(e) => {
          // Enter sends, Shift+Enter breaks the line; an IME's Enter only commits its text.
          if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
          e.preventDefault();
          if (!e.repeat) e.currentTarget.form.requestSubmit();
        }}
        disabled={busy}
        placeholder="e.g. make the jacket red"
        className="block w-full min-h-[44px] px-2 py-1 text-xs rounded bg-port-card border border-port-border text-port-text selection:bg-port-accent/20 selection:text-port-text focus:outline-hidden focus:border-port-accent"
      />
      <button
        type="submit"
        disabled={!canSubmit}
        className="port-btn port-btn-primary w-full min-h-[44px] flex items-center justify-center gap-1.5 px-3 text-xs rounded disabled:opacity-50 disabled:cursor-not-allowed"
      >
        <Pencil className="w-3.5 h-3.5" /> {busy ? 'Sending…' : 'Create edit'}
      </button>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor="quick-edit-model" className="text-[11px] uppercase tracking-wide text-port-text-muted">Edit with</label>
        <select
          id="quick-edit-model"
          value={editModel}
          onChange={(e) => setEditModel(e.target.value)}
          disabled={busy}
          className="min-w-0 flex-1 px-2 py-1 text-xs rounded bg-port-card border border-port-border text-port-text focus:outline-hidden focus:border-port-accent disabled:opacity-50"
        >
          <option value="">Current image render</option>
          {editChoices.map((group) => (group.single
            ? <option key={group.mode} value={group.options[0].value}>{group.label}</option>
            : (
              <optgroup key={group.mode} label={group.label}>
                {group.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </optgroup>
            )))}
        </select>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        {preview?.reviewedReferenceImage && <img src={preview.reviewedReferenceImage} alt="Reference for this edit" className="max-h-32 max-w-full object-contain" />}
        {references.map((filename, index) => (
          <div key={filename} className="relative shrink-0">
            <MediaImage src={thumbUrl(filename)} fallbackSrc={`/data/image-refs/${encodeURIComponent(filename)}`} alt={`Reference image ${index + 2}`} loading="lazy" className="h-16 w-16 rounded object-cover border border-port-border" />
            <span className="absolute bottom-0.5 left-0.5 rounded port-media-overlay-strong px-1 text-[10px]">{index + 2}</span>
            <button type="button" onClick={() => removeReference(filename)} disabled={busy}
              aria-label={`Remove reference image ${index + 2}`}
              className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 absolute -top-2 -right-2 w-6 h-6 rounded-full bg-port-card border border-port-border text-port-text hover:bg-port-border/30 flex items-center justify-center">
              <X className="w-3 h-3" />
            </button>
          </div>
        ))}
        {!atMax && (
          <button type="button" onClick={() => setChoosing((open) => !open)} disabled={busy}
            aria-expanded={choosing}
            className="min-h-[44px] inline-flex items-center gap-1 rounded border border-dashed border-port-border px-2 text-xs text-port-text hover:border-port-accent hover:bg-port-border/30 disabled:opacity-50">
            <Plus className="w-3.5 h-3.5" /> Add reference
          </button>
        )}
      </div>
      {choosing && !atMax && (
        <div className="space-y-1">
          {pageChoices.length > 0 && <div className="flex gap-1.5 overflow-x-auto pb-1">
            {pageChoices.map((filename, choiceIndex) => {
              const picked = references.includes(filename);
              return (
                <button key={filename} type="button" aria-pressed={picked} disabled={busy}
                  onClick={() => (picked ? removeReference(filename) : addReference(filename))}
                  aria-label={`Page image ${choiceIndex + 1}`}
                  className={`shrink-0 rounded border-2 ${picked ? 'border-port-accent' : 'border-transparent hover:border-port-border'}`}>
                  <img src={thumbUrl(filename)} alt="" loading="lazy" className="h-14 w-14 rounded object-cover" />
                </button>
              );
            })}
          </div>}
          <button type="button" onClick={() => setPickerOpen(true)} disabled={busy}
            className="min-h-[44px] inline-flex items-center gap-1 rounded border border-port-border px-2 text-xs text-port-accent hover:border-port-accent hover:bg-port-border/30">
            <Images className="w-3.5 h-3.5" /> Pick image
          </button>
        </div>
      )}
      <GalleryImagePicker open={pickerOpen} onClose={() => setPickerOpen(false)} excluded={[item.filename, ...references]}
        onSelect={(picked) => addReference(picked?.filename)} />
      <p className="text-[10px] text-port-text-muted">Instruction: {formatCount(instruction.length)} characters{preview?.sentPrompt ? ` · Full prompt: ${formatCount(preview.sentPrompt.length)} characters` : ''}</p>
      <ModelInputPreview preview={modelInputPreview} prompt={instruction} />
      <p className="text-[10px] leading-snug text-port-text-muted">
        Sends this image as the reference with your instruction to {chosenEdit ? chosenEdit.label : 'the default image render'}, keeping everything else.{references.length ? ' Added images go along as visual references; name them by number (image 2, image 3).' : ''} Creates a new image; the original is kept.
      </p>
    </form>
  );
}
