import { useState } from 'react';
import { ImagePlus, Loader2, Sparkles, X } from '../icons';
import GalleryImagePicker from '../imageGen/GalleryImagePicker';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import Modal from '../ui/Modal';
import VisionProviderPicker from '../universe/VisionProviderPicker';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import StyleDiffPreview from './StyleDiffPreview';

const DEFAULT_TITLE_MAX = 120;
const DEFAULT_PROMPT_MAX = 4000;
const INITIAL_VISION = { providerId: '', model: '' };

/**
 * Shared vision style-analysis modal used by both DeckSampleModal and
 * UniverseStyleReferences: picks/uploads a gallery image, runs vision
 * analysis, previews style diffs (plus optional domain-specific diffs), and
 * persists the entry with or without adopting the proposed style.
 */
export default function StyleAnalysisModal({
  open,
  onClose,
  ariaLabel,
  heading,
  subtitle,
  imageAspectClass = 'aspect-square',
  imageAlt = 'Selected image',
  titleId,
  promptId,
  editablePrompt = false,
  titleMax = DEFAULT_TITLE_MAX,
  promptMax = DEFAULT_PROMPT_MAX,
  visionLabel,
  diffDescription,
  analyzeLabel = 'Analyze image',
  addOnlyLabel = 'Add only',
  adoptLabel = 'Adopt style + add',
  onAnalyze,
  onPersist,
  renderExtraDiff,
}) {
  const [galleryOpen, setGalleryOpen] = useState(false);
  const [image, setImage] = useState(null);
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [vision, setVision] = useState(INITIAL_VISION);
  const [analysis, setAnalysis] = useState(null);
  const swapRef = useSwapFocus(!!analysis);
  const [analyzing, setAnalyzing] = useState(false);
  const [persisting, setPersisting] = useState(false);

  const reset = () => {
    setGalleryOpen(false);
    setImage(null);
    setTitle('');
    setPrompt('');
    setAnalysis(null);
    setVision(INITIAL_VISION);
  };

  const close = () => {
    if (analyzing || persisting) return;
    onClose?.();
    reset();
  };

  const analyze = async () => {
    if (!image?.filename || !vision.model) return;
    setAnalyzing(true);
    let result = null;
    try {
      result = await onAnalyze?.({
        image: image.filename,
        title: title.trim() || undefined,
        prompt: editablePrompt ? (prompt.trim() || undefined) : undefined,
        vision,
      });
    } finally {
      setAnalyzing(false);
    }
    if (!result) return;
    const entry = result.reference ?? result.sample ?? result;
    setAnalysis(result);
    setTitle(entry?.title || '');
    setPrompt(entry?.prompt || '');
  };

  const persistInvalid = !title.trim()
    || (editablePrompt && (!prompt.trim() || isTextOverLimit(prompt, promptMax)));

  const persist = async (adopt) => {
    if (!analysis || persistInvalid) return;
    setPersisting(true);
    let ok = false;
    try {
      ok = Boolean(await onPersist?.({
        analysis,
        title: title.trim(),
        prompt: prompt.trim(),
        adopt,
      }));
    } finally {
      setPersisting(false);
    }
    if (ok) {
      onClose?.();
      reset();
    }
  };

  return (
    <>
      <Modal
        open={open}
        onClose={close}
        size="2xl"
        closeOnBackdrop={!analyzing && !persisting}
        usePortal
        panelClassName="bg-port-card border border-port-border rounded-xl"
        ariaLabel={ariaLabel}
      >
        <div className="p-4 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-white">{heading}</h2>
              <p className="text-xs text-gray-500">{subtitle}</p>
            </div>
            <button
              type="button"
              onClick={close}
              disabled={analyzing || persisting}
              className="p-1 text-gray-400 hover:text-white min-h-[44px] min-w-[44px] flex items-center justify-center"
              aria-label="Close"
            >
              <X size={18} />
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-[180px_1fr] gap-4">
            <div>
              {image ? (
                <button
                  type="button"
                  onClick={() => { setImage(null); setAnalysis(null); }}
                  className="block w-full"
                  title="Choose another image"
                >
                  <img
                    src={image.preview || `/data/images/${encodeURIComponent(image.filename)}`}
                    alt={imageAlt}
                    className={`${imageAspectClass} w-full rounded-lg border border-port-border object-cover`}
                  />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setGalleryOpen(true)}
                  className={`flex ${imageAspectClass} w-full flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-port-border text-xs text-gray-400 hover:border-port-accent hover:text-white`}
                >
                  <ImagePlus size={24} />
                  Upload or choose image
                </button>
              )}
            </div>
            <div className="space-y-3">
              <div>
                <label htmlFor={titleId} className="mb-1 block text-xs text-gray-400">Title (optional before analysis)</label>
                <input
                  id={titleId}
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  maxLength={titleMax}
                  placeholder="Generated from the image when blank"
                  className="w-full rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-white focus:border-port-accent focus:outline-hidden"
                />
              </div>
              {editablePrompt ? (
                <div>
                  <label htmlFor={promptId} className="mb-1 block text-xs text-gray-400">Recreation prompt (optional before analysis)</label>
                  <LimitedTextarea
                    id={promptId}
                    value={prompt}
                    onChange={(event) => setPrompt(event.target.value)}
                    limit={promptMax}
                    rows={5}
                    placeholder="Generated from the image when blank"
                    className="w-full rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-white focus:border-port-accent focus:outline-hidden"
                  />
                </div>
              ) : null}
              <VisionProviderPicker label={visionLabel} onChange={setVision} />
              {!editablePrompt && analysis && prompt ? (
                <div>
                  <div className="text-xs text-gray-400 mb-1">Recreation prompt</div>
                  <p className="text-xs text-gray-300 max-h-32 overflow-y-auto rounded border border-port-border bg-port-bg/60 p-2">{prompt}</p>
                </div>
              ) : null}
            </div>
          </div>

          <StyleDiffPreview analysis={analysis} description={diffDescription} />
          {analysis ? renderExtraDiff?.(analysis) : null}

          <div className="flex items-center justify-end gap-2 flex-wrap">
            <button
              type="button"
              onClick={close}
              disabled={analyzing || persisting}
              className="min-h-[38px] px-3 text-sm text-gray-400 hover:text-white disabled:opacity-50"
            >
              Cancel
            </button>
            {!analysis ? (
              <button
                ref={swapRef}
                type="button"
                onClick={analyze}
                disabled={analyzing || !image?.filename || !vision.model}
                className="port-btn port-btn-primary min-h-[38px] gap-2"
              >
                {analyzing ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
                {analyzing ? 'Analyzing…' : analyzeLabel}
              </button>
            ) : (
              <>
                <button
                  ref={swapRef}
                  type="button"
                  onClick={() => persist(false)}
                  disabled={persisting || persistInvalid}
                  className="min-h-[38px] rounded border border-port-border px-3 py-2 text-sm text-gray-200 hover:bg-white/5 disabled:opacity-50"
                >
                  {addOnlyLabel}
                </button>
                <button
                  type="button"
                  onClick={() => persist(true)}
                  disabled={persisting || persistInvalid}
                  className="port-btn port-btn-primary min-h-[38px] gap-2"
                >
                  {persisting ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
                  {adoptLabel}
                </button>
              </>
            )}
          </div>
        </div>
      </Modal>
      <GalleryImagePicker
        open={galleryOpen}
        onClose={() => setGalleryOpen(false)}
        allowUpload
        onSelect={(item) => {
          if (!item?.filename) return;
          setImage({ filename: item.filename, preview: item.previewUrl });
          setAnalysis(null);
        }}
      />
    </>
  );
}
